import { automationExecutionQuestionRequestSchema, encryptScriptValue, scriptAdmissionSchema, scriptEncryptedValueSchema } from '@slopus/happy-wire';
import { hashScriptInput } from '@slopus/happy-wire/scriptServiceToken';
import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import type { Prisma, Automation, AutomationExecutionQuestion, SessionFollowup } from '@prisma/client';
import { z } from 'zod';
import { chatAutomationsBlocked, getAutomationTarget, projectAccess } from './automationService';

type Tx = Prisma.TransactionClient;
const id = z.string().min(1).max(256);
const positive = z.number().int().positive();
const kind = z.enum(['automation', 'followup', 'question']);
const cursor = z.object({ kind, id });
export const recoveryScan = z.object({ machineId: id, after: cursor.optional(), currentOnly: z.literal(true).optional() }).strict();
const encoded = (size: number, version?: number) => z.string().max(Math.ceil(size / 3) * 4).refine(value => {
    const bytes = Buffer.from(value, 'base64');
    return bytes.length === size && bytes.toString('base64') === value && (version === undefined || bytes[0] === version);
});
const envelope = z.object({
    payloadCiphertext: z.string().min(56).max(175000).regex(/^[A-Za-z0-9+/]+={0,2}$/),
    viewerKeyEnvelope: encoded(105), machineKeyEnvelope: encoded(137, 3),
}).strict();
export const recoveryCommit = z.object({
    id, kind, projectId: id, machineId: id, machineAccountId: id, targetKeyVersion: positive, targetPublicKey: encoded(32),
    revision: positive, generation: positive, machineKeyVersion: positive, viewerKeyVersion: positive,
    source: z.string().regex(/^[a-f0-9]{64}$/), replacement: envelope,
    artifact: z.object({ id, digest: z.string().regex(/^[a-f0-9]{64}$/), encrypted: scriptEncryptedValueSchema }).strict().optional(),
}).strict();
const b64 = (a: Uint8Array) => Buffer.from(a).toString('base64');
const states = ['WAITING', 'DELIVERY_PENDING', 'PAUSED'] as const;
const limit = 20;
function fingerprint(row: Automation | SessionFollowup) {
    return createHash('sha256').update(row.payloadCiphertext).update(row.viewerKeyEnvelope).update(row.machineKeyEnvelope)
        .update(JSON.stringify([row.payloadVersion, row.viewerKeyId, 'status' in row
            ? [row.sessionId, row.status, row.step, row.currentRound, row.responseBoundarySeq, row.pendingLocalId]
            : [row.paused, row.runRequestedAt, row.enabledAt]])).digest('hex');
}

function questionSource(row: AutomationExecutionQuestion) {
    return createHash('sha256').update(JSON.stringify([row.id, row.automationId, row.sourceRunId, row.displaySessionId,
        row.requestHash, row.encrypted])).digest('hex');
}

/** The opt-in inventory is only for migrating existing owner receipts. It never authorizes a write. */
export async function recoveryPage(tx: Tx, actor: string, scan: z.infer<typeof recoveryScan>) {
    const machine = await tx.machine.findUnique({ where: { accountId_id: { accountId: actor, id: scan.machineId } },
        select: { automationKeyVersion: true, automationPublicKey: true } });
    if (!machine?.automationPublicKey) return { items: [], after: null };
    const where = { machineAccountId: actor, ownerAccountId: actor, machineId: scan.machineId, deletedAt: null,
        machineKeyVersion: scan.currentOnly ? machine.automationKeyVersion : { lt: machine.automationKeyVersion }, project: { accountId: actor } };
    const rows: Array<Automation | SessionFollowup> = scan.after && scan.after.kind !== 'automation' ? [] :
        await tx.automation.findMany({ where: { ...where, legacyMigrationPending: false,
            ...(scan.after && { id: { gt: scan.after.id } }) }, orderBy: { id: 'asc' }, take: limit + 1 });
    if (scan.after?.kind !== 'question' && rows.length <= limit) rows.push(...await tx.sessionFollowup.findMany({
        where: { ...where, status: { in: [...states] }, ...(scan.after?.kind === 'followup' && { id: { gt: scan.after.id } }) },
        orderBy: { id: 'asc' }, take: limit + 1 - rows.length }));
    const targetPublicKey = b64(machine.automationPublicKey);
    const items = rows.slice(0, limit).map(row => {
        const kind = 'status' in row ? 'followup' as const : 'automation' as const;
        const expected = { kind, id: row.id, projectId: row.projectId, machineAccountId: actor, machineId: scan.machineId,
            revision: row.revision, generation: row.generation, machineKeyVersion: row.machineKeyVersion,
            viewerKeyVersion: row.viewerKeyVersion, targetKeyVersion: machine.automationKeyVersion, targetPublicKey, source: fingerprint(row) };
        return { id: row.id, expected, payloadVersion: row.payloadVersion, viewerKeyId: row.viewerKeyId,
            payloadCiphertext: b64(row.payloadCiphertext), viewerKeyEnvelope: b64(row.viewerKeyEnvelope),
            ...('status' in row ? { sessionId: row.sessionId, totalRounds: row.totalRounds } : { paused: row.paused, ...(row.scriptRegistrationKey && { registrationKey: row.scriptRegistrationKey, machineKeyEnvelope: b64(row.machineKeyEnvelope) }) }) };
    });
    const last = items.at(-1)?.expected;
    if (rows.length > limit && last) return { items, after: { kind: last.kind, id: last.id } };
    // The question is a separate encrypted snapshot. A cancelled or claimed
    // request is never a candidate, even while its parent is being repaired.
    const room = limit - items.length;
    const questions = await tx.automationExecutionQuestion.findMany({ where: {
        requestedByAccountId: actor, machineAccountId: actor, machineId: scan.machineId, cancelledAt: null, runId: null,
        automation: { deletedAt: null, legacyMigrationPending: false, ownerAccountId: actor, machineId: scan.machineId,
            machineAccountId: actor, payloadVersion: 6, project: { accountId: actor } },
        encrypted: { path: ['machineKeyVersion'], ...(scan.currentOnly ? { equals: machine.automationKeyVersion } : { lt: machine.automationKeyVersion }) },
        ...(scan.after?.kind === 'question' && { id: { gt: scan.after.id } }) },
        include: { automation: { select: { projectId: true, revision: true, generation: true } } }, orderBy: { id: 'asc' }, take: room + 1 });
    const pending = questions.slice(0, room).flatMap(row => {
        const parsed = automationExecutionQuestionRequestSchema.shape.encrypted.safeParse(row.encrypted);
        if (!parsed.success || row.revision !== row.automation.revision || row.generation !== row.automation.generation) return [];
        const { machineKeyVersion, viewerKeyVersion, viewerKeyId, payloadVersion, viewerKeyEnvelope, payloadCiphertext } = parsed.data;
        return [{ id: row.id, parentId: row.automationId, sourceRunId: row.sourceRunId, displaySessionId: row.displaySessionId,
            viewerKeyId, payloadVersion, viewerKeyEnvelope, payloadCiphertext, expected: {
                kind: 'question' as const, id: row.id, projectId: row.automation.projectId, machineAccountId: actor, machineId: scan.machineId,
                revision: row.revision, generation: row.generation, machineKeyVersion, viewerKeyVersion,
                targetKeyVersion: machine.automationKeyVersion, targetPublicKey, source: questionSource(row) } }];
    });
    const boundary = room ? { kind: 'question' as const, id: questions[room - 1]?.id } : last;
    return { items: [...items, ...pending], after: questions.length > room && boundary ? { kind: boundary.kind, id: boundary.id } : null };
}

// Called under inTx (Serializable). Never use updateAutomation here: it
// invalidates generation, resets runRequestedAt and loses pending questions.
export async function recoverAccess(tx: Tx, actor: string, request: z.infer<typeof recoveryCommit>): Promise<boolean> {
    const input = recoveryCommit.parse(request);
    if (actor !== input.machineAccountId || input.machineKeyVersion >= input.targetKeyVersion) return false;
    const access = await projectAccess(tx, actor, input.projectId);
    if (!access?.canManageKeys || access.project.accountId !== actor) return false;
    const current = await getAutomationTarget(tx, actor, input.projectId);
    if (!current.ok) return false;
    const target = current.value;
    if (!target.viewerPublicKey || target.viewerKeyVersion !== input.viewerKeyVersion
        || target.machineAccountId !== actor || target.machineId !== input.machineId
        || target.machineKeyVersion !== input.targetKeyVersion || b64(target.machinePublicKey) !== input.targetPublicKey) return false;
    const where = { id: input.id, projectId: input.projectId, machineAccountId: actor, machineId: input.machineId,
        ownerAccountId: actor, deletedAt: null, revision: input.revision, generation: input.generation,
        viewerKeyId: createHash('sha256').update(target.viewerPublicKey).digest('base64url'),
        viewerKeyVersion: input.viewerKeyVersion, machineKeyVersion: input.machineKeyVersion };
    const body = Buffer.from(input.replacement.payloadCiphertext, 'base64');
    const format = input.artifact ? 2 : 1;
    if (body.length > 131072 || body[0] !== format || b64(body) !== input.replacement.payloadCiphertext
        || Buffer.from(input.replacement.viewerKeyEnvelope, 'base64')[0] !== format || input.artifact && input.kind !== 'automation') return false;
    const data = { payloadCiphertext: new Uint8Array(body), machineKeyVersion: input.targetKeyVersion,
        machineKeyEnvelope: new Uint8Array(Buffer.from(input.replacement.machineKeyEnvelope, 'base64')),
        viewerKeyEnvelope: new Uint8Array(Buffer.from(input.replacement.viewerKeyEnvelope, 'base64')) };
    const key = { machineAccountId: actor, machineId: input.machineId, revision: input.revision, kind: 'UPSERT' as const };
    if (input.kind === 'question') {
        if (target.contextIsolationVersion !== 1 || chatAutomationsBlocked(access.project)) return false;
        const question = await tx.automationExecutionQuestion.findFirst({ where: { id: input.id, requestedByAccountId: actor,
            machineAccountId: actor, machineId: input.machineId, revision: input.revision, generation: input.generation,
            cancelledAt: null, runId: null, automation: { ...where, id: undefined, machineKeyVersion: input.targetKeyVersion,
                payloadVersion: 6, legacyMigrationPending: false } } });
        if (!question || questionSource(question) !== input.source) return false;
        const source = automationExecutionQuestionRequestSchema.shape.encrypted.safeParse(question.encrypted);
        if (!source.success || source.data.machineKeyVersion !== input.machineKeyVersion
            || source.data.viewerKeyVersion !== input.viewerKeyVersion || source.data.viewerKeyId !== where.viewerKeyId) return false;
        const sealed = automationExecutionQuestionRequestSchema.shape.encrypted.parse({
            ...source.data, ...input.replacement, machineKeyVersion: input.targetKeyVersion });
        // Preserve the original request hash for a sender retry after a lost ACK.
        const changed = await tx.automationExecutionQuestion.updateMany({ where: { id: question.id, runId: null,
            cancelledAt: null, requestHash: question.requestHash }, data: { encrypted: sealed } });
        return changed.count === 1;
    }
    if (input.kind === 'followup') {
        if (!target.sessionFollowupSupported) return false;
        const row = await tx.sessionFollowup.findFirst({ where: { ...where, status: { in: [...states] } } });
        if (!row || row.payloadVersion !== 1 || fingerprint(row) !== input.source || row.claimExpiresAt && row.claimExpiresAt > new Date()) return false;
        const changed = await tx.sessionFollowup.updateMany({ where: { ...where, step: row.step, status: row.status },
            data: { ...data, claimTokenHash: null, claimExpiresAt: null, claimedStep: null, claimedGeneration: null } });
        if (!changed.count) return false;
        const event = { ...key, followupId: row.id };
        const old = await tx.sessionFollowupChange.findFirst({ where: event });
        await tx.sessionFollowupChange.deleteMany({ where: event });
        await tx.sessionFollowupChange.create({ data: { ...event, generation: row.generation, createdAt: old?.createdAt } });
        return true;
    }
    const row = await tx.automation.findFirst({ where: { ...where, legacyMigrationPending: false } });
    if (!row || fingerprint(row) !== input.source) return false;
    if (input.artifact) {
        const { id, encrypted, digest } = input.artifact;
        if (row.payloadVersion !== 3 || target.automationProtocolVersion < 5 || !row.scriptRegistrationKey
            || !encoded(105, 2).safeParse(encrypted.viewerKeyEnvelope).success
            || !encoded(137, 3).safeParse(encrypted.machineKeyEnvelope).success
            || Buffer.from(encrypted.ciphertext, 'base64')[0] !== 2) return false;
        const version = { automationId: row.id, revision: row.revision, artifactId: id, digest };
        const revision = await tx.scriptAutomationRevision.findFirst({ where: version });
        if (!revision || !await tx.scriptArtifact.findFirst({ where: { id, projectId: row.projectId, digest } })
            || await tx.scriptAutomationRevision.count({ where: { artifactId: id, automationId: { not: row.id } } })) return false;
        // The schedule service admits exactly {}. Only preserve those untouched
        // slots. External inputs and already claimed work require separate proof.
        const queued = await tx.scriptInvocation.findMany({ where: { automationId: row.id,
            status: { in: ['QUEUED', 'CLAIMED', 'RUNNING'] } }, take: 101 });
        if (queued.length > 100) return false;
        const slots = [];
        for (const entry of queued) {
            const snapshot = z.record(z.string(), z.json()).safeParse(entry.snapshot).data;
            if (!snapshot || snapshot.digest !== digest || snapshot.automationId !== row.id || snapshot.revision !== row.revision
                || snapshot.artifactId !== id || snapshot.machineId !== row.machineId || snapshot.machineAccountId !== actor
                || snapshot.projectId !== row.projectId || snapshot.registrationKey !== row.scriptRegistrationKey
                || snapshot.payloadCiphertext !== revision.payloadCiphertext || !isDeepStrictEqual(snapshot.admission, revision.admission)
                || !scriptAdmissionSchema.safeParse(revision.admission).data?.schedule?.enabled
                || entry.status !== 'QUEUED' || entry.trigger !== 'SCHEDULE' || entry.requestedBy !== 'schedule:' + row.id
                || entry.keyId !== null || entry.keyEpoch !== null || entry.cancelRequestedAt !== null || entry.startedAt !== null
                || entry.claimHash !== null || entry.revision !== row.revision || entry.generation !== row.generation
                || entry.scheduledFor === null || entry.idempotencyKey !== entry.revision + ':' + entry.scheduledFor
                || entry.bodyHash !== hashScriptInput({})) return false;
            slots.push({ entry, snapshot });
        }
        const saved = await tx.automation.updateMany({ where: { ...where, paused: row.paused, legacyMigrationPending: false }, data });
        if (!saved.count) return false;
        const config = { version: 2, ciphertext: input.replacement.payloadCiphertext,
            viewerKeyEnvelope: input.replacement.viewerKeyEnvelope, machineKeyEnvelope: input.replacement.machineKeyEnvelope };
        for (const { entry, snapshot } of slots) {
            const inputCiphertext = JSON.stringify(encryptScriptValue({ value: {},
                context: { projectId: row.projectId, resourceId: entry.id, purpose: 'input' },
                machinePublicKey: new Uint8Array(target.machinePublicKey), viewerPublicKey: new Uint8Array(target.viewerPublicKey) }));
            // A concurrent claim or cancellation must roll back the whole transaction.
            await tx.scriptInvocation.update({ where: { id: entry.id, status: 'QUEUED', cancelRequestedAt: null,
                revision: entry.revision, generation: entry.generation, bodyHash: entry.bodyHash },
                data: { inputCiphertext, snapshot: { ...snapshot, payloadCiphertext: JSON.stringify(config) } } });
        }
        await tx.scriptAutomationRevision.update({ where: { automationId_revision: { automationId: row.id, revision: row.revision } },
            data: { payloadCiphertext: JSON.stringify(config), ready: false, validationFailure: null } });
        await tx.scriptArtifact.update({ where: { id }, data: { encrypted } });
        return true;
    }
    if (![1, 4, 6].includes(row.payloadVersion)
        || row.payloadVersion === 6 && target.contextIsolationVersion !== 1) return false;
    const changed = await tx.automation.updateMany({ where: { ...where, paused: row.paused, legacyMigrationPending: false },
        data: { ...data, appliedAt: null, appliedRevision: 0 } });
    if (!changed.count) return false;
    // Republish the same logical change with a fresh cursor. Retain createdAt:
    // catch-up authorization is bounded by the first change of this generation.
    const event = { ...key, automationId: row.id };
    const old = await tx.automationChange.findFirst({ where: event });
    await tx.automationChange.deleteMany({ where: event });
    await tx.automationChange.create({ data: { ...event, generation: row.generation, createdAt: old?.createdAt } });
    return true;
}

import { randomUUID } from 'node:crypto';
import { automationEncryptedFieldsSchema } from '@slopus/happy-wire';
import { z } from 'zod';
import type { Tx } from '@/storage/inTx';
import { AUTOMATION_RUN_NOW_MAX_AGE_MS } from './automationExecutionService';
import { updateAutomation } from './automationService';
import { invalidateSessionFollowups } from './sessionFollowupInvalidationService';

const id = z.string().min(1).max(200);
const pair = z.object({ source: id, target: id });
export const moveSchema = z.discriminatedUnion('action', [
    z.object({ action: z.literal('inspect') }),
    pair.extend({ action: z.literal('prepare'), recovery: z.boolean().optional() }),
    pair.extend({ action: z.literal('cancel'), moveId: id }),
    pair.extend({ action: z.literal('commit'), moveId: id.nullable(), directory: z.string().trim().min(1), rows: z.array(
        automationEncryptedFieldsSchema.extend({ id, expectedRevision: z.number().int().positive() }).strict(),
    ) }),
]);
function check(ok: unknown): asserts ok {
    if (!ok) throw new Error('automation-move-conflict');
}

// Called only within inTx. Throw even after the first write so a rejected row rolls back the entire batch.
export async function moveAutomations(tx: Tx, actor: string, projectId: string, body: z.infer<typeof moveSchema>) {
    const project = await tx.project.findUnique({ where: { id: projectId } });
    if (!project) return { absent: true, moveId: null };
    check(project.accountId === actor && !projectId.startsWith('chat:'));
    const config = project.config;
    check(config == null || typeof config === 'object' && !Array.isArray(config));
    const source = config?.machineId;
    const pending = project.automationMove ? JSON.parse(project.automationMove) as { source: string; target: string; moveId: string } : null;
    if (body.action === 'inspect') {
        const live = await tx.automation.findMany({ where: { projectId, deletedAt: null }, select: { id: true } });
        return { source, directory: config?.workspaceDir, target: pending?.target, moveId: pending?.moveId ?? null,
            count: live.length, ids: live.map(row => row.id) };
    }
    check(body.source === source && body.target !== source);
    check(!pending || pending.source === source && pending.target === body.target);
    const where = { id: projectId };
    if (body.action === 'cancel') {
        check(pending?.moveId === body.moveId);
        await tx.project.update({ where, data: { automationMove: null } });
        return { moveId: null };
    }
    const rows = await tx.automation.findMany({ where: { projectId, deletedAt: null } });
    check(rows.every(row => row.machineAccountId === actor && row.machineId === source &&
        !row.legacyMigrationPending && (!row.runRequestedAt || row.runRequestedAt.getTime() < Date.now() - AUTOMATION_RUN_NOW_MAX_AGE_MS) && [1, 4, 6].includes(row.payloadVersion)));
    // The previous PC may never reconnect to release its lease. Reap only stale runs in this transaction.
    const now = new Date();
    await tx.automationRun.updateMany({
        where: { automation: { projectId }, status: 'CLAIMED', claimExpiresAt: { lt: now } },
        data: { status: 'EXPIRED', completedAt: now, holdCode: null },
    });
    await tx.automationRun.updateMany({
        where: { automation: { projectId }, status: 'RUNNING', OR: [{ runLeaseExpiresAt: null }, { runLeaseExpiresAt: { lt: now } }] },
        data: { status: 'ABANDONED', completedAt: now, holdCode: null },
    });
    if (await tx.automationRun.findFirst({ where: { automation: { projectId }, status: { in: ['CLAIMED', 'RUNNING'] } }, select: { id: true } })) {
        throw new Error('automation-move-running');
    }
    check(!await tx.automationExecutionQuestion.findFirst({ where: { automation: { projectId }, cancelledAt: null, runId: null }, select: { id: true } }));
    const machine = rows.length ? await tx.machine.findUnique({ where: { accountId_id: { accountId: actor, id: body.target } } }) : null;
    if (rows.length) {
        check(machine?.automationPublicKey && machine.automationKeyVersion > 0 && project.automationViewerPublicKey);
        check(!rows.some(row => row.payloadVersion === 6) || machine.automationContextIsolationVersion === 1);
    }
    if (body.action === 'prepare') {
        // Recovery on an already moved project needs no cross-service pause. Recheck all rows at commit.
        const moveId = pending?.moveId ?? (body.recovery ? null : randomUUID());
        if (!pending && moveId) await tx.project.update({ where, data: { automationMove: JSON.stringify({ source, target: body.target, moveId }) } });
        return { moveId, count: rows.length, machinePublicKey: machine?.automationPublicKey && Buffer.from(machine.automationPublicKey).toString('base64'),
            machineKeyVersion: machine?.automationKeyVersion, viewerKeyVersion: project.automationViewerKeyVersion,
            viewerPublicKey: project.automationViewerPublicKey && Buffer.from(project.automationViewerPublicKey).toString('base64') };
    }
    check((pending?.moveId ?? null) === body.moveId && body.rows.length === rows.length);
    const changes = new Map(body.rows.map(row => [row.id, row]));
    check(rows.every(row => changes.get(row.id)?.expectedRevision === row.revision && changes.get(row.id)?.payloadVersion === row.payloadVersion));
    await tx.project.update({ where, data: { config: { ...config, machineId: body.target, workspaceDir: body.directory }, automationMove: null } });
    await invalidateSessionFollowups(tx, { projectId }, 'TARGET_MISMATCH');
    for (const { id, ...row } of body.rows) {
        const decode = (value: string) => new Uint8Array(Buffer.from(value, 'base64'));
        // Slot uniqueness includes generation. A daemon may already have claimed a slightly future slot.
        const last = await tx.automationRun.findFirst({ where: { automationId: id, kind: 'SCHEDULED' },
            orderBy: { scheduledFor: 'desc' }, select: { scheduledFor: true } });
        const enabledAt = new Date(Math.max(Date.now(), (last?.scheduledFor.getTime() ?? 0) + 1));
        const result = await updateAutomation(tx, actor, projectId, id, { ...row, payloadCiphertext: decode(row.payloadCiphertext),
            machineKeyEnvelope: decode(row.machineKeyEnvelope), viewerKeyEnvelope: decode(row.viewerKeyEnvelope) }, enabledAt);
        check(result.ok);
    }
    return { moveId: null, moved: rows.length };
}

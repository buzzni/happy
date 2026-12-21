import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Prisma, type AutomationRunOutcome, type Prisma as PrismaTypes } from '@prisma/client';
import { AUTOMATION_SESSION_FOLLOWUP_PROTOCOL_VERSION, automationExecutionSessionId, isAutomationExecutionSessionId, automationRunHeartbeatRequestSchema, automationExecutionQuestionBindingId } from '@slopus/happy-wire';
import { invalidateSessionFollowups } from './sessionFollowupInvalidationService';
import { readAutomationExecutionQuestionForRun } from './automationExecutionQuestionAdmission';

type Tx = PrismaTypes.TransactionClient;
type Binary = Uint8Array<ArrayBuffer>;

export type AutomationExecutionError =
    | 'key-version-conflict'
    | 'sync-failed'
    | 'claim-denied'
    | 'already-claimed'
    | 'active-run'
    | 'claim-not-found'
    | 'claim-cancelled'
    | 'claim-expired'
    | 'run-not-running'
    | 'invalid-heartbeat'
    | 'report-conflict';

type Result<T> = { ok: true; value: T } | { ok: false; error: AutomationExecutionError };

function tokenHash(token: string): Binary {
    return new Uint8Array(createHash('sha256').update(token).digest());
}

export async function registerAutomationMachineKey(
    tx: Tx,
    accountId: string,
    machineId: string,
    input: {
        expectedKeyVersion: number; publicKey: Binary; protocolVersion: number; contextIsolationVersion?: 0 | 1;
        /**
         * The caller is the current device of a work machine, checked by the worker lock this runs under. Its key file
         * holds the version of its own first registration, not the machine's (aplus-dev-studio specs/work-machine-migration),
         * so it replaces whatever key the machine has: the version read here, not the one it sent.
         */
        currentWorkMachineDevice?: true;
    },
): Promise<Result<{ keyVersion: number; invalidatedProjectIds: string[]; targetChanged: boolean; contextIsolationVersion?: 1; syncFromStart?: true }>> {
    // Repeat on every registration: an earlier ACK may have been lost after capability was committed.
    const contextSync = input.contextIsolationVersion === 1 ? { contextIsolationVersion: 1 as const, syncFromStart: true as const } : {};
    const current = await tx.machine.findFirst({
        where: { id: machineId, accountId },
        select: {
            automationPublicKey: true,
            automationKeyVersion: true,
            automationProtocolVersion: true,
            automationContextIsolationVersion: true,
        },
    });
    if (current?.automationPublicKey
        && Buffer.from(current.automationPublicKey).equals(Buffer.from(input.publicKey))) {
        // 데몬은 재접속마다 같은 키를 다시 등록한다. 키도 프로토콜도 그대로면 target 은
        // 바뀌지 않았으므로 호출자가 계정 전체 무효화를 보내지 않게 알린다.
        const protocolChanged = current.automationProtocolVersion !== input.protocolVersion
            || (current.automationContextIsolationVersion ?? 0) !== (input.contextIsolationVersion ?? 0);
        if (protocolChanged) {
            const changed = await tx.machine.updateMany({
                where: { id: machineId, accountId, automationKeyVersion: current.automationKeyVersion },
                data: { automationProtocolVersion: input.protocolVersion, automationContextIsolationVersion: input.contextIsolationVersion ?? 0 },
            });
            if (changed.count === 0) return { ok: false, error: 'key-version-conflict' };
        }
        const invalidated = input.protocolVersion < AUTOMATION_SESSION_FOLLOWUP_PROTOCOL_VERSION
            ? await invalidateSessionFollowups(
                tx,
                { machineAccountId: accountId, machineId },
                'TARGET_MISMATCH',
            )
            : [];
        return {
            ok: true,
            value: {
                keyVersion: current.automationKeyVersion,
                invalidatedProjectIds: [...new Set(invalidated.map((followup) => followup.projectId as string))],
                targetChanged: protocolChanged,
                ...contextSync,
            },
        };
    }
    const expectedKeyVersion = input.currentWorkMachineDevice && current ? current.automationKeyVersion : input.expectedKeyVersion;
    const changed = await tx.machine.updateMany({
        where: { id: machineId, accountId, automationKeyVersion: expectedKeyVersion },
        data: {
            automationPublicKey: input.publicKey,
            automationKeyVersion: { increment: 1 },
            automationProtocolVersion: input.protocolVersion,
            automationContextIsolationVersion: input.contextIsolationVersion ?? 0,
        },
    });
    if (changed.count === 0) return { ok: false, error: 'key-version-conflict' };
    // Readiness only covers the key the executor actually opened. This also
    // clears the stale badge on clients that have no local approval proof.
    // Pending adoptions are paused. Their ACK records durable transfer from
    // the legacy scheduler. Activation consumes it and advances the revision,
    // which still needs key recovery and a fresh ACK before execution.
    await tx.automation.updateMany({
        where: { machineAccountId: accountId, machineId, deletedAt: null, legacyMigrationPending: false,
            machineKeyVersion: { lt: expectedKeyVersion + 1 }, appliedRevision: { gt: 0 } },
        data: { appliedRevision: 0, appliedAt: null },
    });
    // Rotation revokes access to the previous envelopes, not the owner's
    // request. Admission holds them until this machine can open them again.
    const invalidated = input.protocolVersion >= AUTOMATION_SESSION_FOLLOWUP_PROTOCOL_VERSION
        ? []
        : await invalidateSessionFollowups(tx, { machineAccountId: accountId, machineId }, 'TARGET_MISMATCH');
    return {
        ok: true,
        value: {
            keyVersion: expectedKeyVersion + 1,
            invalidatedProjectIds: [...new Set(invalidated.map((followup) => followup.projectId as string))],
            targetChanged: true,
            ...contextSync,
        },
    };
}

export async function syncAutomations(
    tx: Tx,
    accountId: string,
    machineId: string,
    input: { afterSeq: bigint; limit: number; payloadVersions?: number[] },
    now: Date = new Date(),
): Promise<Result<{ serverTime: Date; nextSeq: bigint; changes: Array<Record<string, unknown>>; missedRunRecord: 1; catchUpClaim: 1 }>> {
    const rows = await tx.automationChange.findMany({
        where: { machineAccountId: accountId, machineId, seq: { gt: input.afterSeq } },
        orderBy: { seq: 'asc' },
        take: input.limit,
    });
    const changes: Array<Record<string, unknown>> = [];
    // Only codecs the daemon advertises (v1 always). Legacy monitor v2, retired native v5 and unknown versions
    // are tombstoned: an UPSERT the daemon cache rejects would stall that machine's sync cursor.
    const isolatedMachine = input.payloadVersions?.includes(6) ? await tx.machine.findFirst({
        where: { id: machineId, accountId }, select: { automationContextIsolationVersion: true },
    }) : null;
    const supportsPayload = (version: number) => version === 1 || ((version === 2 || version === 4
        || version === 6 && isolatedMachine?.automationContextIsolationVersion === 1) && !!input.payloadVersions?.includes(version));
    for (const change of rows) {
        if (change.kind === 'TOMBSTONE') {
            const deleted = await tx.automation.findFirst({ where: { id: change.automationId, machineAccountId: accountId, machineId }, include: { project: true } });
            const cancelled = deleted?.projectId.startsWith('chat:') && deleted.deletedAt && supportsPayload(deleted.payloadVersion)
                && (deleted.project?.config as { chatAutomationState?: unknown } | null)?.chatAutomationState === 'deleted';
            changes.push({ seq: change.seq, automationId: change.automationId, revision: change.revision, generation: change.generation, kind: 'TOMBSTONE',
                ...(cancelled && deleted ? { chatDeleted: true, payloadVersion: deleted.payloadVersion, payloadCiphertext: deleted.payloadCiphertext, machineKeyEnvelope: deleted.machineKeyEnvelope, machineKeyVersion: deleted.machineKeyVersion, paused: true, enabledAt: deleted.enabledAt } : {}),
            });
            continue;
        }
        const automation = await tx.automation.findFirst({
            where: {
                id: change.automationId,
                machineAccountId: accountId,
                machineId,
                deletedAt: null,
                revision: { gte: change.revision },
            },
        });
        if (!automation || !supportsPayload(automation.payloadVersion)) {
            changes.push({ seq: change.seq, automationId: change.automationId, revision: change.revision, generation: change.generation, kind: 'TOMBSTONE' });
            continue;
        }
        changes.push({
            seq: change.seq,
            automationId: automation.id,
            revision: automation.revision,
            generation: automation.generation,
            kind: 'UPSERT',
            payloadVersion: automation.payloadVersion,
            payloadCiphertext: automation.payloadCiphertext,
            machineKeyVersion: automation.machineKeyVersion,
            machineKeyEnvelope: automation.machineKeyEnvelope,
            paused: automation.paused,
            migrationPending: automation.legacyMigrationPending,
            enabledAt: automation.enabledAt,
            runRequestedAt: automation.runRequestedAt,
        });
    }
    return {
        ok: true,
        value: {
            serverTime: now,
            nextSeq: rows.length > 0 ? rows[rows.length - 1]!.seq : input.afterSeq,
            changes,
            // Tells the daemon this server records missed slots (`automation-missed-record`).
            // An old server never acks that event, so the daemon must not wait on it there.
            missedRunRecord: 1,
            // Tells the daemon this server honours `catchUp` on a claim. An old server ignores the
            // field and denies the late slot, so the daemon only offers the policy where it works.
            catchUpClaim: 1,
        },
    };
}

export async function ackAutomationSync(
    tx: Tx,
    accountId: string,
    machineId: string,
    items: Array<{ automationId: string; revision: number; machineKeyVersion?: number }>,
    now: Date = new Date(),
): Promise<Result<{ acknowledged: number; affectedProjectIds: string[] }>> {
    let acknowledged = 0;
    // specs/automation-request-surge — only the automations whose applied revision
    // actually advanced are worth announcing. A daemon re-acking what it already
    // acked changes nothing, so it must produce no invalidation at all.
    const advancedAutomationIds = new Set<string>();
    for (const item of items) {
        const changed = await tx.automation.updateMany({
            where: {
                id: item.automationId,
                machineAccountId: accountId,
                machineId,
                revision: item.revision,
                ...(item.machineKeyVersion === undefined ? {} : { machineKeyVersion: item.machineKeyVersion,
                    targetMachine: { automationKeyVersion: item.machineKeyVersion } }),
                appliedRevision: { lt: item.revision },
            },
            data: { appliedRevision: item.revision, appliedAt: now },
        });
        acknowledged += changed.count;
        if (changed.count > 0) advancedAutomationIds.add(item.automationId);
    }
    if (advancedAutomationIds.size === 0) {
        return { ok: true, value: { acknowledged, affectedProjectIds: [] } };
    }
    // The project ids come from the rows this machine is allowed to touch, never
    // from the acknowledgement payload.
    const rows = await tx.automation.findMany({
        where: {
            id: { in: [...advancedAutomationIds] },
            machineAccountId: accountId,
            machineId,
        },
        select: { projectId: true },
    });
    return {
        ok: true,
        value: { acknowledged, affectedProjectIds: [...new Set(rows.map((row) => row.projectId))] },
    };
}

function executable(automation: any, accountId: string, machineId: string, generation: number): boolean {
    return automation
        && !automation.project?.automationMove
        && ([1, 2, 4].includes(automation.payloadVersion)
            || automation.payloadVersion === 6 && automation.targetMachine?.automationContextIsolationVersion === 1)
        && automation.machineAccountId === accountId
        && automation.machineId === machineId
        && automation.generation === generation
        && !automation.paused
        && !automation.legacyMigrationPending
        && !automation.deletedAt
        && automation.machineKeyVersion === automation.targetMachine?.automationKeyVersion
        && automation.viewerKeyVersion === automation.project?.automationViewerKeyVersion;
}

export const AUTOMATION_RUN_NOW_MAX_AGE_MS = 15 * 60_000;
/**
 * aplus-dev-studio specs/scheduled-missed-run-policy R11·R13 — how late an opted-in "run once when
 * back" claim may be. The policy lives in the encrypted payload, so the server cannot check it;
 * this bound, enabledAt, the generation and the slot fence are what keep a late claim honest.
 */
export const AUTOMATION_CATCH_UP_MAX_AGE_MS = 8 * 24 * 60 * 60_000;

function inRegularWindow(scheduledFor: Date, now: Date): boolean {
    return scheduledFor.getTime() >= now.getTime() - 90_000 && scheduledFor.getTime() <= now.getTime() + 15_000;
}

export async function claimAutomationRun(
    tx: Tx,
    accountId: string,
    machineId: string,
    input: { automationId: string; generation: number; scheduledFor: Date; catchUp?: boolean },
    now: Date = new Date(),
): Promise<Result<{ runId: string; claimToken: string; claimExpiresAt: Date; serverTime: Date; projectId: string }>> {
    const automation = await tx.automation.findFirst({
        where: { id: input.automationId, machineAccountId: accountId, machineId, deletedAt: null },
        include: {
            project: { select: { automationViewerKeyVersion: true, automationMove: true } },
            targetMachine: { select: { automationKeyVersion: true, automationContextIsolationVersion: true } },
        },
    });
    const inClaimWindow = input.catchUp === true
        ? input.scheduledFor.getTime() >= now.getTime() - AUTOMATION_CATCH_UP_MAX_AGE_MS && input.scheduledFor.getTime() <= now.getTime() + 15_000
        : inRegularWindow(input.scheduledFor, now);
    const durableRunNowRequest = automation?.runRequestedAt?.getTime() === input.scheduledFor.getTime()
        && input.scheduledFor.getTime() >= now.getTime() - AUTOMATION_RUN_NOW_MAX_AGE_MS;
    if (!inClaimWindow && !durableRunNowRequest) return { ok: false, error: 'claim-denied' };
    if (!automation || !executable(automation, accountId, machineId, input.generation)
        || input.scheduledFor < automation.enabledAt) {
        return { ok: false, error: 'claim-denied' };
    }
    // A slot only the widened window admits must belong to this generation: a pause, resume or edit bumps the
    // generation but keeps enabledAt, so without this a slot that passed while paused could still run (R7).
    if (input.catchUp === true && !inRegularWindow(input.scheduledFor, now) && !durableRunNowRequest) {
        const generationStart = await tx.automationChange.findFirst({
            where: { automationId: automation.id, generation: input.generation },
            orderBy: { seq: 'asc' },
            select: { createdAt: true },
        });
        if (!generationStart || input.scheduledFor < generationStart.createdAt) return { ok: false, error: 'claim-denied' };
    }

    await tx.automationRun.updateMany({
        where: { automationId: input.automationId, status: 'CLAIMED', claimExpiresAt: { lt: now } },
        data: { status: 'EXPIRED', completedAt: now, holdCode: null },
    });
    await tx.automationRun.updateMany({
        where: { automationId: input.automationId, status: 'RUNNING', runLeaseExpiresAt: { lt: now } },
        data: { status: 'ABANDONED', completedAt: now, holdCode: null },
    });

    const claimToken = randomBytes(32).toString('base64url');
    const claimExpiresAt = new Date(now.getTime() + 2 * 60_000);
    const runId = randomUUID();
    const created = await tx.automationRun.createMany({
        data: [{
            id: runId,
            automationId: automation.id,
            generation: input.generation,
            executionPayloadVersion: automation.payloadVersion,
            scheduledFor: input.scheduledFor,
            machineAccountId: accountId,
            machineId,
            status: 'CLAIMED',
            claimTokenHash: tokenHash(claimToken),
            claimExpiresAt,
        }],
        skipDuplicates: true,
    });
    if (created.count === 0) {
        const sameSlot = await tx.automationRun.findFirst({
            where: {
                automationId: automation.id,
                generation: input.generation,
                scheduledFor: input.scheduledFor,
                kind: 'SCHEDULED',
            },
            select: { id: true },
        });
        return sameSlot
            ? { ok: false, error: 'already-claimed' }
            : { ok: false, error: 'active-run' };
    }
    return { ok: true, value: { runId, claimToken, claimExpiresAt, serverTime: now, projectId: automation.projectId } };
}

export const MISSED_RUN_FAILURE_CODES = ['MISSED_OFFLINE', 'MISSED_COLLAPSED'] as const;
export type MissedRunFailureCode = typeof MISSED_RUN_FAILURE_CODES[number];
export const MAX_MISSED_RUN_COUNT = 1000;

/**
 * aplus-dev-studio specs/scheduled-missed-run-policy R4~R9 — the daemon reports slots it could not
 * run (machine off, asleep or disconnected past the claim window) as one EXPIRED row keyed by the
 * first missed slot. A new status value would make old Desktop parsers reject the whole list, so
 * the row reuses EXPIRED and carries the gap size in `missedCount`. The same gap reported again
 * (daemon restart, lost ack) hits the slot fence and adds nothing; a longer report only raises the count.
 * A real run already on the first slot (its claim reached the server but the daemon never heard back)
 * is `already-claimed`: the daemon then reports the rest of the gap from the next slot.
 */
export async function recordMissedAutomationRuns(
    tx: Tx,
    accountId: string,
    machineId: string,
    input: {
        automationId: string;
        generation: number;
        firstMissedAt: Date;
        missedCount: number;
        failureCode: MissedRunFailureCode;
    },
    now: Date = new Date(),
): Promise<Result<{ runId: string; idempotent: boolean; countRaised: boolean; projectId: string }>> {
    if (!Number.isInteger(input.missedCount) || input.missedCount < 1 || input.missedCount > MAX_MISSED_RUN_COUNT
        || !MISSED_RUN_FAILURE_CODES.includes(input.failureCode)) {
        return { ok: false, error: 'claim-denied' };
    }
    // A slot still inside the claim window can be claimed and run; it is not missed yet.
    if (input.firstMissedAt.getTime() >= now.getTime() - 90_000) return { ok: false, error: 'claim-denied' };
    const automation = await tx.automation.findFirst({
        where: { id: input.automationId, machineAccountId: accountId, machineId, deletedAt: null },
        include: {
            project: { select: { automationViewerKeyVersion: true, automationMove: true } },
            targetMachine: { select: { automationKeyVersion: true, automationContextIsolationVersion: true } },
        },
    });
    if (!automation || !executable(automation, accountId, machineId, input.generation)
        || input.firstMissedAt < automation.enabledAt) {
        return { ok: false, error: 'claim-denied' };
    }
    const runId = randomUUID();
    const created = await tx.automationRun.createMany({
        data: [{
            id: runId,
            automationId: automation.id,
            generation: input.generation,
            scheduledFor: input.firstMissedAt,
            machineAccountId: accountId,
            machineId,
            status: 'EXPIRED',
            // Nobody holds the token behind this hash, so the row can never be started or reported.
            claimTokenHash: tokenHash(randomBytes(32).toString('base64url')),
            claimExpiresAt: now,
            completedAt: now,
            failureCode: input.failureCode,
            missedCount: input.missedCount,
        }],
        skipDuplicates: true,
    });
    if (created.count === 1) {
        return { ok: true, value: { runId, idempotent: false, countRaised: false, projectId: automation.projectId } };
    }
    const sameSlot = await tx.automationRun.findFirst({
        where: { automationId: automation.id, generation: input.generation, scheduledFor: input.firstMissedAt, kind: 'SCHEDULED' },
        select: { id: true, failureCode: true, missedCount: true },
    });
    if (!sameSlot) return { ok: false, error: 'report-conflict' };
    // A real run on that slot means it was not missed after all; leave it as it is.
    if (!MISSED_RUN_FAILURE_CODES.includes(sameSlot.failureCode as MissedRunFailureCode)) {
        return { ok: false, error: 'already-claimed' };
    }
    const raised = (sameSlot.missedCount ?? 0) < input.missedCount
        ? (await tx.automationRun.updateMany({
            where: { id: sameSlot.id, failureCode: { in: [...MISSED_RUN_FAILURE_CODES] }, missedCount: { lt: input.missedCount } },
            data: { missedCount: input.missedCount },
        })).count > 0
        : false;
    return { ok: true, value: { runId: sameSlot.id, idempotent: true, countRaised: raised, projectId: automation.projectId } };
}

async function claimedRun(tx: Tx, accountId: string, machineId: string, runId: string, claimToken: string) {
    const run = await tx.automationRun.findFirst({
        where: { id: runId, machineAccountId: accountId, machineId, claimTokenHash: tokenHash(claimToken) },
        include: {
            automation: {
                include: {
                    project: { select: { automationViewerKeyVersion: true, automationMove: true } },
                    targetMachine: { select: { automationKeyVersion: true, automationContextIsolationVersion: true } },
                },
            },
        },
    });
    return run ? { ...run, executionQuestion: await readAutomationExecutionQuestionForRun(tx, run) } : null;
}

export async function startAutomationRun(
    tx: Tx,
    accountId: string,
    machineId: string,
    input: { runId: string; claimToken: string },
    now: Date = new Date(),
): Promise<Result<{ runLeaseExpiresAt: Date; projectId: string }>> {
    const run = await claimedRun(tx, accountId, machineId, input.runId, input.claimToken);
    if (!run) return { ok: false, error: 'claim-not-found' };
    if (run.status !== 'CLAIMED') return { ok: false, error: 'claim-cancelled' };
    if (run.claimExpiresAt < now) {
        await tx.automationRun.updateMany({ where: { id: run.id, status: 'CLAIMED' }, data: { status: 'EXPIRED', completedAt: now, holdCode: null } });
        return { ok: false, error: 'claim-expired' };
    }
    if (run.kind === 'QUESTION' ? !run.executionQuestion : !executable(run.automation, accountId, machineId, run.generation)) {
        await tx.automationRun.updateMany({ where: { id: run.id, status: 'CLAIMED' }, data: { status: 'CANCELLED', completedAt: now, holdCode: null } });
        return { ok: false, error: 'claim-cancelled' };
    }
    const runLeaseExpiresAt = new Date(now.getTime() + 5 * 60_000);
    const changed = await tx.automationRun.updateMany({
        where: { id: run.id, status: 'CLAIMED' },
        data: { status: 'RUNNING', startedAt: now, runLeaseExpiresAt },
    });
    return changed.count === 1
        ? { ok: true, value: { runLeaseExpiresAt, projectId: run.automation.projectId } }
        : { ok: false, error: 'claim-cancelled' };
}

export async function resolveAutomationRunMcpContext(
    tx: Tx,
    accountId: string,
    machineId: string,
    input: { runId: string; claimToken: string; sessionId?: string; executionAdmission?: true; questionProtocol?: 1 },
    now: Date = new Date(),
): Promise<Result<{
    automationId: string;
    ownerAccountId: string;
    projectId: string;
    machineId: string;
    runLeaseExpiresAt: number | null;
    questionRequestId?: string;
    questionDisplaySessionId?: string;
    executionBindingId?: string;
    executionAdmission?: { payloadVersion: 6; generation: number; revision: number; machineAccountId: string };
}>> {
    const run = await claimedRun(tx, accountId, machineId, input.runId, input.claimToken);
    if (!run) return { ok: false, error: 'claim-not-found' };
    if (run.kind === 'QUESTION' && (!run.executionQuestion || input.questionProtocol !== 1)) return { ok: false, error: 'claim-cancelled' };
    const activelyRunning = run.status === 'RUNNING'
        && run.runLeaseExpiresAt !== null
        && run.runLeaseExpiresAt >= now;
    const a = run.automation;
    if (input.executionAdmission && (!activelyRunning || input.sessionId || a.payloadVersion !== 6
        || a.generation !== run.generation || a.paused && !run.executionQuestion || a.deletedAt || a.legacyMigrationPending
        || a.machineAccountId !== accountId || a.machineId !== machineId
        || a.machineKeyVersion !== a.targetMachine?.automationKeyVersion
        || a.viewerKeyVersion !== a.project.automationViewerKeyVersion)) {
        return { ok: false, error: 'claim-cancelled' };
    }
    if (input.sessionId) {
        const terminalSessionMatch = run.status === 'COMPLETED'
            && run.reportId !== null
            && run.sessionId === input.sessionId;
        if (!terminalSessionMatch) {
            return { ok: false, error: 'run-not-running' };
        }
        const session = await tx.session.findFirst({
            where: { id: input.sessionId, accountId },
            select: { id: true },
        });
        if (!session) return { ok: false, error: 'claim-not-found' };
    } else if (!activelyRunning) {
        return { ok: false, error: 'run-not-running' };
    }
    return {
        ok: true,
        value: {
            automationId: run.automationId,
            ownerAccountId: run.executionQuestion?.requestedByAccountId ?? run.automation.ownerAccountId,
            projectId: run.automation.projectId,
            machineId: run.machineId,
            runLeaseExpiresAt: activelyRunning ? run.runLeaseExpiresAt!.getTime() : null,
            ...(run.executionQuestion ? { questionRequestId: run.executionQuestion.id, questionDisplaySessionId: run.executionQuestion.displaySessionId,
                executionBindingId: automationExecutionQuestionBindingId(run.executionQuestion.id) } : {}),
            ...(input.executionAdmission ? { executionAdmission: { payloadVersion: 6 as const,
                generation: run.generation, revision: a.revision, machineAccountId: run.machineAccountId } } : {}),
        },
    };
}

export async function heartbeatAutomationRun(
    tx: Tx,
    accountId: string,
    machineId: string,
    input: { runId: string; claimToken: string; holdCode?: string | null },
    now: Date = new Date(),
): Promise<Result<{ runLeaseExpiresAt: Date }>> {
    const parsed = automationRunHeartbeatRequestSchema.safeParse(input);
    if (!parsed.success) return { ok: false, error: 'invalid-heartbeat' };
    const request = parsed.data;
    const runLeaseExpiresAt = new Date(now.getTime() + 5 * 60_000);
    const changed = await tx.automationRun.updateMany({
        where: {
            id: request.runId,
            machineAccountId: accountId,
            machineId,
            claimTokenHash: tokenHash(request.claimToken),
            status: 'RUNNING',
            runLeaseExpiresAt: { gte: now },
            ...(request.holdCode !== undefined ? {
                OR: [{ automation: { payloadVersion: 6 } }, { executionCreateBodyHash: { not: null } }],
            } : {}),
        },
        data: { runLeaseExpiresAt, ...(request.holdCode !== undefined ? { holdCode: request.holdCode } : {}) },
    });
    return changed.count === 1
        ? { ok: true, value: { runLeaseExpiresAt } }
        : { ok: false, error: 'run-not-running' };
}

export async function reportAutomationRun(
    tx: Tx,
    accountId: string,
    machineId: string,
    input: {
        runId: string;
        claimToken: string;
        reportId: string;
        status: 'COMPLETED' | 'FAILED';
        outcome: AutomationRunOutcome;
        sessionId: string | null;
        detailCiphertext: Binary | null;
        failureCode: string | null;
        degradedCode?: string | null;
        notificationOnly?: boolean;
        queueDepth?: number | null;
        queuePosition?: number | null;
        queueTotal?: number | null;
        queueEstimatedAt?: Date | null;
    },
    now: Date = new Date(),
): Promise<Result<{ idempotent: boolean; status: string; outcome: AutomationRunOutcome | null; projectId: string }>> {
    const run = await claimedRun(tx, accountId, machineId, input.runId, input.claimToken);
    if (!run) return { ok: false, error: 'claim-not-found' };
    const isolatedRun = run.executionPayloadVersion === 6
        || (run.executionPayloadVersion == null && run.automation.payloadVersion === 6 && run.generation === run.automation.generation)
        || run.kind === 'QUESTION' || !!run.displaySessionId
        || !!run.executionCreateBodyHash || isAutomationExecutionSessionId(run.sessionId);
    if (isolatedRun) {
        // Registration, not a completion report, fixes the run's execution identity.
        // Keep this check before ACK replay and after subsequent definition edits.
        if (input.sessionId !== run.sessionId || (input.sessionId !== null
            && (input.sessionId !== automationExecutionSessionId(run.id)
                || !run.displaySessionId || !run.executionCreateBodyHash))) {
            return { ok: false, error: 'report-conflict' };
        }
    } else if (isAutomationExecutionSessionId(input.sessionId)) {
        return { ok: false, error: 'report-conflict' };
    }
    if (run.reportId) {
        return run.reportId === input.reportId
            ? {
                ok: true,
                value: {
                    idempotent: true, status: run.status, outcome: run.outcome,
                    projectId: run.automation.projectId,
                },
            }
            : { ok: false, error: 'report-conflict' };
    }
    if (run.status !== 'RUNNING' && run.status !== 'ABANDONED') {
        return { ok: false, error: 'run-not-running' };
    }
    if ((input.status === 'FAILED') !== (input.outcome === 'ERROR')) {
        return { ok: false, error: 'report-conflict' };
    }
    if (input.outcome !== 'ERROR' && input.failureCode !== null) {
        return { ok: false, error: 'report-conflict' };
    }
    const degradedCode = input.degradedCode ?? null;
    const queueDepth = input.queueDepth ?? null;
    const queuePosition = input.queuePosition ?? null;
    const queueTotal = input.queueTotal ?? null;
    const queueEstimatedAt = input.queueEstimatedAt ?? null;
    if ((queuePosition === null) !== (queueTotal === null)
        || (queuePosition !== null && queueTotal !== null && queuePosition > queueTotal)
        || (queueDepth !== null && queueTotal !== null && queueDepth > queueTotal)) {
        return { ok: false, error: 'report-conflict' };
    }
    if (input.outcome !== 'WOKE' && degradedCode !== null) {
        return { ok: false, error: 'report-conflict' };
    }
    const notifyOnlyGithubRun = input.notificationOnly === true
        || (input.notificationOnly === undefined && input.outcome === 'WOKE' && queueDepth !== null);
    if (input.notificationOnly === true && (input.outcome !== 'WOKE' || input.sessionId !== null)) {
        return { ok: false, error: 'report-conflict' };
    }
    if ((input.outcome === 'WOKE' || input.outcome === 'SILENT') && !input.sessionId && !notifyOnlyGithubRun) {
        return { ok: false, error: 'report-conflict' };
    }
    if (input.sessionId) {
        const session = await tx.session.findFirst({
            where: { id: input.sessionId, accountId },
            select: { id: true },
        });
        if (!session) return { ok: false, error: 'report-conflict' };
    }
    let changed;
    try {
        changed = await tx.automationRun.updateMany({
            where: { id: run.id, reportId: null, status: { in: ['RUNNING', 'ABANDONED'] },
                displaySessionId: run.displaySessionId ?? null,
                executionCreateBodyHash: run.executionCreateBodyHash ?? null,
                ...(isolatedRun ? { sessionId: run.sessionId } : {}),
            },
            data: {
                reportId: input.reportId,
                status: input.status,
                outcome: input.outcome,
                sessionId: input.sessionId,
                detailCiphertext: input.detailCiphertext,
                failureCode: input.failureCode,
                holdCode: null,
                degradedCode,
                queueDepth,
                queuePosition,
                queueTotal,
                queueEstimatedAt,
                completedAt: now,
                lateReport: run.status === 'ABANDONED'
                    || (run.runLeaseExpiresAt !== null && run.runLeaseExpiresAt < now),
            },
        });
    } catch (error) {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
            return { ok: false, error: 'report-conflict' };
        }
        throw error;
    }
    return changed.count === 1
        ? {
            ok: true,
            value: {
                idempotent: false, status: input.status, outcome: input.outcome,
                projectId: run.automation.projectId,
            },
        }
        : { ok: false, error: 'report-conflict' };
}

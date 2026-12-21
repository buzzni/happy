import { deliverAutomationConversationMessage } from '@/app/automation/automationConversationDelivery';
import type { Socket } from 'socket.io';
import {
    ackAutomationSync,
    claimAutomationRun,
    heartbeatAutomationRun,
    MAX_MISSED_RUN_COUNT,
    MISSED_RUN_FAILURE_CODES,
    recordMissedAutomationRuns,
    registerAutomationMachineKey,
    reportAutomationRun,
    startAutomationRun,
    syncAutomations,
} from '@/app/automation/automationExecutionService';
import { inTx, type Tx } from '@/storage/inTx';
import { lockWorkMachineWorker, permitWorkMachineExecution, type WorkMachineDeviceGrant } from '@/app/machine/workMachineExecution';
import type { WorkMachineExecutionClaims } from '@/app/auth/workMachineExecutionToken';
import { warn } from '@/utils/log';
import { isServerBackedAutomationEnabled } from '@/app/automation/automationRollout';
import { emitAutomationUpdate, emitProjectAutomationUpdate } from '@/app/automation/automationUpdate';
import {
    claimSessionFollowup,
    deliverSessionFollowupMessage,
    reportSessionFollowupEvaluation,
    syncSessionFollowups,
} from '@/app/automation/sessionFollowupExecutionService';
import { emitSessionFollowupMessageUpdate } from '@/app/automation/sessionFollowupUpdate';
import { automationRunDeliveryRecord } from '@/app/automation/automationRunDeliveryRecord';
import {
    automationConversationDeliverRequestSchema,
    automationRunHeartbeatRequestSchema,
    sessionFollowupClaimRequestSchema,
    sessionFollowupDeliverRequestSchema,
    sessionFollowupEvaluationRequestSchema,
    sessionFollowupSyncRequestSchema,
} from '@slopus/happy-wire';

const MAX_DATE_MS = 8_640_000_000_000_000;

type Callback = (response: { ok: boolean; value?: unknown; error?: string }) => void;

function requiredString(value: unknown): string {
    if (typeof value !== 'string' || value.length === 0) throw new Error('invalid-input');
    return value;
}

function integer(value: unknown, min: number, max: number): number {
    if (!Number.isInteger(value) || (value as number) < min || (value as number) > max) throw new Error('invalid-input');
    return value as number;
}

function bytes(value: unknown, maxBytes: number, exactBytes?: number): Uint8Array<ArrayBuffer> {
    const raw = new Uint8Array(Buffer.from(requiredString(value), 'base64'));
    if (raw.byteLength > maxBytes || (exactBytes !== undefined && raw.byteLength !== exactBytes)) throw new Error('invalid-input');
    return raw;
}

function wire(value: unknown): unknown {
    if (typeof value === 'bigint') return value.toString();
    if (value instanceof Date) return value.getTime();
    if (value instanceof Uint8Array) return Buffer.from(value).toString('base64');
    if (Array.isArray(value)) return value.map(wire);
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, wire(item)]));
    }
    return value;
}

async function answer(
    callback: Callback,
    operation: () => Promise<{ ok: boolean; value?: unknown; error?: string }>,
    onSuccess?: (value: unknown) => Promise<void>,
) {
    let result: { ok: boolean; value?: unknown; error?: string };
    try {
        result = await operation();
    } catch {
        callback({ ok: false, error: 'invalid-input' });
        return;
    }
    // ack 먼저. 데몬의 자동화 tick 은 이 ack 를 await 하므로, 커밋이 끝난 결과의 ack 를
    // fan-out 뒤로 미루면 fan-out 이 늦는 만큼 tick 이 멈추고, fan-out 이 실패하면 이미
    // 저장된 결과가 invalid-input 으로 둔갑한다 (2026-10-24: ack 하나가 오지 않아 한 머신의
    // 자동화가 데몬 재시작 전까지 전부 멈췄다).
    let response: { ok: boolean; value?: unknown; error?: string };
    try {
        response = result.ok ? { ok: true, value: wire(result.value) } : { ok: false, error: result.error };
    } catch {
        // 직렬화 실패도 ack 로 돌려준다 — ack 없는 요청은 데몬 쪽에서 타임아웃으로만 보인다.
        callback({ ok: false, error: 'invalid-input' });
        return;
    }
    callback(response);
    if (!result.ok || !onSuccess) return;
    try {
        await onSuccess(result.value);
    } catch (error) {
        warn({ err: error }, 'automation socket: project update fan-out failed after the ack was sent');
    }
}

/**
 * `device` is the daemon credential the machine socket authenticated with, if
 * any. A machine under work-machine authority runs automation only through
 * it: every call locks the live generation in its own transaction. Claims are
 * new work and stop at drain, leaving the slot untouched; a claim that goes
 * through records the generation's first execution. The rest (sync, key,
 * start, heartbeat, delivery and the result report of a run already claimed)
 * continues until the freeze. Without a device credential the machine must
 * still be outside work-machine authority, as before.
 */
export function automationSocketHandler(
    accountId: string,
    machineId: string,
    socket: Socket,
    device: Extract<WorkMachineExecutionClaims, { purpose: 'daemon' }> | null = null,
): void {
    const grant: WorkMachineDeviceGrant | null = device && device.accountId === accountId && device.machineId === machineId ? device : null;
    let registeredKeyVersion: number | undefined;
    function workerTransaction<T extends Parameters<Callback>[0]>(
        operation: (tx: Tx) => Promise<T>,
        { newWork = false, startsWork = false, needsCurrentKey = false } = {},
    ) {
        return inTx(async tx => {
            const allowed = await lockWorkMachineWorker(tx, { accountId, machineId }, device, { newWork: newWork || startsWork });
            if (!allowed) {
                return { ok: false as const, error: 'forbidden' };
            }
            if (newWork || startsWork || needsCurrentKey) {
                if (registeredKeyVersion === undefined) return { ok: false as const, error: 'key-version-conflict' };
                const current = await tx.machine.findUnique({ where: { accountId_id: { accountId, id: machineId } },
                    select: { automationKeyVersion: true } });
                if (current?.automationKeyVersion !== registeredKeyVersion) return { ok: false as const, error: 'key-version-conflict' };
            }
            const result = await operation(tx);
            // A claim that went through is work this generation runs: it
            // records the first execution, which closes the way back.
            if (startsWork && device && result.ok && !await permitWorkMachineExecution(tx, device, new Date())) {
                throw new Error('work-machine-permit-lost');
            }
            return result;
        });
    }
    /** A device attaches a run only to a conversation of its own work machine. */
    async function ownSession(tx: Tx, sessionId: string | null) {
        return !grant || sessionId === null || !!await tx.session.findFirst({
            where: { id: sessionId, accountId, workMachineId: machineId }, select: { id: true },
        });
    }

    const on = (event: string, handler: (data: any, callback: Callback) => Promise<void>) => (socket as any).on(
        event,
        async (data: any, callback: Callback) => {
            if (!isServerBackedAutomationEnabled()) {
                callback({ ok: false, error: 'feature-disabled' });
                return;
            }
            await handler(data, callback);
        },
    );

    on('automation-key-register', async (data, callback) => answer(callback, () => workerTransaction((tx) => registerAutomationMachineKey(tx, accountId, machineId, {
        expectedKeyVersion: integer(data?.expectedKeyVersion, 0, Number.MAX_SAFE_INTEGER),
        publicKey: bytes(data?.publicKey, 32, 32),
        contextIsolationVersion: data?.contextIsolationVersion === undefined ? 0
            : data.contextIsolationVersion === 0 || data.contextIsolationVersion === 1 ? data.contextIsolationVersion
            : (() => { throw new Error('invalid-input'); })(),
        protocolVersion: data?.protocolVersion === undefined
            ? 1
            : integer(data.protocolVersion, 1, Number.MAX_SAFE_INTEGER),
        ...(grant ? { currentWorkMachineDevice: true as const } : {}),
    })), async (value) => {
        registeredKeyVersion = (value as { keyVersion: number }).keyVersion;
        const result = value as { invalidatedProjectIds?: string[]; targetChanged?: boolean };
        // 계정 전체 이벤트는 그 계정의 모든 Desktop 이 전 프로젝트를 다시 읽게 한다. 재접속한
        // 데몬의 같은 키 재등록까지 보내면 CLI 일괄 업데이트 때 요청이 폭주한다.
        if (result.targetChanged) await emitAutomationUpdate(accountId, { projectId: null, reason: 'machine-key' });
        await Promise.all((result.invalidatedProjectIds ?? []).map((projectId) =>
            emitProjectAutomationUpdate(projectId, { projectId, reason: 'sync' }, accountId),
        ));
    }));

    // Accept the withdrawn client's advertisement; syncAutomations tombstones v5 rows.
    on('automation-sync', async (data, callback) => answer(callback, () => {
        const afterSeq = BigInt(requiredString(data?.afterSeq));
        if (afterSeq < 0n) throw new Error('invalid-input');
        return workerTransaction((tx) => syncAutomations(tx, accountId, machineId, {
            afterSeq,
            limit: integer(data?.limit, 1, 500),
            ...(data?.payloadVersions !== undefined ? { payloadVersions: Array.isArray(data.payloadVersions) && data.payloadVersions.length <= 4 && data.payloadVersions.every((version: unknown) => version === 1 || version === 4 || version === 5 || version === 6) ? data.payloadVersions : (() => { throw new Error('invalid-input'); })() } : {}),
        }));
    }));

    on('automation-sync-ack', async (data, callback) => answer(callback, () => {
        if (!Array.isArray(data?.items) || data.items.length > 500) throw new Error('invalid-input');
        const items = data.items.map((item: any) => ({
            automationId: requiredString(item?.automationId),
            revision: integer(item?.revision, 1, Number.MAX_SAFE_INTEGER),
            machineKeyVersion: item?.machineKeyVersion === undefined ? registeredKeyVersion
                : integer(item.machineKeyVersion, 1, Number.MAX_SAFE_INTEGER),
        }));
        return workerTransaction(async tx => {
            if (items.some((item: { machineKeyVersion?: number }) => item.machineKeyVersion !== registeredKeyVersion)) {
                return { ok: false as const, error: 'key-version-conflict' };
            }
            return ackAutomationSync(tx, accountId, machineId, items);
        }, { needsCurrentKey: true });
    }, async (value) => {
        // specs/automation-request-surge — an acknowledgement that advanced nothing
        // announces nothing, and one that did announces only its own projects.
        const { affectedProjectIds } = value as { affectedProjectIds: string[] };
        await Promise.all(affectedProjectIds.map((projectId) =>
            emitProjectAutomationUpdate(projectId, { projectId, reason: 'sync' }, accountId),
        ));
    }));

    on('automation-claim', async (data, callback) => answer(callback, () => workerTransaction((tx) => claimAutomationRun(tx, accountId, machineId, {
        automationId: requiredString(data?.automationId),
        generation: integer(data?.generation, 1, Number.MAX_SAFE_INTEGER),
        scheduledFor: new Date(integer(data?.scheduledFor, 0, Number.MAX_SAFE_INTEGER)),
        // specs/scheduled-missed-run-policy R11 — only an explicit true widens the window; anything else is a plain claim.
        ...(data?.catchUp === true ? { catchUp: true } : {}),
    }), { startsWork: true }), (value) => {
        const { projectId } = value as { projectId: string };
        return emitProjectAutomationUpdate(projectId, {
            projectId,
            automationId: requiredString(data?.automationId),
            reason: 'run',
        }, accountId);
    }));

    // specs/scheduled-missed-run-policy R4·R5 — one row for a whole gap of missed slots; replays are absorbed.
    on('automation-missed-record', async (data, callback) => answer(callback, () => {
        const failureCode = MISSED_RUN_FAILURE_CODES.find((code) => code === data?.failureCode);
        if (!failureCode) throw new Error('invalid-input');
        const input = {
            automationId: requiredString(data?.automationId),
            generation: integer(data?.generation, 1, Number.MAX_SAFE_INTEGER),
            // Capped at the largest valid Date: past it the row would fail to store and the daemon would retry forever.
            firstMissedAt: new Date(integer(data?.firstMissedAt, 0, MAX_DATE_MS)),
            missedCount: integer(data?.missedCount, 1, MAX_MISSED_RUN_COUNT),
            failureCode,
        };
        // A storage failure is not a refusal: the daemon keeps its schedule and reports the gap again (R5),
        // where a malformed request (invalid-input above) or a refusal lets it move on without a record.
        // Recording a slot as missed decides its fate, so it waits with the claims.
        return workerTransaction((tx) => recordMissedAutomationRuns(tx, accountId, machineId, input), { newWork: true })
            .catch((error) => {
                warn({ err: error }, 'automation socket: missed-run record failed to store');
                return { ok: false as const, error: 'record-failed' };
            });
    }, async (value) => {
        const { idempotent, countRaised, projectId } = value as { idempotent: boolean; countRaised: boolean; projectId: string };
        if (idempotent && !countRaised) return;
        await emitProjectAutomationUpdate(projectId, {
            projectId,
            automationId: requiredString(data?.automationId),
            reason: 'run',
        }, accountId);
    }));

    on('automation-run-start', async (data, callback) => answer(callback, () => workerTransaction((tx) => startAutomationRun(tx, accountId, machineId, {
        runId: requiredString(data?.runId), claimToken: requiredString(data?.claimToken),
    }), { needsCurrentKey: true }), (value) => {
        const { projectId } = value as { projectId: string };
        return emitProjectAutomationUpdate(projectId, {
            projectId,
            runId: requiredString(data?.runId),
            reason: 'run',
        }, accountId);
    }));

    on('automation-run-heartbeat', async (data, callback) => answer(callback, async () => {
        const parsed = automationRunHeartbeatRequestSchema.safeParse(data);
        if (!parsed.success) return { ok: false, error: 'invalid-heartbeat' };
        return workerTransaction((tx) => heartbeatAutomationRun(tx, accountId, machineId, parsed.data));
    }));

    on('automation-conversation-deliver', async (data, callback) => answer(callback, () => {
        const input = automationConversationDeliverRequestSchema.parse(data);
        return workerTransaction(async (tx) => await ownSession(tx, input.sessionId)
            ? deliverAutomationConversationMessage(tx, accountId, machineId, input)
            : { ok: false as const, error: 'target-mismatch' });
    }, async (value) => {
        const { message } = value as { message: { id: string; sessionId: string; seq: number; localId: string | null; content: { c: string }; createdAt: Date; updatedAt: Date } };
        await emitSessionFollowupMessageUpdate({ userId: accountId, ...message, contentCiphertext: message.content.c });
    }));

    on('automation-run-report', async (data, callback) => answer(callback, () => {
        const status = data?.status === 'COMPLETED' || data?.status === 'FAILED' ? data.status : null;
        const outcomes = ['WOKE', 'SILENT', 'SKIPPED_GATE', 'ERROR', 'NO_CHANGE'] as const;
        const outcome = outcomes.find((candidate) => candidate === data?.outcome);
        if (!status || !outcome) throw new Error('invalid-input');
        const failureCode = data?.failureCode === null || data?.failureCode === undefined
            ? null
            : typeof data?.failureCode === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(data.failureCode)
                ? data.failureCode
                : (() => { throw new Error('invalid-input'); })();
        const degradedCode = data?.degradedCode === null || data?.degradedCode === undefined
            ? null
            : typeof data?.degradedCode === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(data.degradedCode)
                ? data.degradedCode
                : (() => { throw new Error('invalid-input'); })();
        const sessionId = data?.sessionId === null ? null : requiredString(data?.sessionId);
        return workerTransaction(async (tx) => !await ownSession(tx, sessionId)
            ? { ok: false as const, error: 'target-mismatch' }
            : reportAutomationRun(tx, accountId, machineId, {
            runId: requiredString(data?.runId),
            claimToken: requiredString(data?.claimToken),
            reportId: requiredString(data?.reportId),
            status,
            outcome,
            sessionId,
            detailCiphertext: data?.detailCiphertext === null ? null : bytes(data?.detailCiphertext, 128 * 1024),
            failureCode,
            degradedCode,
            notificationOnly: data?.notificationOnly === undefined
                ? undefined
                : typeof data.notificationOnly === 'boolean'
                    ? data.notificationOnly
                    : (() => { throw new Error('invalid-input'); })(),
            queueDepth: data?.queueDepth === null || data?.queueDepth === undefined
                ? null
                : integer(data.queueDepth, 0, 10_000),
            queuePosition: data?.queuePosition === null || data?.queuePosition === undefined
                ? null
                : integer(data.queuePosition, 0, 10_000),
            queueTotal: data?.queueTotal === null || data?.queueTotal === undefined
                ? null
                : integer(data.queueTotal, 0, 10_000),
            queueEstimatedAt: data?.queueEstimatedAt === null || data?.queueEstimatedAt === undefined
                ? null
                : new Date(integer(data.queueEstimatedAt, 0, Number.MAX_SAFE_INTEGER)),
        }));
    }, async (value) => {
        // A replayed report is the same terminal state the clients already have.
        const { idempotent, projectId } = value as { idempotent: boolean; projectId: string };
        if (idempotent) return;
        await emitProjectAutomationUpdate(projectId, {
            projectId,
            runId: requiredString(data?.runId),
            reason: 'run',
        }, accountId);
    }));

    // A result delivery the channel host refused, after the run's report (Saycode specs/automation-result-delivery-shared-pc R4).
    on('automation-run-delivery', async (data, callback) => answer(callback, () => {
        const code = data?.code === null
            ? null
            : typeof data?.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(data.code)
                ? data.code
                : (() => { throw new Error('invalid-input'); })();
        return workerTransaction((tx) => automationRunDeliveryRecord(tx, accountId, machineId, { runId: requiredString(data?.runId), code }));
    }, async (value) => {
        const { projectId, automationId, changed } = value as { projectId: string; automationId: string; changed: boolean };
        if (!changed) return;
        await emitProjectAutomationUpdate(projectId, { projectId, automationId, runId: requiredString(data?.runId), reason: 'run' }, accountId);
    }));

    on('session-followup-sync', async (data, callback) => answer(callback, () => {
        const input = sessionFollowupSyncRequestSchema.parse(data);
        return workerTransaction((tx) => syncSessionFollowups(tx, accountId, machineId, {
            afterSeq: BigInt(input.afterSeq),
            limit: input.limit,
        }));
    }));

    on('session-followup-claim', async (data, callback) => answer(callback, () => {
        const input = sessionFollowupClaimRequestSchema.parse(data);
        return workerTransaction((tx) => claimSessionFollowup(tx, accountId, machineId, {
            followupId: input.followupId,
            generation: input.generation,
            step: input.step,
        }), { startsWork: true });
    }));

    on('session-followup-evaluate', async (data, callback) => answer(callback, () => {
        const input = sessionFollowupEvaluationRequestSchema.parse(data);
        return workerTransaction((tx) => reportSessionFollowupEvaluation(tx, accountId, machineId, {
            followupId: input.followupId,
            generation: input.generation,
            step: input.step,
            claimToken: input.claimToken,
            decision: input.decision,
            observedSeq: input.observedSeq,
            ...(input.terminalCode ? { terminalCode: input.terminalCode } : {}),
        }));
    }, (value) => {
        const followup = value as { projectId?: string };
        return followup.projectId
            ? emitProjectAutomationUpdate(
                followup.projectId,
                { projectId: followup.projectId, reason: 'sync' },
                accountId,
            )
            : emitAutomationUpdate(accountId, { projectId: null, reason: 'sync' });
    }));

    on('session-followup-deliver', async (data, callback) => answer(callback, () => {
        const input = sessionFollowupDeliverRequestSchema.parse(data);
        return workerTransaction((tx) => deliverSessionFollowupMessage(tx, accountId, machineId, {
            followupId: input.followupId,
            generation: input.generation,
            step: input.step,
            claimToken: input.claimToken,
            expectedSeq: input.expectedSeq,
            localId: input.localId,
            contentCiphertext: input.contentCiphertext,
        }));
    }, async (value) => {
        const result = value as {
            messageSeq?: number | null;
            deliveredMessage?: {
                id: string;
                localId: string | null;
                createdAt: Date;
                updatedAt: Date;
            } | null;
            followup?: { projectId?: string; sessionId?: string };
        };
        if (result.followup?.projectId) {
            await emitProjectAutomationUpdate(
                result.followup.projectId,
                { projectId: result.followup.projectId, reason: 'sync' },
                accountId,
            );
        } else {
            await emitAutomationUpdate(accountId, { projectId: null, reason: 'sync' });
        }
        if (result.deliveredMessage && result.messageSeq !== null && result.messageSeq !== undefined
            && result.followup?.sessionId) {
            await emitSessionFollowupMessageUpdate({
                userId: accountId,
                sessionId: result.followup.sessionId,
                seq: result.messageSeq,
                contentCiphertext: requiredString(data?.contentCiphertext),
                ...result.deliveredMessage,
            });
        }
    }));
}

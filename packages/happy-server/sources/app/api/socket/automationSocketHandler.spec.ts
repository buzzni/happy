import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const services = vi.hoisted(() => ({
    lockLegacyWorkMachineExecution: vi.fn(),
    ackAutomationSync: vi.fn(),
    claimAutomationRun: vi.fn(),
    heartbeatAutomationRun: vi.fn(),
    MAX_MISSED_RUN_COUNT: 1000,
    MISSED_RUN_FAILURE_CODES: ['MISSED_OFFLINE', 'MISSED_COLLAPSED'],
    recordMissedAutomationRuns: vi.fn(),
    registerAutomationMachineKey: vi.fn(),
    reportAutomationRun: vi.fn(),
    startAutomationRun: vi.fn(),
    syncAutomations: vi.fn(),
    emitAutomationUpdate: vi.fn(),
    emitProjectAutomationUpdate: vi.fn(),
    claimSessionFollowup: vi.fn(),
    deliverSessionFollowupMessage: vi.fn(),
    reportSessionFollowupEvaluation: vi.fn(),
    syncSessionFollowups: vi.fn(),
    emitSessionFollowupMessageUpdate: vi.fn(),
    automationRunDeliveryRecord: vi.fn(),
}));
vi.mock('@/app/automation/automationExecutionService', () => services);
vi.mock('@/app/automation/sessionFollowupExecutionService', () => services);
vi.mock('@/app/automation/automationRunDeliveryRecord', () => ({ automationRunDeliveryRecord: services.automationRunDeliveryRecord }));
vi.mock('@/app/automation/automationUpdate', () => ({
    emitAutomationUpdate: services.emitAutomationUpdate,
    emitProjectAutomationUpdate: services.emitProjectAutomationUpdate,
}));
vi.mock('@/app/automation/sessionFollowupUpdate', () => ({
    emitSessionFollowupMessageUpdate: services.emitSessionFollowupMessageUpdate,
}));
const tx = vi.hoisted(() => ({ machine: { findUnique: vi.fn(async () => ({ automationKeyVersion: 1 })) } }));
vi.mock('@/storage/inTx', () => ({ inTx: (callback: (tx: unknown) => unknown) => callback(tx) }));
vi.mock('@/app/machine/workMachineExecution', () => ({
    // These sockets carry no device credential: the worker lock is the legacy one.
    lockWorkMachineWorker: (tx: unknown, worker: { accountId: string; machineId: string }, device: unknown) => {
        if (device) throw new Error('device credentials are covered by the pglite spec');
        return services.lockLegacyWorkMachineExecution(tx, worker.accountId, worker.machineId);
    },
}));

import { automationSocketHandler } from './automationSocketHandler';

describe('automationSocketHandler', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        services.lockLegacyWorkMachineExecution.mockResolvedValue(true);
        process.env.SAYCODE_AUTOMATION_ENABLED = 'true';
    });
    afterEach(() => delete process.env.SAYCODE_AUTOMATION_ENABLED);

    it('checks current authority inside the worker transaction before claiming a scheduled run', async () => {
        const handlers = new Map<string, Function>();
        const socket = { on: vi.fn((event: string, handler: Function) => handlers.set(event, handler)) };
        services.lockLegacyWorkMachineExecution.mockResolvedValueOnce(false);
        services.claimAutomationRun.mockResolvedValue({ ok: true, value: { projectId: 'p1' } });
        automationSocketHandler('account-1', 'machine-1', socket as never);
        const callback = vi.fn();
        await handlers.get('automation-claim')!({ automationId: 'a1', generation: 1, scheduledFor: 0 }, callback);
        expect(services.lockLegacyWorkMachineExecution).toHaveBeenCalledWith(tx, 'account-1', 'machine-1');
        expect(services.claimAutomationRun).not.toHaveBeenCalled();
        expect(callback).toHaveBeenCalledWith({ ok: false, error: 'forbidden' });
    });

    it.each([undefined, 0, 1, 99])('validates explicit isolation readiness on authenticated key registration (%s)', async contextIsolationVersion => {
        const handlers = new Map<string, Function>();
        const socket = { on: vi.fn((event: string, handler: Function) => handlers.set(event, handler)) };
        services.registerAutomationMachineKey.mockResolvedValue({ ok: true, value: { keyVersion: 1 } });
        automationSocketHandler('account-1', 'machine-1', socket as never);
        const callback = vi.fn();
        await handlers.get('automation-key-register')!({ expectedKeyVersion: 0, publicKey: Buffer.alloc(32).toString('base64'),
            protocolVersion: 99, ...(contextIsolationVersion === undefined ? {} : { contextIsolationVersion }), accountId: 'foreign', machineId: 'foreign' }, callback);
        if (contextIsolationVersion === 99) {
            expect(services.registerAutomationMachineKey).not.toHaveBeenCalled();
            expect(callback).toHaveBeenCalledWith({ ok: false, error: 'invalid-input' });
        } else expect(services.registerAutomationMachineKey).toHaveBeenCalledWith(tx, 'account-1', 'machine-1', {
            expectedKeyVersion: 0, publicKey: new Uint8Array(32), protocolVersion: 99, contextIsolationVersion: contextIsolationVersion ?? 0,
        });
    });

    it('accepts the isolated codec advertisement without accepting retired execution semantics', async () => {
        const handlers = new Map<string, Function>();
        const socket = { on: vi.fn((event: string, handler: Function) => handlers.set(event, handler)) };
        services.syncAutomations.mockResolvedValue({ ok: true, value: { changes: [], nextSeq: 0n } });
        automationSocketHandler('account-1', 'machine-1', socket as never);
        const callback = vi.fn();
        await handlers.get('automation-sync')!({ afterSeq: '0', limit: 100, payloadVersions: [1, 4, 6] }, callback);
        expect(services.syncAutomations).toHaveBeenCalledWith(tx, 'account-1', 'machine-1', { afterSeq: 0n, limit: 100, payloadVersions: [1, 4, 6] });
        expect(callback).toHaveBeenCalledWith(expect.objectContaining({ ok: true }));
    });

    it('fails closed when the global rollout flag is disabled', async () => {
        process.env.SAYCODE_AUTOMATION_ENABLED = 'false';
        const handlers = new Map<string, Function>();
        const socket = { on: vi.fn((event: string, handler: Function) => handlers.set(event, handler)) };
        automationSocketHandler('account-1', 'machine-1', socket as never);

        const callback = vi.fn();
        await handlers.get('automation-sync')!({ afterSeq: '0', limit: 100 }, callback);
        expect(callback).toHaveBeenCalledWith({ ok: false, error: 'feature-disabled' });
        expect(services.syncAutomations).not.toHaveBeenCalled();
    });

    it('records a refused result delivery on the machine\'s own run and tells the project only when it changed', async () => {
        const handlers = new Map<string, Function>();
        const socket = { on: vi.fn((event: string, handler: Function) => handlers.set(event, handler)) };
        automationSocketHandler('account-1', 'machine-1', socket as never);
        const callback = vi.fn();
        services.automationRunDeliveryRecord.mockResolvedValueOnce({ ok: true, value: { projectId: 'p1', automationId: 'a1', changed: true } });

        await handlers.get('automation-run-delivery')!({ runId: 'r1', code: 'NOT_OWNER', machineId: 'foreign' }, callback);

        expect(services.automationRunDeliveryRecord).toHaveBeenCalledWith(tx, 'account-1', 'machine-1', { runId: 'r1', code: 'NOT_OWNER' });
        expect(callback).toHaveBeenCalledWith({ ok: true, value: { projectId: 'p1', automationId: 'a1', changed: true } });
        expect(services.emitProjectAutomationUpdate).toHaveBeenCalledWith('p1', { projectId: 'p1', automationId: 'a1', runId: 'r1', reason: 'run' }, 'account-1');

        services.automationRunDeliveryRecord.mockResolvedValueOnce({ ok: true, value: { projectId: 'p1', automationId: 'a1', changed: false } });
        await handlers.get('automation-run-delivery')!({ runId: 'r1', code: null }, callback);
        expect(services.automationRunDeliveryRecord).toHaveBeenLastCalledWith(tx, 'account-1', 'machine-1', { runId: 'r1', code: null });
        expect(services.emitProjectAutomationUpdate).toHaveBeenCalledTimes(1);

        for (const code of ['not closed', 'X'.repeat(65), 7, undefined]) {
            await handlers.get('automation-run-delivery')!({ runId: 'r1', code }, callback);
            expect(callback).toHaveBeenLastCalledWith({ ok: false, error: 'invalid-input' });
        }
        expect(services.automationRunDeliveryRecord).toHaveBeenCalledTimes(2);
    });

    it('registers the machine-only surface and ignores body identity fields', async () => {
        const handlers = new Map<string, Function>();
        const socket = { on: vi.fn((event: string, handler: Function) => handlers.set(event, handler)) };
        services.syncAutomations.mockResolvedValue({
            ok: true,
            value: { serverTime: new Date(10), nextSeq: 2n, changes: [{
                seq: 2n, kind: 'UPSERT', payloadCiphertext: new Uint8Array([1]), machineKeyEnvelope: new Uint8Array([2]),
            }] },
        });
        automationSocketHandler('account-1', 'machine-1', socket as never);

        expect([...handlers.keys()].sort()).toEqual([
            'automation-claim', 'automation-conversation-deliver', 'automation-key-register', 'automation-missed-record', 'automation-run-delivery',
            'automation-run-heartbeat', 'automation-run-report', 'automation-run-start', 'automation-sync', 'automation-sync-ack',
            'session-followup-claim', 'session-followup-deliver', 'session-followup-evaluate',
            'session-followup-sync',
        ]);
        const callback = vi.fn();
        await handlers.get('automation-sync')!({ afterSeq: '0', limit: 100, machineId: 'foreign' }, callback);
        expect(services.syncAutomations).toHaveBeenCalledWith(tx, 'account-1', 'machine-1', { afterSeq: 0n, limit: 100 });
        expect(callback).toHaveBeenCalledWith({ ok: true, value: expect.objectContaining({
            nextSeq: '2',
            changes: [expect.objectContaining({ payloadCiphertext: 'AQ==', machineKeyEnvelope: 'Ag==' })],
        }) });
    });

    it('keeps legacy sync available to a withdrawn .383 client advertising the retired codec', async () => {
        const handlers = new Map<string, Function>();
        const socket = { on: vi.fn((event: string, handler: Function) => handlers.set(event, handler)) };
        services.syncAutomations.mockResolvedValue({ ok: true, value: { serverTime: new Date(10), nextSeq: 0n, changes: [] } });
        automationSocketHandler('account-1', 'machine-1', socket as never);
        const callback = vi.fn();
        await handlers.get('automation-sync')!({ afterSeq: '0', limit: 100, payloadVersions: [1, 4, 5] }, callback);
        expect(callback).toHaveBeenCalledWith(expect.objectContaining({ ok: true }));
        expect(services.syncAutomations).toHaveBeenCalledWith(tx, 'account-1', 'machine-1', { afterSeq: 0n, limit: 100, payloadVersions: [1, 4, 5] });
    });

    it('registers run-now protocol support and treats an older daemon as version 1', async () => {
        const handlers = new Map<string, Function>();
        const socket = { on: vi.fn((event: string, handler: Function) => handlers.set(event, handler)) };
        services.registerAutomationMachineKey.mockResolvedValue({
            ok: true,
            value: { keyVersion: 4, invalidatedProjectIds: ['project-1'] },
        });
        automationSocketHandler('account-1', 'machine-1', socket as never);
        const key = Buffer.from(new Uint8Array(32)).toString('base64');

        await handlers.get('automation-key-register')!({
            expectedKeyVersion: 3, publicKey: key, protocolVersion: 2,
        }, vi.fn());
        expect(services.registerAutomationMachineKey).toHaveBeenLastCalledWith(
            tx, 'account-1', 'machine-1', expect.objectContaining({ protocolVersion: 2 }),
        );

        await handlers.get('automation-key-register')!({ expectedKeyVersion: 3, publicKey: key }, vi.fn());
        expect(services.registerAutomationMachineKey).toHaveBeenLastCalledWith(
            tx, 'account-1', 'machine-1', expect.objectContaining({ protocolVersion: 1 }),
        );
        expect(services.emitProjectAutomationUpdate).toHaveBeenCalledWith(
            'project-1', { projectId: 'project-1', reason: 'sync' }, 'account-1',
        );
    });

    it('accepts a pending historical NO_CHANGE report without restoring v5 execution', async () => {
        const handlers = new Map<string, Function>();
        const socket = { on: vi.fn((event: string, handler: Function) => handlers.set(event, handler)) };
        services.reportAutomationRun.mockResolvedValue({ ok: true, value: { idempotent: true, projectId: 'project-1' } });
        automationSocketHandler('account-1', 'machine-1', socket as never);
        const callback = vi.fn();
        await handlers.get('automation-run-report')!({ runId: 'old', claimToken: 'claim', reportId: 'report', status: 'COMPLETED', outcome: 'NO_CHANGE', sessionId: null, detailCiphertext: null }, callback);
        expect(callback).toHaveBeenCalledWith(expect.objectContaining({ ok: true }));
        expect(services.reportAutomationRun).toHaveBeenCalledWith(tx, 'account-1', 'machine-1', expect.objectContaining({ outcome: 'NO_CHANGE' }));
    });

    it.each([undefined, null, 'WORKSPACE_BUSY'])('preserves the heartbeat state field without accepting body identity (%s)', async holdCode => {
        const handlers = new Map<string, Function>();
        const socket = { on: vi.fn((event: string, handler: Function) => handlers.set(event, handler)) };
        services.heartbeatAutomationRun.mockResolvedValue({ ok: true, value: { runLeaseExpiresAt: new Date(1000) } });
        automationSocketHandler('account-1', 'machine-1', socket as never);
        const input = { runId: 'run-1', claimToken: 'claim', ...(holdCode !== undefined ? { holdCode } : {}) }, callback = vi.fn();
        await handlers.get('automation-run-heartbeat')!({ ...input, machineId: 'foreign', accountId: 'foreign' }, callback);
        expect(services.heartbeatAutomationRun).toHaveBeenCalledWith(tx, 'account-1', 'machine-1', input);
        expect(callback).toHaveBeenCalledWith(expect.objectContaining({ ok: true }));
    });

    it.each(['private diagnostic', 1])('rejects an invalid heartbeat state before invoking storage (%s)', async holdCode => {
        const handlers = new Map<string, Function>();
        const socket = { on: vi.fn((event: string, handler: Function) => handlers.set(event, handler)) };
        automationSocketHandler('account-1', 'machine-1', socket as never);
        const callback = vi.fn();
        await handlers.get('automation-run-heartbeat')!({ runId: 'run-1', claimToken: 'claim', holdCode }, callback);
        expect(callback).toHaveBeenCalledWith({ ok: false, error: 'invalid-heartbeat' });
        expect(services.heartbeatAutomationRun).not.toHaveBeenCalled();
    });

    it('accepts a safe automation failure code and rejects unstructured values', async () => {
        const handlers = new Map<string, Function>();
        const socket = { on: vi.fn((event: string, handler: Function) => handlers.set(event, handler)) };
        services.reportAutomationRun.mockResolvedValue({
            ok: true, value: { idempotent: false, projectId: 'project-1' },
        });
        automationSocketHandler('account-1', 'machine-1', socket as never);

        const accepted = vi.fn();
        await handlers.get('automation-run-report')!({
            runId: 'run-1', claimToken: 'claim', reportId: 'report-1', status: 'FAILED',
            outcome: 'ERROR', sessionId: null, detailCiphertext: null,
            failureCode: 'CONNECTOR_RUNTIME_UNAVAILABLE',
            degradedCode: null,
        }, accepted);
        expect(services.reportAutomationRun).toHaveBeenCalledWith(
            tx, 'account-1', 'machine-1', expect.objectContaining({
                failureCode: 'CONNECTOR_RUNTIME_UNAVAILABLE',
                degradedCode: null,
            }),
        );

        const degraded = vi.fn();
        await handlers.get('automation-run-report')!({
            runId: 'run-2', claimToken: 'claim', reportId: 'report-2', status: 'COMPLETED',
            outcome: 'WOKE', sessionId: 'session-1', detailCiphertext: null, failureCode: null,
            degradedCode: 'GRANT_MISSING',
            notificationOnly: true,
            queueDepth: 2, queuePosition: 1, queueTotal: 3, queueEstimatedAt: 1234,
        }, degraded);
        expect(services.reportAutomationRun).toHaveBeenLastCalledWith(
            tx, 'account-1', 'machine-1', expect.objectContaining({
                degradedCode: 'GRANT_MISSING', notificationOnly: true,
                queueDepth: 2, queuePosition: 1, queueTotal: 3,
                queueEstimatedAt: new Date(1234),
            }),
        );

        const rejected = vi.fn();
        await handlers.get('automation-run-report')!({
            runId: 'run-2', claimToken: 'claim', reportId: 'report-2', status: 'FAILED',
            outcome: 'ERROR', sessionId: null, detailCiphertext: null,
            failureCode: 'secret: do not log',
        }, rejected);
        expect(rejected).toHaveBeenCalledWith({ ok: false, error: 'invalid-input' });
    });

    it('binds session follow-up delivery to the authenticated machine socket', async () => {
        const handlers = new Map<string, Function>();
        const socket = { on: vi.fn((event: string, handler: Function) => handlers.set(event, handler)) };
        services.deliverSessionFollowupMessage.mockResolvedValue({
            ok: true,
            value: {
                followup: { projectId: 'project-1', sessionId: 'session-1' },
                idempotent: false,
                messageSeq: 12,
                deliveredMessage: {
                    id: 'message-1', localId: 'local-1',
                    createdAt: new Date(10), updatedAt: new Date(11),
                },
            },
        });
        automationSocketHandler('account-1', 'machine-1', socket as never);
        const callback = vi.fn();
        await handlers.get('session-followup-deliver')!({
            wireVersion: 1,
            followupId: 'followup-1', generation: 2, step: 3, claimToken: 'claim',
            expectedSeq: 11, localId: 'local-1', contentCiphertext: 'AQ==',
            machineId: 'foreign-machine',
        }, callback);
        expect(services.deliverSessionFollowupMessage).toHaveBeenCalledWith(
            tx, 'account-1', 'machine-1', expect.objectContaining({ followupId: 'followup-1' }),
        );
        expect(callback).toHaveBeenCalledWith({ ok: true, value: expect.objectContaining({ messageSeq: 12 }) });
        expect(services.emitSessionFollowupMessageUpdate).toHaveBeenCalledWith({
            userId: 'account-1', sessionId: 'session-1', id: 'message-1', seq: 12,
            localId: 'local-1', contentCiphertext: 'AQ==',
            createdAt: new Date(10), updatedAt: new Date(11),
        });
        expect(services.emitProjectAutomationUpdate).toHaveBeenCalledWith(
            'project-1',
            { projectId: 'project-1', reason: 'sync' },
            'account-1',
        );
    });

    it('rejects follow-up payloads outside the shared versioned wire contract', async () => {
        const handlers = new Map<string, Function>();
        const socket = { on: vi.fn((event: string, handler: Function) => handlers.set(event, handler)) };
        automationSocketHandler('account-1', 'machine-1', socket as never);

        const invalidCiphertext = vi.fn();
        await handlers.get('session-followup-deliver')!({
            wireVersion: 1,
            followupId: 'followup-1', generation: 2, step: 3, claimToken: 'claim',
            expectedSeq: 11, localId: 'local-1', contentCiphertext: 'not base64!',
        }, invalidCiphertext);
        expect(invalidCiphertext).toHaveBeenCalledWith({ ok: false, error: 'invalid-input' });

        const controlPlaneCode = vi.fn();
        await handlers.get('session-followup-evaluate')!({
            wireVersion: 1,
            followupId: 'followup-1', generation: 2, step: 3, claimToken: 'claim',
            decision: 'TERMINATE', observedSeq: 12, terminalCode: 'STOPPED',
        }, controlPlaneCode);
        expect(controlPlaneCode).toHaveBeenCalledWith({ ok: false, error: 'invalid-input' });
        expect(services.deliverSessionFollowupMessage).not.toHaveBeenCalled();
        expect(services.reportSessionFollowupEvaluation).not.toHaveBeenCalled();
    });

    // specs/automation-request-surge R1/R2 — a project-scoped automation change must
    // never be announced as `projectId: null`, which every Desktop client reads as
    // "invalidate every project". The project ids come from the authorized service
    // result, never from the socket payload.
    function bind() {
        const handlers = new Map<string, Function>();
        const socket = { on: vi.fn((event: string, handler: Function) => handlers.set(event, handler)) };
        automationSocketHandler('account-1', 'machine-1', socket as never);
        return handlers;
    }

    it('denies claims, starts and acknowledgements on a socket without a current key registration', async () => {
        const handlers = bind();
        for (const [event, body] of [
            ['automation-claim', { automationId: 'a1', generation: 1, scheduledFor: 0 }],
            ['automation-run-start', { runId: 'r1', claimToken: 'token' }],
            ['automation-sync-ack', { items: [{ automationId: 'a1', revision: 2, machineKeyVersion: 1 }] }],
        ] as const) {
            const callback = vi.fn();
            await handlers.get(event)!(body, callback);
            expect(callback).toHaveBeenCalledWith({ ok: false, error: 'key-version-conflict' });
        }
    });

    async function registered() {
        const handlers = bind();
        services.registerAutomationMachineKey.mockResolvedValueOnce({ ok: true, value: { keyVersion: 1 } });
        await handlers.get('automation-key-register')!({ expectedKeyVersion: 1, publicKey: Buffer.alloc(32).toString('base64') }, vi.fn());
        return handlers;
    }

    it('rejects a mismatched ACK and a stale socket after a concurrent rotation', async () => {
        const handlers = await registered();
        const callback = vi.fn();
        await handlers.get('automation-sync-ack')!({ items: [{ automationId: 'x', revision: 3, machineKeyVersion: 2 }] }, callback);
        expect(services.ackAutomationSync).not.toHaveBeenCalled();
        tx.machine.findUnique.mockResolvedValueOnce({ automationKeyVersion: 2 });
        await handlers.get('automation-claim')!({ automationId: 'x', generation: 3, scheduledFor: 0 }, callback);
        expect(services.claimAutomationRun).not.toHaveBeenCalled();
        expect(callback.mock.calls).toEqual(Array(2).fill([{ ok: false, error: 'key-version-conflict' }]));
    });

    it('invalidates only the projects the acknowledgement actually advanced', async () => {
        const handlers = await registered();
        services.ackAutomationSync.mockResolvedValue({
            ok: true,
            value: { acknowledged: 2, affectedProjectIds: ['project-1', 'project-2'] },
        });

        await handlers.get('automation-sync-ack')!({
            items: [{ automationId: 'automation-1', revision: 2 }],
            projectId: 'attacker-supplied-project',
        }, vi.fn());

        expect(services.emitAutomationUpdate).not.toHaveBeenCalled();
        expect(services.emitProjectAutomationUpdate.mock.calls).toEqual([
            ['project-1', { projectId: 'project-1', reason: 'sync' }, 'account-1'],
            ['project-2', { projectId: 'project-2', reason: 'sync' }, 'account-1'],
        ]);
    });

    it('emits nothing for an acknowledgement that changed no automation', async () => {
        const handlers = await registered();
        services.ackAutomationSync.mockResolvedValue({
            ok: true,
            value: { acknowledged: 0, affectedProjectIds: [] },
        });

        const callback = vi.fn();
        await handlers.get('automation-sync-ack')!({
            items: [{ automationId: 'automation-1', revision: 2 }],
        }, callback);

        expect(callback).toHaveBeenCalledWith({ ok: true, value: { acknowledged: 0, affectedProjectIds: [] } });
        expect(services.emitAutomationUpdate).not.toHaveBeenCalled();
        expect(services.emitProjectAutomationUpdate).not.toHaveBeenCalled();
    });

    it('emits nothing when an acknowledgement fails', async () => {
        const handlers = await registered();
        services.ackAutomationSync.mockResolvedValue({ ok: false, error: 'sync-failed' });

        await handlers.get('automation-sync-ack')!({
            items: [{ automationId: 'automation-1', revision: 2 }],
        }, vi.fn());

        expect(services.emitAutomationUpdate).not.toHaveBeenCalled();
        expect(services.emitProjectAutomationUpdate).not.toHaveBeenCalled();
    });

    it('scopes a claimed run to the project the service resolved', async () => {
        const handlers = await registered();
        services.claimAutomationRun.mockResolvedValue({
            ok: true,
            value: { runId: 'run-1', claimToken: 'token', projectId: 'project-7' },
        });

        await handlers.get('automation-claim')!({
            automationId: 'automation-1', generation: 3, scheduledFor: 1000,
            projectId: 'attacker-supplied-project',
        }, vi.fn());

        expect(services.emitAutomationUpdate).not.toHaveBeenCalled();
        expect(services.emitProjectAutomationUpdate).toHaveBeenCalledWith(
            'project-7',
            { projectId: 'project-7', automationId: 'automation-1', reason: 'run' },
            'account-1',
        );
    });

    it('forwards a catch-up claim only when the daemon sends an explicit true', async () => {
        // specs/scheduled-missed-run-policy R11 — a truthy string or number must not widen the claim window.
        const handlers = await registered();
        services.claimAutomationRun.mockResolvedValue({ ok: false, error: 'claim-denied' });
        const claimInputs = () => services.claimAutomationRun.mock.calls.map((call: unknown[]) => call[3]);

        await handlers.get('automation-claim')!({ automationId: 'automation-1', generation: 3, scheduledFor: 1000, catchUp: true }, vi.fn());
        await handlers.get('automation-claim')!({ automationId: 'automation-1', generation: 3, scheduledFor: 1000, catchUp: 'true' }, vi.fn());
        await handlers.get('automation-claim')!({ automationId: 'automation-1', generation: 3, scheduledFor: 1000 }, vi.fn());

        expect(claimInputs()).toEqual([
            { automationId: 'automation-1', generation: 3, scheduledFor: new Date(1000), catchUp: true },
            { automationId: 'automation-1', generation: 3, scheduledFor: new Date(1000) },
            { automationId: 'automation-1', generation: 3, scheduledFor: new Date(1000) },
        ]);
    });

    it('acknowledges the daemon before the project update fan-out settles', async () => {
        // 데몬의 자동화 tick 은 이 ack 를 기다린다. fan-out 이 늦으면 ack 도 늦었고,
        // 2026-10-24 에는 ack 하나가 영영 오지 않아 한 머신의 자동화가 재시작 전까지 멈췄다.
        const handlers = await registered();
        services.claimAutomationRun.mockResolvedValue({
            ok: true,
            value: { runId: 'run-1', claimToken: 'token', projectId: 'project-7' },
        });
        let release!: () => void;
        services.emitProjectAutomationUpdate.mockReturnValueOnce(new Promise<void>((resolve) => { release = resolve; }));

        const callback = vi.fn();
        const pending = handlers.get('automation-claim')!({
            automationId: 'automation-1', generation: 3, scheduledFor: 1000,
        }, callback);

        await vi.waitFor(() => expect(callback).toHaveBeenCalledWith({
            ok: true, value: { runId: 'run-1', claimToken: 'token', projectId: 'project-7' },
        }));
        release();
        await pending;
    });

    it('answers invalid-input when the result cannot be put on the wire, instead of leaving the ack unanswered', async () => {
        // ack 를 fan-out 앞으로 옮기면서 wire() 를 감싸던 try 가 빠지면, 직렬화 예외가 핸들러 밖으로
        // 새어 ack 없는 요청이 된다 — 데몬 쪽에서는 30초 타임아웃으로만 보인다.
        const handlers = await registered();
        services.claimAutomationRun.mockResolvedValue({
            ok: true,
            value: { get runId(): string { throw new Error('unserializable'); } },
        });

        const callback = vi.fn();
        await handlers.get('automation-claim')!({
            automationId: 'automation-1', generation: 3, scheduledFor: 1000,
        }, callback);

        expect(callback).toHaveBeenCalledWith({ ok: false, error: 'invalid-input' });
        expect(callback).toHaveBeenCalledTimes(1);
        expect(services.emitProjectAutomationUpdate).not.toHaveBeenCalled();
    });

    it('keeps a successful acknowledgement when the project update fan-out fails', async () => {
        const handlers = await registered();
        services.reportAutomationRun.mockResolvedValue({
            ok: true, value: { idempotent: false, projectId: 'project-7' },
        });
        services.emitProjectAutomationUpdate.mockRejectedValueOnce(new Error('redis down'));

        const callback = vi.fn();
        await handlers.get('automation-run-report')!({
            runId: 'run-1', claimToken: 'token', reportId: 'report-1', status: 'COMPLETED',
            outcome: 'WOKE', sessionId: 'session-1', detailCiphertext: null,
        }, callback);

        // 보고는 이미 커밋됐다. fan-out 실패를 invalid-input 으로 돌려주면 데몬이 같은 보고를 영영 재시도한다.
        expect(callback).toHaveBeenCalledWith({ ok: true, value: { idempotent: false, projectId: 'project-7' } });
        expect(callback).toHaveBeenCalledTimes(1);
    });

    it('scopes a started run to the project the service resolved', async () => {
        const handlers = await registered();
        services.startAutomationRun.mockResolvedValue({
            ok: true,
            value: { runLeaseExpiresAt: new Date(10), projectId: 'project-7' },
        });

        await handlers.get('automation-run-start')!({ runId: 'run-1', claimToken: 'token' }, vi.fn());

        expect(services.emitAutomationUpdate).not.toHaveBeenCalled();
        expect(services.emitProjectAutomationUpdate).toHaveBeenCalledWith(
            'project-7',
            { projectId: 'project-7', runId: 'run-1', reason: 'run' },
            'account-1',
        );
    });

    it('scopes a reported run to its project and stays silent on an idempotent replay', async () => {
        const handlers = await registered();
        services.reportAutomationRun.mockResolvedValue({
            ok: true, value: { idempotent: false, projectId: 'project-7' },
        });
        const report = {
            runId: 'run-1', claimToken: 'token', reportId: 'report-1', status: 'FAILED',
            outcome: 'ERROR', sessionId: null, detailCiphertext: null,
            failureCode: 'TOOL_INVENTORY_EMPTY',
        };

        await handlers.get('automation-run-report')!(report, vi.fn());
        expect(services.emitProjectAutomationUpdate).toHaveBeenCalledWith(
            'project-7',
            { projectId: 'project-7', runId: 'run-1', reason: 'run' },
            'account-1',
        );

        services.emitProjectAutomationUpdate.mockClear();
        services.emitAutomationUpdate.mockClear();
        services.reportAutomationRun.mockResolvedValue({
            ok: true, value: { idempotent: true, projectId: 'project-7' },
        });

        await handlers.get('automation-run-report')!(report, vi.fn());
        expect(services.emitProjectAutomationUpdate).not.toHaveBeenCalled();
        expect(services.emitAutomationUpdate).not.toHaveBeenCalled();
    });

    it('records a missed gap for the socket machine, scoped to its project, silent on a replay', async () => {
        const handlers = await registered();
        services.recordMissedAutomationRuns.mockResolvedValue({
            ok: true, value: { runId: 'run-9', idempotent: false, countRaised: false, projectId: 'project-7' },
        });
        const gap = {
            automationId: 'automation-1', generation: 3, firstMissedAt: 1000, missedCount: 8,
            failureCode: 'MISSED_OFFLINE', machineId: 'foreign', projectId: 'attacker-supplied-project',
        };
        const callback = vi.fn();

        await handlers.get('automation-missed-record')!(gap, callback);
        expect(services.recordMissedAutomationRuns).toHaveBeenCalledWith(tx, 'account-1', 'machine-1', {
            automationId: 'automation-1', generation: 3, firstMissedAt: new Date(1000), missedCount: 8,
            failureCode: 'MISSED_OFFLINE',
        });
        expect(callback).toHaveBeenCalledWith({ ok: true, value: { runId: 'run-9', idempotent: false, countRaised: false, projectId: 'project-7' } });
        expect(services.emitProjectAutomationUpdate).toHaveBeenCalledWith(
            'project-7',
            { projectId: 'project-7', automationId: 'automation-1', reason: 'run' },
            'account-1',
        );

        services.emitProjectAutomationUpdate.mockClear();
        services.recordMissedAutomationRuns.mockResolvedValue({
            ok: true, value: { runId: 'run-9', idempotent: true, countRaised: false, projectId: 'project-7' },
        });
        await handlers.get('automation-missed-record')!(gap, vi.fn());
        expect(services.emitProjectAutomationUpdate).not.toHaveBeenCalled();

        // A replay that raised the stored count changed what the history shows.
        services.recordMissedAutomationRuns.mockResolvedValue({
            ok: true, value: { runId: 'run-9', idempotent: true, countRaised: true, projectId: 'project-7' },
        });
        await handlers.get('automation-missed-record')!(gap, vi.fn());
        expect(services.emitProjectAutomationUpdate).toHaveBeenCalledTimes(1);
    });

    it('answers record-failed, not invalid-input, when storing the gap fails so the daemon retries', async () => {
        const handlers = await registered();
        services.recordMissedAutomationRuns.mockRejectedValue(new Error('connection terminated'));
        const callback = vi.fn();
        await handlers.get('automation-missed-record')!({
            automationId: 'automation-1', generation: 3, firstMissedAt: 1000, missedCount: 8, failureCode: 'MISSED_OFFLINE',
        }, callback);
        expect(callback).toHaveBeenCalledWith({ ok: false, error: 'record-failed' });
        expect(services.emitProjectAutomationUpdate).not.toHaveBeenCalled();
    });

    it.each([
        { failureCode: 'SOMETHING_ELSE' },
        { missedCount: 0 },
        { missedCount: 1001 },
        { firstMissedAt: 'yesterday' },
        { firstMissedAt: 8_640_000_000_000_001 },
        { generation: 0 },
    ])('rejects a malformed missed gap %o before touching the database', async (patch) => {
        const handlers = await registered();
        const callback = vi.fn();
        await handlers.get('automation-missed-record')!({
            automationId: 'automation-1', generation: 3, firstMissedAt: 1000, missedCount: 8, failureCode: 'MISSED_OFFLINE',
            ...patch,
        }, callback);
        expect(callback).toHaveBeenCalledWith({ ok: false, error: 'invalid-input' });
        expect(services.recordMissedAutomationRuns).not.toHaveBeenCalled();
    });

    it('keeps the machine-key rotation account-wide', async () => {
        const handlers = bind();
        services.registerAutomationMachineKey.mockResolvedValue({
            ok: true, value: { keyVersion: 4, invalidatedProjectIds: [], targetChanged: true },
        });

        await handlers.get('automation-key-register')!({
            expectedKeyVersion: 3,
            publicKey: Buffer.from(new Uint8Array(32)).toString('base64'),
        }, vi.fn());

        expect(services.emitAutomationUpdate).toHaveBeenCalledWith(
            'account-1', { projectId: null, reason: 'machine-key' },
        );
    });

    // 데몬은 소켓에 붙을 때마다 같은 키를 다시 등록한다. 계정 전체 이벤트는 그 계정의 모든
    // Desktop 이 전 프로젝트를 다시 읽게 하므로, CLI 일괄 업데이트처럼 데몬 여러 대가
    // 재접속하는 구간에 요청 폭주를 만든다 — 대상이 실제로 바뀐 경우에만 보낸다.
    it('stays silent account-wide when a reconnecting daemon re-registers an unchanged key', async () => {
        const handlers = bind();
        services.registerAutomationMachineKey.mockResolvedValue({
            ok: true, value: { keyVersion: 4, invalidatedProjectIds: ['project-1'], targetChanged: false },
        });
        const callback = vi.fn();

        await handlers.get('automation-key-register')!({
            expectedKeyVersion: 4,
            publicKey: Buffer.from(new Uint8Array(32)).toString('base64'),
        }, callback);

        expect(callback).toHaveBeenCalledWith({ ok: true, value: expect.objectContaining({ keyVersion: 4 }) });
        expect(services.emitAutomationUpdate).not.toHaveBeenCalled();
        expect(services.emitProjectAutomationUpdate).toHaveBeenCalledWith(
            'project-1', { projectId: 'project-1', reason: 'sync' }, 'account-1',
        );
    });

});

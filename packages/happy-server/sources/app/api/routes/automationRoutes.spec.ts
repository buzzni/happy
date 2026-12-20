import fastify from 'fastify';
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from 'fastify-type-provider-zod';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Fastify } from '../types';
import { signChatAutomationLifecycle } from '@slopus/happy-wire/chatAutomationLifecycleToken';

const mocks = vi.hoisted(() => ({
    activateAutomationAdoption: vi.fn(),
    adoptAutomation: vi.fn(),
    createAutomation: vi.fn(),
    createRegisteredAutomation: vi.fn(),
    getRegisteredAutomation: vi.fn(),
    deleteAutomation: vi.fn(),
    getAutomationTarget: vi.fn(),
    listAutomationRuns: vi.fn(),
    listAutomations: vi.fn(),
    replaceAutomationViewerKeyIfUnused: vi.fn(),
    requestAutomationRun: vi.fn(),
    resolveAutomationRunMcpContext: vi.fn(),
    setAutomationViewerKey: vi.fn(),
    updateAutomation: vi.fn(),
    emitAutomationUpdate: vi.fn(),
    emitProjectAutomationUpdate: vi.fn(),
    readChatAutomationImpact: vi.fn(async () => ({ total: 2, paused: 1, running: 1 })),
    transitionChatAutomations: vi.fn(async () => ({ total: 0, paused: 0, running: 0 })),
}));

vi.mock('@/storage/db', () => ({ db: {} }));
vi.mock('@/storage/inTx', () => ({ inTx: (callback: (tx: unknown) => unknown) => callback({}) }));
vi.mock('@/app/automation/automationService', () => mocks);
vi.mock('@/app/automation/automationChatLifecycle', () => ({ readChatAutomationImpact: mocks.readChatAutomationImpact, transitionChatAutomations: mocks.transitionChatAutomations }));
vi.mock('@/app/automation/automationExecutionService', () => ({
    resolveAutomationRunMcpContext: mocks.resolveAutomationRunMcpContext,
}));
vi.mock('@/app/automation/automationUpdate', () => ({
    emitAutomationUpdate: mocks.emitAutomationUpdate,
    emitProjectAutomationUpdate: mocks.emitProjectAutomationUpdate,
}));

import { automationRoutes } from './automationRoutes';

function record() {
    return {
        id: 'automation-1',
        projectId: 'project-1',
        ownerAccountId: 'user-1',
        machineAccountId: 'machine-owner',
        machineId: 'machine-1',
        revision: 1,
        generation: 1,
        payloadVersion: 1,
        payloadCiphertext: new Uint8Array([1, 2, 3]),
        viewerKeyId: 'viewer-key',
        viewerKeyVersion: 1,
        viewerKeyEnvelope: new Uint8Array([4, 5]),
        machineKeyVersion: 1,
        machineKeyEnvelope: new Uint8Array([6, 7]),
        paused: false,
        runRequestedAt: null,
        enabledAt: new Date(10),
        deletedAt: null,
        appliedRevision: 0,
        appliedAt: null,
        legacyMachineId: null,
        legacyAutomationId: null,
        legacyMigrationPending: false,
        legacyDesiredPaused: null,
        createdAt: new Date(20),
        updatedAt: new Date(30),
    };
}

async function makeApp() {
    const app = fastify().withTypeProvider<ZodTypeProvider>();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    app.decorate('authenticate', async (request: { userId: string }) => { request.userId = 'user-1'; });
    automationRoutes(app as unknown as Fastify);
    return app;
}

describe('automationRoutes', () => {
    it.each([4, 6])('exposes readonly registration recovery and only paused v%s idempotent creation', async payloadVersion => {
        const app = await makeApp();
        const url = '/v1/projects/project-1/automations/registrations/registration-key-1';
        mocks.getRegisteredAutomation.mockResolvedValue({ ok: true, value: null });
        const missing = await app.inject({ method: 'GET', url });
        expect(missing.statusCode).toBe(200); expect(missing.json()).toEqual({ automation: null });
        expect(mocks.getRegisteredAutomation).toHaveBeenCalledWith({}, 'user-1', 'project-1', 'registration-key-1');
        const payload = { payloadVersion, paused: true, payloadCiphertext: Buffer.from(payloadCiphertext).toString('base64'),
            viewerKeyId: 'viewer-key', viewerKeyVersion: 1, viewerKeyEnvelope: Buffer.from(keyEnvelope).toString('base64'),
            machineKeyVersion: 1, machineKeyEnvelope: Buffer.from(keyEnvelope).toString('base64') };
        mocks.createRegisteredAutomation.mockResolvedValue({ ok: true, value: { ...record(), payloadVersion, paused: true } });
        const created = await app.inject({ method: 'PUT', url, payload });
        expect(created.statusCode).toBe(200); expect(created.json().automation.paused).toBe(true);
        expect(mocks.createRegisteredAutomation).toHaveBeenCalledWith({}, 'user-1', 'project-1', 'registration-key-1', expect.objectContaining({ payloadVersion, paused: true }));
        for (const patch of [{ paused: false }, { payloadVersion: 1 }, { userId: 'other' }]) {
            expect((await app.inject({ method: 'PUT', url, payload: { ...payload, ...patch } })).statusCode).toBe(400);
        }
        expect(mocks.createRegisteredAutomation).toHaveBeenCalledTimes(1);
        await app.close();
    });

    it('rejects ambient Happy credentials and binds server proof to the exact Chat and action', async () => {
        const secret = 'server-only-test-secret'.repeat(3); vi.stubEnv('SCRIPT_AUTOMATION_ADMISSION_SECRET', secret);
        try {
            const app = await makeApp(); const url = '/v1/projects/chat:c/automation-lifecycle';
            expect((await app.inject({ method: 'POST', url, headers: { authorization: 'Bearer test' }, payload: { state: 'deleted' } })).statusCode).toBe(403);
            expect(mocks.transitionChatAutomations).not.toHaveBeenCalled();
            const proof = signChatAutomationLifecycle({ projectId: 'chat:c', actorUserId: 'studio-owner', bearer: 'test', state: 'deleted', secret, now: Date.now() });
            const headers = { authorization: 'Bearer test', 'x-chat-automation-proof': proof };
            expect((await app.inject({ method: 'POST', url, headers, payload: { state: 'archived' } })).statusCode).toBe(403);
            expect((await app.inject({ method: 'POST', url: '/v1/projects/chat:other/automation-lifecycle', headers, payload: { state: 'deleted' } })).statusCode).toBe(403);
            expect((await app.inject({ method: 'POST', url, headers, payload: { state: 'deleted' } })).statusCode).toBe(200);
            expect(mocks.transitionChatAutomations).toHaveBeenCalledTimes(1);
        } finally { vi.unstubAllEnvs(); }
    });
    const payloadCiphertext = new Uint8Array([1, ...new Uint8Array(40).fill(2)]);
    const keyEnvelope = new Uint8Array([1, ...new Uint8Array(104).fill(3)]);

    beforeEach(() => {
        vi.clearAllMocks();
        process.env.SAYCODE_AUTOMATION_ENABLED = 'true';
    });
    afterEach(() => delete process.env.SAYCODE_AUTOMATION_ENABLED);

    it('keeps the API unavailable when the global rollout flag is disabled', async () => {
        process.env.SAYCODE_AUTOMATION_ENABLED = 'false';
        const app = await makeApp();
        const response = await app.inject({
            method: 'GET',
            url: '/v1/projects/project-1/automations',
            headers: { authorization: 'Bearer test' },
        });

        expect(response.statusCode).toBe(404);
        expect(response.json()).toEqual({ error: 'feature-disabled' });
        expect(mocks.listAutomations).not.toHaveBeenCalled();
    });

    it('serializes a degraded connector code and a refused delivery code in automation run history', async () => {
        mocks.listAutomationRuns.mockResolvedValue({
            ok: true,
            value: [{
                id: 'run-1', automationId: 'automation-1', generation: 1,
                scheduledFor: new Date(1), machineId: 'machine-1', status: 'COMPLETED',
                sessionId: 'session-1', outcome: 'WOKE', detailCiphertext: null,
                failureCode: null, degradedCode: 'GRANT_MISSING', deliveryCode: 'NOT_OWNER', queueDepth: 2,
                queuePosition: 1, queueTotal: 3, queueEstimatedAt: new Date(5), claimedAt: new Date(2),
                startedAt: new Date(3), completedAt: new Date(4), lateReport: false,
            }],
        });
        const app = await makeApp();
        const response = await app.inject({
            method: 'GET',
            url: '/v1/projects/project-1/automation-runs',
            headers: { authorization: 'Bearer test' },
        });

        expect(response.statusCode).toBe(200);
        expect(response.json().runs[0]).toMatchObject({
            degradedCode: 'GRANT_MISSING', deliveryCode: 'NOT_OWNER', queueDepth: 2, queuePosition: 1, queueTotal: 3,
            queueEstimatedAt: 5,
        });
    });

    it.each(['WORKSPACE_BUSY', null])('projects waiting state on the original run history without private claim fields (%s)', async holdCode => {
        mocks.listAutomationRuns.mockResolvedValue({ ok: true, value: [{
            id: 'run-1', automationId: 'automation-1', generation: 1, scheduledFor: new Date(1), machineId: 'machine-1',
            status: 'RUNNING', sessionId: 'automation-run:run-1', outcome: null, detailCiphertext: null, holdCode,
            failureCode: null, degradedCode: null, queueDepth: null, queuePosition: null, queueTotal: null, queueEstimatedAt: null,
            claimedAt: new Date(2), startedAt: new Date(3), completedAt: null, lateReport: false,
            claimTokenHash: new Uint8Array([1]), executionSeedMetadata: 'private-encrypted-seed',
        }] });
        const app = await makeApp();
        const response = await app.inject({ method: 'GET', url: '/v1/projects/project-1/automation-runs', headers: { authorization: 'Bearer test' } });
        expect(response.statusCode).toBe(200);
        const run = response.json().runs[0];
        expect(run).toMatchObject({ id: 'run-1', status: 'RUNNING', holdCode });
        expect(run).not.toHaveProperty('claimTokenHash'); expect(run).not.toHaveProperty('executionSeedMetadata');
    });

    it('serializes the missed slot count of a missed-run row and null on ordinary runs', async () => {
        const base = {
            automationId: 'automation-1', generation: 1, machineId: 'machine-1', sessionId: null, outcome: null,
            detailCiphertext: null, degradedCode: null, queueDepth: null, queuePosition: null, queueTotal: null,
            queueEstimatedAt: null, claimedAt: new Date(2), startedAt: null, completedAt: new Date(4), lateReport: false,
        };
        mocks.listAutomationRuns.mockResolvedValue({
            ok: true,
            value: [
                { ...base, id: 'run-missed', scheduledFor: new Date(1), status: 'EXPIRED', failureCode: 'MISSED_OFFLINE', missedCount: 8 },
                { ...base, id: 'run-expired', scheduledFor: new Date(3), status: 'EXPIRED', failureCode: null, missedCount: null },
            ],
        });
        const app = await makeApp();
        const response = await app.inject({
            method: 'GET',
            url: '/v1/projects/project-1/automation-runs',
            headers: { authorization: 'Bearer test' },
        });

        expect(response.statusCode).toBe(200);
        expect(response.json().runs).toEqual([
            expect.objectContaining({ id: 'run-missed', status: 'EXPIRED', failureCode: 'MISSED_OFFLINE', missedCount: 8, scheduledFor: 1 }),
            expect.objectContaining({ id: 'run-expired', status: 'EXPIRED', failureCode: null, missedCount: null }),
        ]);
    });

    it('decodes encrypted create fields and derives actor/project outside the body', async () => {
        mocks.createAutomation.mockResolvedValue({ ok: true, value: record() });
        const app = await makeApp();

        const response = await app.inject({
            method: 'POST',
            url: '/v1/projects/project-1/automations',
            headers: { authorization: 'Bearer test' },
            payload: {
                payloadVersion: 1,
                payloadCiphertext: Buffer.from(payloadCiphertext).toString('base64'),
                viewerKeyId: 'viewer-key',
                viewerKeyVersion: 1,
                viewerKeyEnvelope: Buffer.from(keyEnvelope).toString('base64'),
                machineKeyVersion: 1,
                machineKeyEnvelope: Buffer.from(keyEnvelope).toString('base64'),
                paused: false,
            },
        });

        expect(response.statusCode).toBe(200);
        expect(mocks.createAutomation).toHaveBeenCalledWith({}, 'user-1', 'project-1', expect.objectContaining({
            payloadCiphertext,
            viewerKeyEnvelope: keyEnvelope,
            machineKeyEnvelope: keyEnvelope,
        }));
        expect(response.json().automation.payloadCiphertext).toBe('AQID');
        expect(mocks.emitAutomationUpdate).toHaveBeenCalledWith('user-1', {
            projectId: 'project-1', automationId: 'automation-1', revision: 1,
            generation: 1, reason: 'upsert',
        });
    });

    it('exposes the guarded viewer-key replacement contract', async () => {
        mocks.replaceAutomationViewerKeyIfUnused.mockResolvedValue({ ok: true, value: { keyVersion: 3 } });
        const app = await makeApp();
        const publicKey = Buffer.from(new Uint8Array(32).fill(7)).toString('base64');

        const response = await app.inject({
            method: 'PUT',
            url: '/v1/projects/project-1/automation-viewer-key/replace-if-unused',
            headers: { authorization: 'Bearer test' },
            payload: { expectedKeyVersion: 2, publicKey },
        });

        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({ keyVersion: 3 });
        expect(mocks.emitProjectAutomationUpdate).toHaveBeenCalledWith(
            'project-1', { projectId: 'project-1', reason: 'viewer-key' }, 'user-1',
        );
        expect(mocks.replaceAutomationViewerKeyIfUnused).toHaveBeenCalledWith({}, 'user-1', 'project-1', {
            expectedKeyVersion: 2,
            publicKey: new Uint8Array(32).fill(7),
        });
    });

    it('queues an immediate run through the revision-safe automation endpoint', async () => {
        mocks.requestAutomationRun.mockResolvedValue({
            ok: true,
            value: { ...record(), revision: 2, runRequestedAt: new Date(40) },
        });
        const app = await makeApp();

        const response = await app.inject({
            method: 'POST',
            url: '/v1/projects/project-1/automations/automation-1/run',
            headers: { authorization: 'Bearer test' },
            payload: { expectedRevision: 1 },
        });

        expect(response.statusCode).toBe(200);
        expect(mocks.requestAutomationRun).toHaveBeenCalledWith(
            {}, 'user-1', 'project-1', 'automation-1', 1,
        );
        expect(response.json().automation).toMatchObject({ revision: 2, runRequestedAt: 40 });
        expect(mocks.emitAutomationUpdate).toHaveBeenCalledWith('user-1', {
            projectId: 'project-1', automationId: 'automation-1', revision: 2,
            generation: 1, reason: 'run',
        });
    });

    it('returns a distinct conflict when DB automations still use the viewer key', async () => {
        mocks.replaceAutomationViewerKeyIfUnused.mockResolvedValue({ ok: false, error: 'viewer-key-in-use' });
        const app = await makeApp();

        const response = await app.inject({
            method: 'PUT',
            url: '/v1/projects/project-1/automation-viewer-key/replace-if-unused',
            headers: { authorization: 'Bearer test' },
            payload: {
                expectedKeyVersion: 2,
                publicKey: Buffer.from(new Uint8Array(32).fill(7)).toString('base64'),
            },
        });

        expect(response.statusCode).toBe(409);
        expect(response.json()).toEqual({ error: 'viewer-key-in-use' });
    });

    it('returns a running automation owner context only from the authenticated machine claim', async () => {
        mocks.resolveAutomationRunMcpContext.mockResolvedValue({
            ok: true,
            value: {
                automationId: 'automation-1',
                ownerAccountId: 'automation-owner',
                projectId: 'project-1',
                machineId: 'machine-1',
                runLeaseExpiresAt: 1_000_060_000,
            },
        });
        const app = await makeApp();

        const response = await app.inject({
            method: 'POST',
            url: '/v1/automation-runs/run-1/mcp-context',
            headers: { authorization: 'Bearer test' },
            payload: { machineId: 'machine-1', claimToken: 'claim-token' },
        });

        expect(response.statusCode).toBe(200);
        expect(mocks.resolveAutomationRunMcpContext).toHaveBeenCalledWith({}, 'user-1', 'machine-1', {
            runId: 'run-1', claimToken: 'claim-token',
        });
        expect(response.json()).toEqual({
            automationId: 'automation-1',
            ownerAccountId: 'automation-owner',
            projectId: 'project-1',
            machineId: 'machine-1',
            runLeaseExpiresAt: 1_000_060_000,
        });
    });

    it('rejects an automation MCP context request without machine claim proof', async () => {
        const app = await makeApp();
        const response = await app.inject({
            method: 'POST',
            url: '/v1/automation-runs/run-1/mcp-context',
            headers: { authorization: 'Bearer test' },
            payload: { machineId: 'machine-1' },
        });

        expect(response.statusCode).toBe(400);
        expect(mocks.resolveAutomationRunMcpContext).not.toHaveBeenCalled();
    });

    it('forwards an explicit execution admission request without inferring it from a legacy caller', async () => {
        const value = { automationId: 'automation-1', ownerAccountId: 'owner', projectId: 'project-1', machineId: 'machine-1',
            runLeaseExpiresAt: 1_000_060_000, executionAdmission: { payloadVersion: 6, generation: 3, revision: 2, machineAccountId: 'user-1' } };
        mocks.resolveAutomationRunMcpContext.mockResolvedValue({ ok: true, value });
        const app = await makeApp();
        const response = await app.inject({ method: 'POST', url: '/v1/automation-runs/run-1/mcp-context',
            headers: { authorization: 'Bearer test' }, payload: { machineId: 'machine-1', claimToken: 'token', executionAdmission: true } });
        expect(response.statusCode, response.body).toBe(200);
        expect(response.json()).toEqual(value);
        expect(mocks.resolveAutomationRunMcpContext).toHaveBeenCalledWith({}, 'user-1', 'machine-1', {
            runId: 'run-1', claimToken: 'token', executionAdmission: true,
        });
    });

    it('forwards explicit question protocol support and never infers it for older Studio callers', async () => {
        mocks.resolveAutomationRunMcpContext.mockResolvedValue({ ok: false, error: 'claim-cancelled' });
        const app = await makeApp();
        await app.inject({ method: 'POST', url: '/v1/automation-runs/run-1/mcp-context', headers: { authorization: 'Bearer test' },
            payload: { machineId: 'machine-1', claimToken: 'token', questionProtocol: 1 } });
        expect(mocks.resolveAutomationRunMcpContext).toHaveBeenCalledWith({}, 'user-1', 'machine-1', {
            runId: 'run-1', claimToken: 'token', questionProtocol: 1,
        });
    });

    it.each([false, 'true', 1])('rejects a malformed execution admission flag %s', async executionAdmission => {
        const app = await makeApp();
        const response = await app.inject({ method: 'POST', url: '/v1/automation-runs/run-1/mcp-context',
            headers: { authorization: 'Bearer test' }, payload: { machineId: 'machine-1', claimToken: 'token', executionAdmission } });
        expect(response.statusCode).toBe(400);
        expect(mocks.resolveAutomationRunMcpContext).not.toHaveBeenCalled();
    });

    it('forwards a spawned session id for machine ownership verification', async () => {
        mocks.resolveAutomationRunMcpContext.mockResolvedValue({
            ok: true,
            value: {
                automationId: 'automation-1', ownerAccountId: 'automation-owner',
                projectId: 'project-1', machineId: 'machine-1', runLeaseExpiresAt: null,
            },
        });
        const app = await makeApp();

        const response = await app.inject({
            method: 'POST',
            url: '/v1/automation-runs/run-1/mcp-context',
            headers: { authorization: 'Bearer test' },
            payload: { machineId: 'machine-1', claimToken: 'claim-token', sessionId: 'session-1' },
        });

        expect(response.statusCode).toBe(200);
        expect(mocks.resolveAutomationRunMcpContext).toHaveBeenCalledWith({}, 'user-1', 'machine-1', {
            runId: 'run-1', claimToken: 'claim-token', sessionId: 'session-1',
        });
    });

    it('stages and activates an explicitly confirmed legacy adoption', async () => {
        const staged = {
            ...record(), paused: true, legacyMachineId: 'machine-1', legacyAutomationId: 'legacy-1',
            legacyMigrationPending: true, legacyDesiredPaused: false,
        };
        mocks.adoptAutomation.mockResolvedValue({ ok: true, value: staged });
        mocks.activateAutomationAdoption.mockResolvedValue({ ok: true, value: { ...staged, revision: 2, legacyMigrationPending: false } });
        const app = await makeApp();
        const encrypted = {
            payloadVersion: 1,
            payloadCiphertext: Buffer.from(payloadCiphertext).toString('base64'),
            viewerKeyId: 'viewer-key', viewerKeyVersion: 1,
            viewerKeyEnvelope: Buffer.from(keyEnvelope).toString('base64'),
            machineKeyVersion: 1, machineKeyEnvelope: Buffer.from(keyEnvelope).toString('base64'),
        };

        const adopted = await app.inject({
            method: 'POST', url: '/v1/projects/project-1/automation-adoptions',
            headers: { authorization: 'Bearer test' },
            payload: {
                ...encrypted, legacyMachineId: 'machine-1', legacyAutomationId: 'legacy-1',
                ownershipConfirmed: true, desiredPaused: false,
            },
        });
        expect(adopted.statusCode).toBe(200);
        expect(adopted.json()).toMatchObject({ migrationPending: true, desiredPaused: false });
        expect(mocks.adoptAutomation).toHaveBeenCalledWith({}, 'user-1', 'project-1', expect.objectContaining({
            legacyMachineId: 'machine-1', legacyAutomationId: 'legacy-1', payloadCiphertext,
        }));

        const activated = await app.inject({
            method: 'POST', url: '/v1/projects/project-1/automation-adoptions/automation-1/activate',
            headers: { authorization: 'Bearer test' }, payload: { expectedRevision: 1 },
        });
        expect(activated.statusCode).toBe(200);
        expect(mocks.activateAutomationAdoption).toHaveBeenCalledWith({}, 'user-1', 'project-1', 'automation-1', 1);
    });

    it('returns 409 with the latest public row for a CAS conflict', async () => {
        mocks.updateAutomation.mockResolvedValue({ ok: false, error: 'revision-conflict', latest: record() });
        const app = await makeApp();

        const response = await app.inject({
            method: 'PATCH',
            url: '/v1/projects/project-1/automations/automation-1',
            headers: { authorization: 'Bearer test' },
            payload: { expectedRevision: 1, paused: true },
        });

        expect(response.statusCode).toBe(409);
        expect(response.json()).toMatchObject({
            error: 'revision-conflict',
            latest: { id: 'automation-1', revision: 1 },
        });
    });

    it('rejects a no-op patch before calling the service', async () => {
        const app = await makeApp();
        const response = await app.inject({
            method: 'PATCH',
            url: '/v1/projects/project-1/automations/automation-1',
            headers: { authorization: 'Bearer test' },
            payload: { expectedRevision: 1 },
        });

        expect(response.statusCode).toBe(400);
        expect(mocks.updateAutomation).not.toHaveBeenCalled();
    });
});

it('checks move authentication without accessing project data and rejects mismatched configuration', async () => {
    vi.stubEnv('INTERNAL_FEED_TOKEN', 'configured');
    const app = await makeApp();
    try {
        const probe = (token: string) => app.inject({ method: 'GET', url: '/internal/automation-move/check', headers: { 'x-internal-token': token } });
        expect((await probe('wrong')).statusCode).toBe(403);
        expect((await probe('configured')).statusCode).toBe(204);
        vi.stubEnv('INTERNAL_FEED_TOKEN', '');
        expect((await probe('configured')).statusCode).toBe(403);
        const result = await app.inject({ method: 'POST', url: '/v1/projects/p/automation-move',
            headers: { 'x-internal-token': 'wrong' }, payload: { action: 'inspect' } });
        expect(result.json()).toEqual({ error: 'automation-move-auth-unavailable' });
    } finally { vi.unstubAllEnvs(); await app.close(); }
});

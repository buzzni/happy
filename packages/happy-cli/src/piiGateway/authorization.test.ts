import { logger } from '../lib';
import { PermissionHandler } from '../claude/utils/permissionHandler';
import type { Session } from '../claude/session';
import { describe, expect, it, vi } from 'vitest';
import { createPiiToolAuthorizer } from './authorization';
import type { PiiToolDecision } from './toolBroker';
const call = { id: 'fixture-id', name: 'Bash', arguments: { command: 'original' } };
const mode = { permissionMode: 'default' as const };
const signal = new AbortController().signal;
const allowed = (decision: PiiToolDecision) => typeof decision === 'object' && decision.allowed;
describe('protected tool permission adapter', () => {
    it('routes original identity to existing policy and permission handlers and rechecks edited input', async () => {
        const decide = vi.fn(async (_call: unknown) => ({ kind: 'pass' as const }));
        const handleToolCall = vi.fn(async () => ({ behavior: 'allow' as const, updatedInput: { command: 'edited' } }));
        const authorize = createPiiToolAuthorizer({ policy: { decide }, permissions: { handleToolCall }, mode: () => mode, generation: () => 1 });
        const result = await authorize(call, signal);
        expect(allowed(result)).toBe(true);
        expect(result).toMatchObject({ arguments: { command: 'edited' } });
        expect(decide).toHaveBeenCalledTimes(2);
        expect(decide.mock.calls[1][0]).toMatchObject({ toolName: 'Bash', toolInput: { command: 'edited' }, origin: 'bridge' });
        expect(handleToolCall).toHaveBeenCalledWith('Bash', { command: 'original' }, mode, { signal, toolUseID: 'fixture-id' });
    });
    it('rejects denial and policy-generation changes during approval', async () => {
        let generation = 1;
        const handleToolCall = vi.fn(async () => { generation++; return { behavior: 'allow' as const, updatedInput: call.arguments }; });
        const authorize = createPiiToolAuthorizer({ policy: { decide: async () => ({ kind: 'pass' }) }, permissions: { handleToolCall }, mode: () => mode, generation: () => generation });
        expect(await authorize(call, signal)).toBe(false);
        const denied = createPiiToolAuthorizer({ policy: { decide: async () => ({ kind: 'deny', reason: 'denied', reasonCode: 'fixture' }) }, permissions: { handleToolCall }, mode: () => mode, generation: () => generation });
        expect(await denied(call, signal)).toBe(false);
        expect(handleToolCall).toHaveBeenCalledTimes(1);
    });
    it('uses the real permission-card RPC for PowerShell in plan mode and accepts edited input', async () => {
        const handlers = new Map<string, (message: unknown) => Promise<unknown>>();
        let state: any = {};
        const session = { client: { sessionId: 'fixture', getMetadata: () => ({}),
            rpcHandlerManager: { registerHandler: (name: string, handler: (message: unknown) => Promise<unknown>) => handlers.set(name, handler) },
            updateAgentState: (update: (state: unknown) => unknown) => { state = update(state); },
        }, api: { push: () => ({ sendSessionNotification() {} }) } } as unknown as Session;
        const debug = vi.spyOn(logger, 'debug'); const large = vi.spyOn(logger, 'debugLargeJson');
        const permissions = new PermissionHandler(session); permissions.handleModeChange('plan');
        const controller = new AbortController();
        const authorize = createPiiToolAuthorizer({ policy: { decide: async () => ({ kind: 'pass' }) }, permissions,
            mode: () => ({ permissionMode: 'plan' }), generation: () => 1 });
        const pending = authorize({ ...call, name: 'PowerShell' }, controller.signal);
        try {
            await vi.waitFor(() => expect(state.requests?.['fixture-id']?.tool).toBe('PowerShell'));
            expect(await handlers.get('permission')!({ id: 'fixture-id', approved: true, updatedInput: { command: 'edited' } })).toEqual({ applied: true });
            expect(await pending).toMatchObject({ allowed: true, arguments: { command: 'edited' } });
            expect(JSON.stringify([debug.mock.calls, large.mock.calls])).not.toContain('edited');
        } finally { controller.abort(); permissions.reset(); debug.mockRestore(); large.mockRestore(); }
    });
    it('does not duplicate a policy approval and revokes its decision when the generation changes', async () => {
        let generation = 1;
        const handleToolCall = vi.fn();
        const authorize = createPiiToolAuthorizer({ policy: { decide: async () => ({ kind: 'allow' }) }, permissions: { handleToolCall }, mode: () => mode, generation: () => generation });
        const decision = await authorize(call, signal);
        expect(allowed(decision)).toBe(true);
        expect(handleToolCall).not.toHaveBeenCalled();
        if (typeof decision !== 'object') throw new Error('missing decision');
        expect(decision.recheck()).toBe(true);
        generation++;
        expect(decision.recheck()).toBe(false);
    });
});

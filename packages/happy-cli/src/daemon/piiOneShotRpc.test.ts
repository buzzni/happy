import { describe, expect, it, vi } from 'vitest';
import { createPiiOneShotRpc, registerPiiOneShotRpc } from './piiOneShotRpc';
const request = { projectId: 'protected', cwd: '/fixture', runId: 'run1', prompt: 'fixture-pii@example.com', model: 'haiku', timeoutSeconds: 80 };

describe('protected one-shot encrypted RPC boundary', () => {
    it('stops admission, aborts work and waits for actual completion before closing', async () => {
        let release!: () => void, signal!: AbortSignal;
        const rpc = createPiiOneShotRpc({ admit: async (_scope, work) => work(), execute: async input => {
            signal = input.signal; await new Promise<void>(resolve => { release = resolve; }); return { ok: false, code: 'cancelled' };
        } });
        const pending = rpc.generate(request);
        await vi.waitFor(() => expect(release).toBeTypeOf('function'));
        expect(rpc.activeCount()).toBe(1);
        let closed = false; const closing = rpc.close().then(value => { closed = true; return value; });
        expect(signal.aborted).toBe(true);
        expect(await rpc.generate({ ...request, runId: 'late' })).toEqual({ ok: false, code: 'unavailable' });
        expect(await rpc.capabilities({ projectId: 'protected', cwd: '/fixture' })).toEqual({ piiOneShotV1: false });
        expect(closed).toBe(false);
        release(); expect(await closing).toBe(true); await pending;
        expect(rpc.activeCount()).toBe(0);
    });
    it('pauses and reopens only after actual work settles', async () => {
        let release!: () => void;
        const rpc = createPiiOneShotRpc({ admit: async (_scope, work) => work(), execute: async () => {
            await new Promise<void>(resolve => { release = resolve; }); return { ok: false, code: 'cancelled' };
        } });
        const pending = rpc.generate(request);
        await vi.waitFor(() => expect(release).toBeTypeOf('function'));
        rpc.pause(); expect(rpc.reopen()).toBe(false);
        release(); await pending;
        await vi.waitFor(() => expect(rpc.activeCount()).toBe(0));
        expect(rpc.reopen()).toBe(true);
        expect(await rpc.capabilities({ projectId: 'protected', cwd: '/fixture' })).toEqual({ piiOneShotV1: true });
        expect(await rpc.close()).toBe(true); expect(rpc.reopen()).toBe(false);
    });
    it('reports failed cleanup after its shutdown deadline without releasing the occupied slot', async () => {
        let release!: () => void;
        const rpc = createPiiOneShotRpc({ admit: async (_scope, work) => work(), execute: async () => {
            await new Promise<void>(resolve => { release = resolve; }); return { ok: false, code: 'cleanup-unconfirmed' };
        } });
        const pending = rpc.generate(request);
        await vi.waitFor(() => expect(release).toBeTypeOf('function'));
        vi.useFakeTimers();
        try {
            const closing = rpc.close();
            await vi.advanceTimersByTimeAsync(6000);
            expect(await closing).toBe(false); expect(rpc.activeCount()).toBe(1);
            expect(rpc.reopen()).toBe(false);
            release(); await pending;
        } finally { vi.useRealTimers(); }
    });
    it('advertises false and registers no generation entry without a verified implementation', async () => {
        const methods = new Map<string, (raw: unknown) => Promise<unknown>>();
        registerPiiOneShotRpc((name, handler) => methods.set(name, handler));
        expect(await methods.get('pii:one-shot-capabilities')!({ projectId: 'p', cwd: '/p' })).toEqual({ piiOneShotV1: false });
        expect([...methods.keys()]).toEqual(['pii:one-shot-capabilities']);
    });
    it('rejects invalid/extra input before authorization and never returns raw exception text', async () => {
        const admit = vi.fn(async () => { throw new Error('secret authority data'); });
        const execute = vi.fn();
        const rpc = createPiiOneShotRpc({ admit, execute });
        expect(await rpc.generate({ ...request, environment: { ANTHROPIC_BASE_URL: 'https://wrong.invalid' } })).toEqual({ ok: false, code: 'invalid-request' });
        expect(admit).not.toHaveBeenCalled();
        expect(await rpc.generate(request)).toEqual({ ok: false, code: 'unavailable' });
        expect(execute).not.toHaveBeenCalled();
        expect(await rpc.capabilities({ projectId: 'protected', cwd: '/fixture' })).toEqual({ piiOneShotV1: false });
    });
    it('runs only inside the host admission and validates the result before crossing RPC', async () => {
        const order: string[] = [];
        const rpc = createPiiOneShotRpc({
            admit: async (_scope, work) => { order.push('admitted'); return work(); },
            execute: async input => { order.push('executed'); expect(input).toMatchObject(request); return { ok: true as const, text: 'restored result', snapshot: 'must-not-leave' }; },
        });
        expect(await rpc.generate(request)).toEqual({ ok: true, text: 'restored result' });
        expect(order).toEqual(['admitted', 'executed']);
    });
    it('bounds concurrency, refuses duplicate IDs and scopes cancellation to project plus run', async () => {
        let release!: () => void;
        let signal!: AbortSignal;
        const rpc = createPiiOneShotRpc({ maxConcurrent: 1,
            admit: async (_scope, work) => work(),
            execute: async input => { signal = input.signal; await new Promise<void>(resolve => { release = resolve; }); return { ok: false, code: 'cancelled' }; },
        });
        const pending = rpc.generate(request);
        await vi.waitFor(() => expect(release).toBeTypeOf('function'));
        expect(await rpc.generate(request)).toEqual({ ok: false, code: 'busy' });
        expect(await rpc.generate({ ...request, runId: 'run2' })).toEqual({ ok: false, code: 'busy' });
        expect(await rpc.cancel({ projectId: 'other', runId: 'run1' })).toEqual({ accepted: false });
        expect(signal.aborted).toBe(false);
        expect(await rpc.cancel({ projectId: 'protected', runId: 'run1' })).toEqual({ accepted: true });
        expect(signal.aborted).toBe(true);
        release(); await pending;
        await vi.waitFor(async () => expect(await rpc.cancel({ projectId: 'protected', runId: 'run1' })).toEqual({ accepted: false }));
    });
    it('closes further admission after unknown cleanup', async () => {
        const execute = vi.fn(async () => ({ ok: false as const, code: 'cleanup-unconfirmed' as const }));
        const rpc = createPiiOneShotRpc({ admit: async (_scope, work) => work(), execute });
        expect(await rpc.generate(request)).toEqual({ ok: false, code: 'cleanup-unconfirmed' });
        expect(await rpc.capabilities({ projectId: 'protected', cwd: '/fixture' })).toEqual({ piiOneShotV1: false });
        expect(await rpc.generate({ ...request, runId: 'next' })).toEqual({ ok: false, code: 'unavailable' });
        expect(execute).toHaveBeenCalledTimes(1);
    });
    it('bounds authorization time and never executes a late admission after cancellation', async () => {
        let release!: () => void;
        const execute = vi.fn();
        const rpc = createPiiOneShotRpc<void>({ maxConcurrent: 1, admit: async (_scope, work) => { await new Promise<void>(resolve => { release = resolve; }); return work(); }, execute });
        const pending = rpc.generate(request);
        await vi.waitFor(() => expect(release).toBeTypeOf('function'));
        await rpc.cancel({ projectId: 'protected', runId: 'run1' });
        expect(await pending).toEqual({ ok: false, code: 'cancelled' });
        expect(await rpc.generate({ ...request, runId: 'stilloccupied' })).toEqual({ ok: false, code: 'busy' });
        release();
        await vi.waitFor(async () => expect(await rpc.cancel({ projectId: 'protected', runId: 'run1' })).toEqual({ accepted: false }));
        expect(execute).not.toHaveBeenCalled();
    });
    it('holds the slot until timed-out work settles and suppresses a late successful answer', async () => {
        let release!: () => void;
        const rpc = createPiiOneShotRpc({ maxConcurrent: 1, admit: async (_scope, work) => work(),
            execute: async () => { await new Promise<void>(resolve => { release = resolve; }); return { ok: true, text: 'too late' }; },
        });
        const pending = rpc.generate({ ...request, timeoutSeconds: 1 });
        await vi.waitFor(() => expect(release).toBeTypeOf('function'));
        expect(await pending).toEqual({ ok: false, code: 'timeout' });
        expect(await rpc.generate({ ...request, runId: 'run2' })).toEqual({ ok: false, code: 'busy' });
        release();
    });
    it('refuses further work when an executor throws without establishing cleanup', async () => {
        const rpc = createPiiOneShotRpc({ admit: async (_scope, work) => work(), execute: async () => { throw new Error('raw execution state'); } });
        expect(await rpc.generate(request)).toEqual({ ok: false, code: 'cleanup-unconfirmed' });
        expect(await rpc.capabilities({ projectId: 'protected', cwd: '/fixture' })).toEqual({ piiOneShotV1: false });
    });
});

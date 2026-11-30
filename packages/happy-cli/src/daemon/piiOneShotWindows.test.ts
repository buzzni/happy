import { describe, expect, it, vi } from 'vitest';
import { realpathSync } from 'node:fs';
import { createWindowsPiiOneShotExecutor, runPiiOneShotChild } from './piiOneShotWindows';
import { StandaloneLaunchFailure, type NativeReceipt } from './standaloneSessionOwner';
import type { PiiOneShotLaunchBinding } from './standaloneLaunchControl';
import type { PiiOneShotRequest } from './standaloneLaunchProtocol';

const receipt = (overrides: Partial<NativeReceipt> = {}): NativeReceipt => ({ launchId: 'l', instanceId: 'i', launched: true, resumed: true,
    rootExit: 0, jobEmpty: true, forced: false, nativeError: 0, ownerTerminated: false, ...overrides });
const input = (signal = new AbortController().signal) => ({ cwd: process.cwd(), prompt: 'synthetic owner@example.com', model: 'claude-sonnet-4-6',
    timeoutMs: 30_000, signal, environment: { CLAUDE_CODE_OAUTH_TOKEN: 'selected-fixture-only' }, beforeModelRequest: vi.fn(async () => {}) });

function owner(script: (binding: PiiOneShotLaunchBinding, native: { exit(value: NativeReceipt): void }) => void) {
    const resume = vi.fn(async () => {}), terminate = vi.fn(async () => {}), cancelBeforeResume = vi.fn();
    let finish!: (value: NativeReceipt) => void;
    const exit = new Promise<NativeReceipt>(resolve => { finish = resolve; });
    const prepare = vi.fn(async (launch: { args: string[]; cwd: string; env: NodeJS.ProcessEnv; piiOneShot?: PiiOneShotLaunchBinding }) => {
        resume.mockImplementation(async () => { script(launch.piiOneShot!, { exit: finish }); });
        terminate.mockImplementation(async () => { finish(receipt({ ownerTerminated: true, rootExit: 125 })); });
        cancelBeforeResume.mockImplementation(() => finish(receipt({ resumed: false, forced: true, rootExit: 125 })));
        return { pid: 7, launchId: 'l', childProcess: {} as never, resume, terminate, cancelBeforeResume, exit };
    });
    return { prepare, resume, terminate, cancelBeforeResume, accepting: () => true };
}

describe('Windows protected one-shot executor', () => {
    it('runs the provider in its own Job child and returns its result only after Job-empty evidence', async () => {
        let exited = false;
        const f = owner(async (binding, native) => {
            await binding.verify();
            binding.settle({ ok: true, text: 'restored owner@example.com' });
            setTimeout(() => { exited = true; native.exit(receipt()); }, 20);
        });
        const run = input(), result = await createWindowsPiiOneShotExecutor({ owner: f, noProcess: () => false })(run);
        expect(exited).toBe(true);
        expect(result).toEqual({ ok: true, text: 'restored owner@example.com' });
        expect(f.prepare).toHaveBeenCalledWith(expect.objectContaining({ args: ['pii-one-shot'], cwd: process.cwd(),
            env: { CLAUDE_CODE_OAUTH_TOKEN: 'selected-fixture-only' } }));
        expect(JSON.stringify(f.prepare.mock.calls[0][0].env)).not.toContain('owner@example.com');
        expect(f.prepare.mock.calls[0][0].piiOneShot!.request).toEqual({ version: 1, cwd: process.cwd(), prompt: 'synthetic owner@example.com',
            model: 'claude-sonnet-4-6', timeoutMs: 30_000 });
        expect(run.beforeModelRequest).toHaveBeenCalledOnce();
    });
    it('terminates the Job on cancellation and reports it only after the owner-terminated empty Job', async () => {
        const abort = new AbortController();
        const f = owner(() => { setTimeout(() => abort.abort(), 10); });
        expect(await createWindowsPiiOneShotExecutor({ owner: f, noProcess: () => false })(input(abort.signal))).toEqual({ ok: false, code: 'cancelled' });
        expect(f.terminate).toHaveBeenCalledOnce();
    });
    it('terminates a child that outlives its deadline and reports a timeout', async () => {
        const f = owner(() => {});
        const run = { ...input(), timeoutMs: 20 };
        expect(await createWindowsPiiOneShotExecutor({ owner: f, noProcess: () => false, graceMs: 10 })(run)).toEqual({ ok: false, code: 'timeout' });
        expect(f.terminate).toHaveBeenCalledOnce();
    });
    it.each(['resume', 'exit', 'abort-then-exit'] as const)('revokes provider authority and sends one stop after %s failure', async failure => {
        let binding!: PiiOneShotLaunchBinding;
        let rejectExit!: (reason: Error) => void;
        const exit = new Promise<NativeReceipt>((_, reject) => { rejectExit = reject; });
        const terminate = vi.fn(async () => {});
        const cancelBeforeResume = vi.fn();
        const abort = new AbortController();
        const run = input(abort.signal);
        let finishCheck!: () => void;
        const check = new Promise<void>(resolve => { finishCheck = resolve; });
        let verification!: Promise<void>;
        run.beforeModelRequest.mockReturnValueOnce(check);
        const execute = createWindowsPiiOneShotExecutor({
            noProcess: () => false,
            owner: {
                accepting: () => true,
                prepare: async launch => {
                    binding = launch.piiOneShot;
                    return {
                        exit, terminate, cancelBeforeResume,
                        resume: async () => {
                            verification = binding.verify();
                            void verification.catch(() => {});
                            if (failure === 'resume') throw new Error('resume failed');
                            if (failure === 'abort-then-exit') abort.abort();
                            rejectExit(new Error('exit failed'));
                        },
                    };
                },
            },
        });
        const result = await execute(run);
        finishCheck();
        expect(result).toEqual({ ok: false, code: 'cleanup-unconfirmed' });
        await expect(verification).rejects.toThrow('pii-one-shot-closed');
        await expect(binding.verify()).rejects.toThrow('pii-one-shot-closed');
        expect(run.beforeModelRequest).toHaveBeenCalledOnce();
        expect(terminate).toHaveBeenCalledOnce();
        expect(cancelBeforeResume).not.toHaveBeenCalled();
    });
    it.each([
        ['Job not proven empty', receipt({ jobEmpty: false })],
        ['inconsistent native receipt', receipt({ ownerTerminated: true, forced: true })],
    ])('reports unknown cleanup for %s even with a child result', async (_name, final) => {
        const f = owner((binding, native) => { binding.settle({ ok: true, text: 'must-not-return' }); native.exit(final); });
        expect(await createWindowsPiiOneShotExecutor({ owner: f, noProcess: () => false })(input())).toEqual({ ok: false, code: 'cleanup-unconfirmed' });
    });
    it('does not return a result from a child whose root failed or never reported one', async () => {
        const failed = owner((binding, native) => { binding.settle({ ok: true, text: 'must-not-return' }); native.exit(receipt({ rootExit: 1 })); });
        expect(await createWindowsPiiOneShotExecutor({ owner: failed, noProcess: () => false })(input())).toEqual({ ok: false, code: 'generation-failed' });
        const silent = owner((_binding, native) => native.exit(receipt()));
        expect(await createWindowsPiiOneShotExecutor({ owner: silent, noProcess: () => false })(input())).toEqual({ ok: false, code: 'generation-failed' });
    });
    it('treats the child\'s own unknown cleanup as proven by the empty Job', async () => {
        const f = owner((binding, native) => { binding.settle({ ok: false, code: 'cleanup-unconfirmed' }); native.exit(receipt()); });
        expect(await createWindowsPiiOneShotExecutor({ owner: f, noProcess: () => false })(input())).toEqual({ ok: false, code: 'generation-failed' });
    });
    it('refuses daemon checks after cancellation so a late provider request cannot pass', async () => {
        const abort = new AbortController(); let refused = false;
        const f = owner(async binding => { abort.abort(); refused = await binding.verify().then(() => false, () => true); });
        await createWindowsPiiOneShotExecutor({ owner: f, noProcess: () => false })(input(abort.signal));
        expect(refused).toBe(true);
    });
    it('separates a proven no-process or rolled-back launch from an unknown launch failure', async () => {
        const executor = (error: unknown) => createWindowsPiiOneShotExecutor({ noProcess: value => value === 'no-process',
            owner: { accepting: () => true, prepare: vi.fn(async () => { throw error; }) } })(input());
        expect(await executor('no-process')).toEqual({ ok: false, code: 'generation-failed' });
        expect(await executor(new StandaloneLaunchFailure(receipt({ resumed: false, forced: true, rootExit: 125 })))).toEqual({ ok: false, code: 'generation-failed' });
        expect(await executor(new Error('helper lost after spawn'))).toEqual({ ok: false, code: 'cleanup-unconfirmed' });
        const closed = createWindowsPiiOneShotExecutor({ noProcess: () => false, owner: { accepting: () => false, prepare: vi.fn() } });
        expect(await closed(input())).toEqual({ ok: false, code: 'generation-failed' });
    });
});

describe('Windows protected one-shot child', () => {
    const control = (request: PiiOneShotRequest) => ({ takePiiOneShot: vi.fn((): PiiOneShotRequest | undefined => request), verifyPiiOneShot: vi.fn(async () => {}),
        sendPiiOneShotResult: vi.fn(async () => {}), close: vi.fn() });
    it('runs the provider with the daemon check before each model request and returns one result', async () => {
        const cwd = realpathSync(process.cwd());
        const c = control({ version: 1 as const, cwd, prompt: 'synthetic', model: 'claude-sonnet-4-6', timeoutMs: 5000 });
        const run = vi.fn(async (value: { beforeModelRequest?: () => Promise<void> }) => { await value.beforeModelRequest!(); return { ok: true as const, text: 'done' }; });
        expect(await runPiiOneShotChild({ connect: async () => c, run, cwd: () => cwd, environment: { PATH: 'fixture' } })).toBe(0);
        expect(run).toHaveBeenCalledWith(expect.objectContaining({ cwd, prompt: 'synthetic', model: 'claude-sonnet-4-6', timeoutMs: 5000,
            environment: { PATH: 'fixture' } }));
        expect(c.verifyPiiOneShot).toHaveBeenCalledOnce();
        expect(c.sendPiiOneShotResult).toHaveBeenCalledWith({ ok: true, text: 'done' });
        expect(c.close).toHaveBeenCalled();
    });
    it('refuses a request for another folder than the Job root was started in', async () => {
        const c = control({ version: 1 as const, cwd: '/elsewhere', prompt: 'synthetic', model: 'm', timeoutMs: 5000 }), run = vi.fn();
        await runPiiOneShotChild({ connect: async () => c, run, cwd: () => realpathSync(process.cwd()), environment: {} });
        expect(run).not.toHaveBeenCalled();
        expect(c.sendPiiOneShotResult).toHaveBeenCalledWith({ ok: false, code: 'invalid-request' });
    });
    it('exits non-zero without running when the daemon channel is unavailable', async () => {
        const run = vi.fn();
        expect(await runPiiOneShotChild({ connect: async () => { throw new Error('unavailable'); }, run, cwd: () => process.cwd(), environment: {} })).not.toBe(0);
        expect(run).not.toHaveBeenCalled();
    });
});

describe('Windows protected one-shot composition', () => {
    it.skipIf(!process.env.HAPPY_PII_CLAUDE_BINARY)('carries a masked native generation through the real launch channel, owner and daemon checks', async () => {
        const { createServer } = await import('node:http');
        const { mkdtemp, mkdir, rm } = await import('node:fs/promises');
        const { tmpdir } = await import('node:os');
        const { join } = await import('node:path');
        const { StandaloneLaunchControl } = await import('./standaloneLaunchControl');
        const { StandaloneSessionOwner } = await import('./standaloneSessionOwner');
        const { SessionLaunchControl } = await import('../sessionDrain/sessionLaunchControl');
        const { runPiiHostOneShot } = await import('../piiGateway/oneShot');
        const { consumeStandaloneLaunchBootstrap } = await import('./standaloneLaunchProtocol');
        const root = realpathSync(await mkdtemp(join(tmpdir(), 'pii-windows-one-shot-')));
        await mkdir(join(root, 'home')); await mkdir(join(root, 'config'));
        const seen: string[] = [];
        const upstream = createServer(async (req, res) => {
            let raw = ''; for await (const chunk of req) raw += chunk; seen.push(raw);
            const body = JSON.parse(raw), alias = JSON.stringify(body.messages).match(/⟦EMAIL_\d+⟧/)?.[0];
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            for (const event of [
                { type: 'message_start', message: { id: 'msg_fixture', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } },
                { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
                { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: alias ?? 'fixture-no-alias' } },
                { type: 'content_block_stop', index: 0 },
                { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
                { type: 'message_stop' },
            ]) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
            res.end();
        });
        await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
        const control = await StandaloneLaunchControl.open('composition-instance');
        const journal = { reserve: vi.fn(async () => {}), snapshot: vi.fn(async () => ({ launchIds: [], unresolved: false })), complete: vi.fn(async () => {}),
            end: vi.fn(async () => {}), notLaunched: vi.fn(async () => {}), rollback: vi.fn(async () => {}), terminate: vi.fn(async () => {}),
            pendingRecords: vi.fn(async () => ({ records: [], unresolved: false })) };
        // Stands in for the native helper: the child runs in-process and its "Job" is empty once it returns.
        const owner = await StandaloneSessionOwner.open({ instanceId: 'composition-instance', journal, control, hasUnboundChildren: () => false,
            launch: async input => {
                let start!: () => void; const started = new Promise<void>(resolve => { start = resolve; });
                const env = { ...input.env }, bootstrap = consumeStandaloneLaunchBootstrap(env)!;
                expect(JSON.stringify(input.env)).not.toContain('composition@example.com');
                const exit = started.then(() => runPiiOneShotChild({ connect: () => SessionLaunchControl.connect(bootstrap, { oneShot: true }), cwd: () => input.cwd,
                    environment: { HOME: join(root, 'home'), CLAUDE_CONFIG_DIR: join(root, 'config'), PATH: process.env.PATH, ...env },
                    run: value => runPiiHostOneShot({ ...value, executablePath: process.env.HAPPY_PII_CLAUDE_BINARY,
                        upstream: `http://127.0.0.1:${(upstream.address() as { port: number }).port}` }) }))
                    .then(code => receipt({ launchId: input.launchId, instanceId: input.instanceId, rootExit: code }));
                return { pid: 4242, childProcess: {} as never, resume: () => start(), terminate: async () => {}, exit };
            } });
        const checks = vi.fn(async () => {});
        try {
            const executor = createWindowsPiiOneShotExecutor({ owner: { accepting: () => owner.acceptingLaunches, prepare: value => owner.prepare(value) }, noProcess: () => false });
            const result = await executor({ cwd: root, prompt: 'Repeat composition@example.com', model: 'claude-sonnet-4-6', timeoutMs: 20_000,
                signal: new AbortController().signal, environment: { ANTHROPIC_API_KEY: 'synthetic-fixture-only' }, beforeModelRequest: checks });
            expect(result).toEqual({ ok: true, text: 'composition@example.com' });
            expect(seen.length).toBeGreaterThan(0);
            expect(seen.join('\n')).not.toContain('composition@example.com');
            expect(checks).toHaveBeenCalledTimes(seen.length);
            expect(journal.end).toHaveBeenCalledOnce();
        } finally {
            await owner.close(); await control.close(); upstream.close(); await rm(root, { recursive: true, force: true });
        }
    }, 60_000);
});

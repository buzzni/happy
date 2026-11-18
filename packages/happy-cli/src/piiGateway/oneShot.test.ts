import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { query, type SpawnedProcess, type SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import { runPiiHostOneShot } from './oneShot';
import { startPiiHostExecution } from './hostExecution';

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

async function fixture() {
    const seen: string[] = [];
    const server = createServer(async (request, response) => {
        let text = ''; for await (const chunk of request) text += chunk;
        seen.push(text);
        const body = JSON.parse(text);
        const alias = JSON.stringify(body.messages?.at(-1)).match(/⟦EMAIL_\d+⟧/)?.[0] ?? '⟦EMAIL_1⟧';
        if (body.stream) {
            response.writeHead(200, { 'content-type': 'text/event-stream' });
            const events = [
                { type: 'message_start', message: { id: 'msg_fixture', type: 'message', role: 'assistant', model: body.model,
                    content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } },
                { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
                { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: alias } },
                { type: 'content_block_stop', index: 0 },
                { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
                { type: 'message_stop' },
            ];
            for (const event of events) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
            response.end(); return;
        }
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify({ content: [{ type: 'text', text: alias }] }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    cleanup.push(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
    const upstream = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const routes: string[] = [], states: Parameters<typeof startPiiHostExecution>[0][] = [];
    const start = vi.fn(async (options: Parameters<typeof startPiiHostExecution>[0]) => {
        states.push(options);
        const execution = await startPiiHostExecution(options);
        routes.push(execution.providerEnvironment.ANTHROPIC_BASE_URL!);
        cleanup.push(execution.close);
        return execution;
    });
    const close = vi.fn();
    const create = vi.fn((parameters: Parameters<typeof query>[0]) => {
        expect(parameters.options).toMatchObject({ tools: [], mcpServers: {}, settingSources: [], persistSession: false, strictMcpConfig: true });
        expect(parameters.options!.env!.HAPPY_RECONNECT_SESSION_ID).toBeUndefined();
        let effective: unknown;
        const output = (async function* () {
            for await (const prompt of parameters.prompt as AsyncIterable<{ message: unknown }>) {
                const response = await fetch(parameters.options!.env!.ANTHROPIC_BASE_URL + '/v1/messages', {
                    method: 'POST', body: JSON.stringify({ model: 'fixture', max_tokens: 64, messages: [prompt.message] }),
                });
                if (!response.ok) throw new Error('fixture-provider-failed');
                const body = await response.json() as { content: { text: string }[] };
                yield { type: 'result', subtype: 'success', result: body.content[0].text };
            }
        })();
        return Object.assign(output, {
            initializationResult: async () => ({ claude_code_version: '2.1.308', hooks_applied: true }),
            applyFlagSettings: async (value: unknown) => { effective = value; },
            getSettings: async () => ({ effective }), close,
        }) as unknown as ReturnType<typeof query>;
    });
    const input = { prompt: 'Repeat fixture-pii@example.com', cwd: '/tmp', model: 'haiku',
        environment: { ANTHROPIC_API_KEY: 'synthetic-only', HAPPY_RECONNECT_SESSION_ID: 'must-not-inherit' }, upstream, timeoutMs: 2000 };
    return { input, seen, routes, states, start, close, create: create as unknown as typeof query };
}

describe('protected host one-shot lifetime (R4)', () => {
    it.skipIf(!process.env.HAPPY_PII_CLAUDE_BINARY)('uses the official native CLI with synthetic auth and a loopback model, without native session persistence', async () => {
        const f = await fixture(), root = await mkdtemp(join(tmpdir(), 'pii-one-shot-native-'));
        cleanup.push(() => rm(root, { recursive: true, force: true }));
        const home = join(root, 'home'), config = join(root, 'config');
        await mkdir(home); await mkdir(config);
        let child: SpawnedProcess | undefined;
        const observedQuery: typeof query = parameters => query({ ...parameters, options: { ...parameters.options,
            spawnClaudeCodeProcess: options => { const spawned = parameters.options!.spawnClaudeCodeProcess!(options); child = spawned; return spawned; },
        } });
        const result = await runPiiHostOneShot({ ...f.input, cwd: root, model: 'claude-sonnet-4-6', timeoutMs: 30_000,
            executablePath: process.env.HAPPY_PII_CLAUDE_BINARY,
            environment: { ANTHROPIC_API_KEY: 'synthetic-only', HOME: home, CLAUDE_CONFIG_DIR: config, PATH: process.env.PATH },
        }, { start: f.start, query: observedQuery });
        expect(result).toEqual({ ok: true, text: 'fixture-pii@example.com' });
        expect(f.seen.length).toBeGreaterThan(0);
        expect(f.seen.join('')).not.toContain('fixture-pii@example.com');
        expect(f.seen.join('')).toMatch(/⟦EMAIL_\d+⟧/);
        expect((await readdir(root, { recursive: true })).filter(name => name.endsWith('.jsonl'))).toEqual([]);
        expect(child).toBeDefined();
        expect(child!.exitCode !== null || child!.signalCode != null).toBe(true);
        await expect(f.states[0].store.load(f.states[0].providerId)).rejects.toThrow('pii-one-shot-closed');
        await expect(fetch(f.routes[0] + '/v1/messages', { method: 'POST', body: '{}' })).rejects.toThrow();
    }, 40_000);
    it('masks before upstream, restores only the result, closes the token and discards the table', async () => {
        const f = await fixture();
        let masker: Awaited<ReturnType<Parameters<typeof startPiiHostExecution>[0]['store']['load']>> | undefined;
        const result = await runPiiHostOneShot(f.input, { query: f.create, start: async options => {
            const execution = await f.start(options);
            masker = await options.store.load(options.providerId);
            return execution;
        } });
        expect(result).toEqual({ ok: true, text: 'fixture-pii@example.com' });
        expect(f.seen).toHaveLength(1);
        expect(f.seen[0]).toContain('⟦EMAIL_1⟧');
        expect(f.seen[0]).not.toContain('fixture-pii@example.com');
        expect(f.close).toHaveBeenCalledTimes(1);
        expect(masker!.snapshot()).toMatchObject({ table: [], history: [] });
        await expect(f.states[0].store.load(f.states[0].providerId)).rejects.toThrow('pii-one-shot-closed');
        await expect(fetch(f.routes[0] + '/v1/messages', { method: 'POST', body: '{}' })).rejects.toThrow();
        expect(JSON.stringify(result)).not.toMatch(/token|snapshot|providerEnvironment|upstream/);
    });
    it('creates independent tokens and tables for concurrent calls', async () => {
        const f = await fixture();
        const results = await Promise.all([runPiiHostOneShot(f.input, { query: f.create, start: f.start }),
            runPiiHostOneShot({ ...f.input, prompt: 'second-pii@example.com' }, { query: f.create, start: f.start })]);
        expect(results).toEqual([{ ok: true, text: 'fixture-pii@example.com' }, { ok: true, text: 'second-pii@example.com' }]);
        expect(new Set(f.routes).size).toBe(2);
        expect(f.seen.every(text => text.includes('⟦EMAIL_1⟧'))).toBe(true);
    });
    it('closes and returns no partial output on provider failure', async () => {
        const f = await fixture();
        const create = vi.fn(() => Object.assign((async function* () { throw new Error('secret raw provider error'); yield; })(), { close: f.close })) as unknown as typeof query;
        expect(await runPiiHostOneShot(f.input, { query: create, start: f.start })).toEqual({ ok: false, code: 'generation-failed' });
        expect(f.close).toHaveBeenCalledTimes(1);
        expect(f.seen).toEqual([]);
        await expect(f.states[0].store.load(f.states[0].providerId)).rejects.toThrow('pii-one-shot-closed');
    });
    it.each(['cancel', 'timeout'])('aborts an unresponsive SDK on %s and closes its gateway', async reason => {
        const f = await fixture();
        const controller = new AbortController();
        const create = vi.fn(() => Object.assign((async function* () { await new Promise(() => {}); yield; })(), { close: f.close })) as unknown as typeof query;
        const pending = runPiiHostOneShot({ ...f.input, timeoutMs: 80, signal: controller.signal }, { query: create, start: f.start });
        await vi.waitFor(() => expect(create).toHaveBeenCalled());
        if (reason === 'cancel') controller.abort();
        expect(await pending).toEqual({ ok: false, code: reason === 'cancel' ? 'cancelled' : 'timeout' });
        expect(f.close).toHaveBeenCalledTimes(1);
        expect(f.seen).toEqual([]);
        await expect(f.states[0].store.load(f.states[0].providerId)).rejects.toThrow('pii-one-shot-closed');
    });
    it('fences model forwarding during cancelled startup and closes a late-created execution without querying', async () => {
        const f = await fixture(), controller = new AbortController();
        let release!: () => void;
        const pending = runPiiHostOneShot({ ...f.input, signal: controller.signal }, { query: f.create, start: async options => {
            const execution = await f.start(options);
            await new Promise<void>(resolve => { release = resolve; });
            return execution;
        } });
        await vi.waitFor(() => expect(release).toBeTypeOf('function'));
        controller.abort();
        const response = await fetch(f.routes[0] + '/v1/messages', { method: 'POST', body: JSON.stringify({
            model: 'fixture', max_tokens: 64, messages: [{ role: 'user', content: 'fixture-pii@example.com' }],
        }) });
        expect(response.status).toBe(400);
        release();
        expect(await pending).toEqual({ ok: false, code: 'cancelled' });
        expect(f.create).not.toHaveBeenCalled(); expect(f.seen).toEqual([]);
    });
    it('does not create a gateway when already cancelled or when options are invalid', async () => {
        const f = await fixture(), controller = new AbortController(); controller.abort();
        expect(await runPiiHostOneShot({ ...f.input, signal: controller.signal }, { query: f.create, start: f.start })).toEqual({ ok: false, code: 'cancelled' });
        expect(await runPiiHostOneShot({ ...f.input, timeoutMs: Infinity }, { query: f.create, start: f.start })).toEqual({ ok: false, code: 'invalid-request' });
        expect(f.start).not.toHaveBeenCalled();
    });
    it('spawns the provider only through the daemon-selected isolation, prepared for this route and closed after the provider', async () => {
        const f = await fixture(), order: string[] = [];
        const child = { exitCode: 0, signalCode: null, once: vi.fn(), kill: vi.fn() };
        const spawn = vi.fn((_options: SpawnOptions) => child as unknown as SpawnedProcess);
        const isolation = vi.fn(async (_route: { gatewayUrl: string; cwd: string }) => ({ spawn, close: async () => { order.push('isolation'); } }));
        const create = vi.fn((parameters: Parameters<typeof query>[0]) => {
            parameters.options!.spawnClaudeCodeProcess!({ command: '/fixture/claude', args: [], cwd: '/tmp', env: parameters.options!.env!, signal: new AbortController().signal });
            return Object.assign((async function* () { yield { type: 'result', subtype: 'success', result: 'isolated' }; })(), { close: f.close });
        }) as unknown as typeof query;
        const result = await runPiiHostOneShot({ ...f.input, isolation }, { query: create, start: async options => {
            const execution = await f.start(options);
            return { ...execution, close: async () => { order.push('execution'); return execution.close(); } };
        } });
        expect(result).toEqual({ ok: true, text: 'isolated' });
        expect(isolation).toHaveBeenCalledWith({ gatewayUrl: f.routes[0], cwd: '/tmp' });
        expect(spawn).toHaveBeenCalledWith(expect.objectContaining({ command: '/fixture/claude', env: expect.objectContaining({ ANTHROPIC_BASE_URL: f.routes[0] }) }));
        expect(order).toEqual(['execution', 'isolation']);
    });
    it('does not query when isolation cannot be prepared and fences an unconfirmed isolation close', async () => {
        const f = await fixture();
        const failed = vi.fn(async () => { throw new Error('launcher preflight failed'); });
        expect(await runPiiHostOneShot({ ...f.input, isolation: failed }, { query: f.create, start: f.start })).toEqual({ ok: false, code: 'generation-failed' });
        expect(f.create).not.toHaveBeenCalled(); expect(f.seen).toEqual([]);
        const stuck = vi.fn(async () => ({ spawn: vi.fn(), close: async () => { throw new Error('child still alive'); } }));
        expect(await runPiiHostOneShot({ ...f.input, isolation: stuck }, { query: f.create, start: f.start })).toEqual({ ok: false, code: 'cleanup-unconfirmed' });
    });
    it('closes a late isolation after cancellation during its preparation without querying', async () => {
        const f = await fixture(), controller = new AbortController(), close = vi.fn(async () => {});
        let release!: () => void;
        const isolation = vi.fn(async () => { await new Promise<void>(resolve => { release = resolve; }); return { spawn: vi.fn(), close }; });
        const pending = runPiiHostOneShot({ ...f.input, isolation, signal: controller.signal }, { query: f.create, start: f.start });
        await vi.waitFor(() => expect(release).toBeTypeOf('function'));
        controller.abort(); release();
        expect(await pending).toEqual({ ok: false, code: 'cancelled' });
        expect(close).toHaveBeenCalledOnce(); expect(f.create).not.toHaveBeenCalled();
    });
    it('never returns generated text if child cleanup is unconfirmed', async () => {
        const f = await fixture();
        const result = await runPiiHostOneShot(f.input, { query: f.create, start: async options => {
            const execution = await f.start(options);
            return { ...execution, close: async () => { await execution.close(); return false; } };
        } });
        expect(result).toEqual({ ok: false, code: 'cleanup-unconfirmed' });
    });
});

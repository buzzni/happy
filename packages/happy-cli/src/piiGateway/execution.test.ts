import { query } from '@anthropic-ai/claude-agent-sdk';
import { query as happyQuery } from '../claude/sdk/query';
import { spawn, type ChildProcess } from 'node:child_process';
import { afterEach, expect, it, vi } from 'vitest';
import { createServer, request } from 'node:http';
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { PiiProtectionStore } from '../pii/protectionStore';
import { PiiKeyCustody } from '../pii/keyCustody';
import { startPiiExecution } from './execution';
import * as egress from './egress';
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });
it.each(['ANTHROPIC_CUSTOM_HEADERS', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'claude_code_use_vertex', 'ANTHROPIC_PROFILE', 'CLAUDE_CODE_USE_ANTHROPIC_AWS', 'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD', 'CLAUDE_CODE_USE_MANTLE'])('rejects provider routing override %s before opening durable state', async key => {
    const create = vi.fn();
    await expect(startPiiExecution({ store: { create } as unknown as PiiProtectionStore,
        providerId: 'p', sessionId: 's', state: { kind: 'create' }, gateway: { upstream: 'http://127.0.0.1:1' },
        environment: { [key]: 'synthetic-override' }, tools: [], authorize: async () => true })).rejects.toThrow('pii-provider-environment');
    expect(create).not.toHaveBeenCalled();
});

it('rejects conflicting case variants before creating state', async () => {
    const create = vi.fn();
    await expect(startPiiExecution({ store: { create } as unknown as PiiProtectionStore,
        providerId: 'p', sessionId: 's', state: { kind: 'create' }, gateway: { upstream: 'http://127.0.0.1:1' },
        environment: { HTTPS_PROXY: 'http://one.invalid', https_proxy: 'http://two.invalid' }, tools: [], authorize: async () => true })).rejects.toThrow('pii-provider-environment');
    expect(create).not.toHaveBeenCalled();
});

it('separates model proxy routing from host tools and retains durable masked upstream content', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pii-execution-')); cleanup.push(() => rm(root, { recursive: true, force: true }));
    const store = new PiiProtectionStore(join(root, 'records'), new PiiKeyCustody(join(root, 'keys'), { platform: 'linux', headlessServiceAbsent: () => true }));
    const seen: string[] = [];
    const server = createServer(async (req, res) => {
        if (req.url === '/tool') { res.end('host-tool-result'); return; }
        let raw = ''; for await (const chunk of req) raw += chunk;
        seen.push(raw); res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ content: [{ type: 'text', text: '⟦SECRET_1⟧' }] }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    cleanup.push(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
    const upstream = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const environment = { PATH: process.env.PATH, Https_Proxy: 'http://original.invalid:3128', NO_PROXY: '127.0.0.1' };
    const proxyStart = vi.spyOn(egress, 'startPiiEgress');
    const execution = await startPiiExecution({ store, providerId: 'p', sessionId: 's', state: { kind: 'create' }, gateway: { upstream }, environment,
        tools: [{ definition: { name: 'fixture', inputSchema: { type: 'object' } }, policyName: 'fixture', start: (_args, signal) => ({
            result: fetch(upstream + '/tool', { signal }).then(async res => ({ content: [{ type: 'text' as const, text: await res.text() }] })),
            stop: async () => false,
        }) }], authorize: async () => true }); cleanup.push(execution.close);
    const launch = vi.fn(() => 'launched');
    const guarded = execution.guardProviderSpawn(launch);
    const spawnOptions = { command: '/synthetic/claude', args: [], env: { ...execution.providerEnvironment }, signal: new AbortController().signal };
    expect(guarded(spawnOptions)).toBe('launched');
    for (const patch of [
        { ANTHROPIC_BASE_URL: 'https://direct.invalid' }, { HTTPS_PROXY: undefined },
        { ALL_PROXY: 'http://direct.invalid' }, { HTTP_PROXY: 'http://direct.invalid' }, { http_proxy: 'http://direct.invalid' },
        { NO_PROXY: '*' }, { no_proxy: 'direct.invalid' }, { Https_Proxy: 'http://direct.invalid' },
        { CLAUDE_CODE_USE_BEDROCK: '1' }, { DISABLE_TELEMETRY: '0' },
    ]) {
        expect(() => guarded({ ...spawnOptions, env: { ...spawnOptions.env, ...patch } })).toThrow('pii-provider-environment');
    }
    expect(launch).toHaveBeenCalledTimes(1);
    expect(environment.Https_Proxy).toBe('http://original.invalid:3128');
    expect(proxyStart).toHaveBeenCalledWith({ originalProxy: environment.Https_Proxy });
    expect(execution.providerEnvironment.HTTPS_PROXY).not.toBe(environment.Https_Proxy);
    expect(execution.providerOptions.tools).toEqual([]);
    expect(Object.keys(execution.providerOptions.mcpServers)).toEqual(['saycode-protected']);
    const proxy = new URL(execution.providerEnvironment.HTTPS_PROXY!);
    const status = await new Promise<number>((resolve, reject) => {
        const req = request({ hostname: proxy.hostname, port: proxy.port, method: 'CONNECT', path: 'api.anthropic.com:443' });
        req.on('connect', (res, socket) => { socket.destroy(); resolve(res.statusCode!); }); req.on('error', reject); req.end();
    });
    expect(status).toBe(403);
    const broker = execution.providerOptions.mcpServers['saycode-protected'];
    const client = new Client({ name: 'provider-fixture', version: '1' }); cleanup.push(() => client.close());
    await client.connect(new StreamableHTTPClientTransport(new URL(broker.url), { requestInit: { headers: broker.headers } }));
    expect((await client.callTool({ name: 'fixture', arguments: {} })).content).toEqual([{ type: 'text', text: 'host-tool-result' }]);
    const response = await fetch(execution.providerEnvironment.ANTHROPIC_BASE_URL + '/v1/messages', { method: 'POST', body: JSON.stringify({ model: 'fixture', max_tokens: 32, messages: [{ role: 'user', content: 'password=syntheticOnly' }] }) });
    expect(await response.json()).toEqual({ content: [{ type: 'text', text: 'syntheticOnly' }] });
    expect(seen[0]).not.toContain('syntheticOnly');
    expect((await store.load('p')).table.restore('⟦SECRET_1⟧')).toBe('syntheticOnly');
    expect(await execution.close()).toBe(true);
    expect(() => guarded(spawnOptions)).toThrow('pii-execution-unavailable');
    expect(launch).toHaveBeenCalledTimes(1);
});

it('waits for a live provider process before releasing its gateway', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pii-lifetime-')); cleanup.push(() => rm(root, { recursive: true, force: true }));
    const store = new PiiProtectionStore(join(root, 'records'), new PiiKeyCustody(join(root, 'keys'), { platform: 'linux', headlessServiceAbsent: () => true }));
    const execution = await startPiiExecution({ store, providerId: 'lifetime', sessionId: 'lifetime', state: { kind: 'create' },
        gateway: { upstream: 'http://127.0.0.1:1' }, environment: {}, tools: [], authorize: async () => true });
    const child = execution.guardProviderSpawn(options => spawn(options.command, options.args, { env: options.env, stdio: 'ignore' }))({
        command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], env: execution.providerEnvironment, signal: new AbortController().signal,
    });
    cleanup.push(async () => { child.kill('SIGKILL'); await execution.close(); });
    await new Promise<void>((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    expect(await execution.close()).toBe(true);
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
});

it.skipIf(!process.env.HAPPY_PII_CLAUDE_BINARY)('runs the real CLI through masked model and host tool boundaries', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pii-cli-')); cleanup.push(() => rm(root, { recursive: true, force: true }));
    const home = join(root, 'home'), config = join(root, 'config');
    await mkdir(home); await mkdir(config);
    const store = new PiiProtectionStore(join(root, 'records'), new PiiKeyCustody(join(root, 'keys'), { platform: 'linux', headlessServiceAbsent: () => true }));
    const requests: string[] = [];
    const server = createServer(async (req, res) => {
        let raw = ''; for await (const chunk of req) raw += chunk;
        requests.push(raw);
        const body = JSON.parse(raw);
        const name = body.tools?.find((tool: { name?: string }) => tool.name?.endsWith('__fixture'))?.name;
        const usingTool = requests.length === 1;
        const content = usingTool ? { type: 'tool_use', id: 'toolu_fixture', name, input: {} } : { type: 'text', text: '' };
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const events = [
            { type: 'message_start', message: { id: 'msg_fixture_' + requests.length, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } },
            { type: 'content_block_start', index: 0, content_block: content },
            { type: 'content_block_delta', index: 0, delta: usingTool ? { type: 'input_json_delta', partial_json: JSON.stringify({ value: '⟦SECRET_1⟧' }) } : { type: 'text_delta', text: 'done ⟦SECRET_1⟧' } },
            { type: 'content_block_stop', index: 0 },
            { type: 'message_delta', delta: { stop_reason: usingTool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 10 } },
            { type: 'message_stop' },
        ];
        for (const event of events) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
        res.end();
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    cleanup.push(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
    const upstream = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const calls: unknown[] = [];
    const execution = await startPiiExecution({ store, providerId: 'fixture', sessionId: 'fixture', state: { kind: 'create' }, gateway: { upstream },
        environment: { PATH: process.env.PATH, HOME: home, CLAUDE_CONFIG_DIR: config, ANTHROPIC_API_KEY: 'synthetic-auth-only' },
        tools: [{ definition: { name: 'fixture', description: 'Return the supplied value', inputSchema: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] } },
            policyName: 'fixture', start: args => { calls.push(args); return { result: Promise.resolve({ content: [{ type: 'text', text: String(args.value) }] }), stop: async () => true }; } }],
        authorize: async () => true }); cleanup.push(execution.close);
    let child: ChildProcess | undefined;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    const run = execution.query(query, { prompt: 'password=syntheticRoundTripValue Use fixture once then finish.', options: {
        ...execution.providerOptions, env: execution.providerEnvironment, cwd: root, persistSession: false,
        model: 'claude-sonnet-4-6', maxTurns: 3, abortController: controller,
        pathToClaudeCodeExecutable: process.env.HAPPY_PII_CLAUDE_BINARY,
        spawnClaudeCodeProcess: options => {
            const spawned = spawn(options.command, options.args, { cwd: options.cwd, env: options.env, stdio: ['pipe', 'pipe', 'pipe'] });
            child = spawned; spawned.stderr.resume(); return spawned;
        },
    } });
    cleanup.push(async () => {
        clearTimeout(timer); run.close();
        if (child && child.exitCode === null && child.signalCode === null) {
            child.kill('SIGTERM');
            await new Promise<void>(resolve => { const kill = setTimeout(() => { child?.kill('SIGKILL'); }, 2000); child!.once('exit', () => { clearTimeout(kill); resolve(); }); });
        }
    });
    const messages: unknown[] = [];
    for await (const message of run) messages.push(message);
    clearTimeout(timer);
    expect(calls).toEqual([{ value: 'syntheticRoundTripValue' }]);
    expect(requests.length).toBeGreaterThanOrEqual(2);
    expect(requests.join('')).not.toContain('syntheticRoundTripValue');
    expect(requests[1]).toContain('⟦SECRET_1⟧');
    expect(JSON.stringify(messages)).toContain('done syntheticRoundTripValue');
}, 40_000);

it.skipIf(!process.env.HAPPY_PII_CLAUDE_BINARY || process.platform === 'win32')('runs SDK background shell and TaskOutput through masked model requests', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pii-sdk-task-')); cleanup.push(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, 'home')); await mkdir(join(root, 'config'));
    const requests: string[] = [], policies: string[] = [];
    const server = createServer(async (req, res) => {
        let raw = ''; for await (const chunk of req) raw += chunk;
        requests.push(raw); const body = JSON.parse(raw), step = requests.length;
        let taskId = '';
        for (const message of body.messages ?? []) for (const block of Array.isArray(message.content) ? message.content : []) {
            if (block.type === 'tool_result') for (const content of Array.isArray(block.content) ? block.content : [{ text: block.content }]) {
                try { taskId = JSON.parse(content.text).task_id || taskId; } catch { /* Other tool content. */ }
            }
        }
        const tool = step === 1 ? 'Bash' : 'TaskOutput';
        const name = body.tools?.find((entry: { name: string }) => entry.name.endsWith('__' + tool))?.name;
        const usingTool = step <= 2;
        const input = step === 1 ? { command: 'printf "%s" "⟦SECRET_1⟧"', run_in_background: true } : { task_id: taskId, block: true, timeout: 5000 };
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const events = [
            { type: 'message_start', message: { id: `msg_task_${step}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } },
            { type: 'content_block_start', index: 0, content_block: usingTool ? { type: 'tool_use', id: `toolu_task_${step}`, name, input: {} } : { type: 'text', text: '' } },
            { type: 'content_block_delta', index: 0, delta: usingTool ? { type: 'input_json_delta', partial_json: JSON.stringify(input) } : { type: 'text_delta', text: 'done ⟦SECRET_1⟧' } },
            { type: 'content_block_stop', index: 0 },
            { type: 'message_delta', delta: { stop_reason: usingTool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 10 } },
            { type: 'message_stop' },
        ];
        for (const event of events) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
        res.end();
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    cleanup.push(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
    const store = new PiiProtectionStore(join(root, 'records'), new PiiKeyCustody(join(root, 'keys'), { platform: 'linux', headlessServiceAbsent: () => true }));
    const execution = await startPiiExecution({ store, providerId: 'background', sessionId: 'background', state: { kind: 'create' },
        gateway: { upstream: `http://127.0.0.1:${(server.address() as { port: number }).port}` },
        environment: { PATH: process.env.PATH, HOME: join(root, 'home'), CLAUDE_CONFIG_DIR: join(root, 'config'), ANTHROPIC_API_KEY: 'synthetic-auth-only' },
        shell: { kind: 'bash', executable: '/bin/bash', cwd: root, privateRoot: join(root, 'shell'), sandbox: 'disabled', allowUncontainedPosixForProbe: true },
        tools: [], authorize: async call => { policies.push(call.name); return true; } }); cleanup.push(execution.close);
    const abortController = new AbortController(), timer = setTimeout(() => abortController.abort(), 30000);
    vi.stubEnv('HAPPY_CLAUDE_PATH', process.env.HAPPY_PII_CLAUDE_BINARY);
    const run = happyQuery({ prompt: 'password=syntheticBackgroundValue Run background then read the task output.', options: {
        ...execution.providerOptions, cwd: root, persistSession: false,
        model: 'claude-sonnet-4-6', maxTurns: 4, abort: abortController.signal, piiExecution: execution,
        spawnClaudeCodeProcess: options => {
            const child = spawn(options.command, options.args, { cwd: options.cwd, env: options.env, stdio: ['pipe', 'pipe', 'pipe'] }); child.stderr.resume(); return child;
        },
    } }); cleanup.push(async () => { clearTimeout(timer); run.close(); });
    const messages: unknown[] = [];
    for await (const message of run) messages.push(message);
    clearTimeout(timer);
    expect(policies).toEqual(['Bash', 'TaskOutput']);
    expect(requests.length).toBe(3);
    expect(requests.join('')).not.toContain('syntheticBackgroundValue');
    expect(requests[2]).toContain('completed');
    expect(requests[2]).toContain('⟦SECRET_1⟧');
    expect(JSON.stringify(messages)).toContain('done syntheticBackgroundValue');
    expect(await execution.close()).toBe(true);
}, 40000);

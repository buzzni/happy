import { query } from '@anthropic-ai/claude-agent-sdk';
import { spawn, type ChildProcess } from 'node:child_process';
import { afterEach, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PiiProtectionStore } from '../pii/protectionStore';
import { PiiKeyCustody } from '../pii/keyCustody';
import { startPiiHostExecution } from './hostExecution';
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
it('masks on the host, retains native tools and permissions, and stops without direct fallback', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pii-host-'));
    cleanup.push(() => rm(root, { recursive: true, force: true }));
    const store = new PiiProtectionStore(join(root, 'records'), new PiiKeyCustody(join(root, 'keys'), { platform: 'linux', headlessServiceAbsent: () => true }));
    const seen: string[] = [];
    const server = createServer(async (req, res) => {
        let raw = ''; for await (const chunk of req) raw += chunk;
        seen.push(raw); res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ content: [{ type: 'text', text: '⟦SECRET_1⟧' }] }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    cleanup.push(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
    const upstream = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const environment = { ANTHROPIC_API_KEY: 'fixture', PATH: process.env.PATH };
    const execution = await startPiiHostExecution({ store, providerId: 'host', sessionId: 's', state: { kind: 'create' }, gateway: { upstream }, environment });
    cleanup.push(execution.close);
    expect(execution.mode).toBe('host-masking');
    const route = execution.providerEnvironment.ANTHROPIC_BASE_URL!;
    const response = await fetch(route + '/v1/messages', { method: 'POST', body: JSON.stringify({ model: 'fixture', max_tokens: 32, messages: [{ role: 'user', content: 'password=syntheticOnly' }] }) });
    expect(await response.json()).toEqual({ content: [{ type: 'text', text: 'syntheticOnly' }] });
    expect(seen).toHaveLength(1); expect(seen[0]).not.toContain('syntheticOnly');
    const canUseTool = vi.fn();
    const create = vi.fn((_input: any) => ({ close: vi.fn() }));
    execution.query(create as never, { prompt: 'test', options: { tools: ['Read', 'Bash'], settingSources: ['user', 'project'], permissionMode: 'default', canUseTool, mcpServers: {} } });
    const options = create.mock.calls[0][0].options;
    expect(options.settingSources).toEqual(['user', 'project']);
    expect(options.tools).toEqual(['Read', 'Bash']); expect(options.canUseTool).toBe(canUseTool);
    expect(options.permissionMode).toBe('default'); expect(options.mcpServers).toEqual({});
    expect(() => options.spawnClaudeCodeProcess({ command: 'fixture', args: [], env: { ...options.env, ANTHROPIC_BASE_URL: upstream }, signal: new AbortController().signal })).toThrow('pii-provider-environment');
    for (const patch of [{ NO_PROXY: '' }, { no_proxy: '' }, { Https_Proxy: 'http://other.invalid' }]) {
        expect(() => options.spawnClaudeCodeProcess({ command: 'fixture', args: [], env: { ...options.env, ...patch }, signal: new AbortController().signal })).toThrow('pii-provider-environment');
    }
    expect(environment).not.toHaveProperty('ANTHROPIC_BASE_URL');
    vi.spyOn(store, 'save').mockRejectedValueOnce(new Error('fixture persistence failure'));
    const failed = await fetch(route + '/v1/messages', { method: 'POST', body: JSON.stringify({ model: 'fixture', max_tokens: 32, messages: [{ role: 'user', content: 'password=neverForward' }] }) });
    expect(failed.status).toBe(400); expect(seen).toHaveLength(1);
    await execution.close();
    await expect(fetch(route + '/v1/messages', { method: 'POST', body: '{}' })).rejects.toThrow();
    expect(seen).toHaveLength(1);
    expect(() => execution.query(create as never, { prompt: 'late', options: {} })).toThrow();
});
it('refuses alternate provider selection before creating persistent state', async () => {
    const create = vi.fn();
    await expect(startPiiHostExecution({ store: { create } as unknown as PiiProtectionStore, providerId: 'p', sessionId: 's', state: { kind: 'create' }, gateway: { upstream: 'http://127.0.0.1:1' }, environment: { claude_code_use_bedrock: '1' } })).rejects.toThrow('pii-provider-environment');
    expect(create).not.toHaveBeenCalled();
});

it.skipIf(!process.env.HAPPY_PII_CLAUDE_BINARY)('runs native Read on the host and masks its returned file content', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pii-cli-')); cleanup.push(() => rm(root, { recursive: true, force: true }));
    const home = join(root, 'home'), config = join(root, 'config');
    await mkdir(home); await mkdir(config);
    const store = new PiiProtectionStore(join(root, 'records'), new PiiKeyCustody(join(root, 'keys'), { platform: 'linux', headlessServiceAbsent: () => true }));
    const requests: string[] = [];
    const server = createServer(async (req, res) => {
        let raw = ''; for await (const chunk of req) raw += chunk;
        requests.push(raw);
        const body = JSON.parse(raw);
        const name = 'Read';
        const usingTool = requests.length === 1;
        const alias = JSON.stringify(body.messages?.at(-1)).match(/password=(⟦SECRET_\d+⟧)/)?.[1];
        if (!usingTool) expect(alias).toBeTruthy();
        const content = usingTool ? { type: 'tool_use', id: 'toolu_fixture', name, input: {} } : { type: 'text', text: '' };
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const events = [
            { type: 'message_start', message: { id: 'msg_fixture_' + requests.length, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } },
            { type: 'content_block_start', index: 0, content_block: content },
            { type: 'content_block_delta', index: 0, delta: usingTool ? { type: 'input_json_delta', partial_json: JSON.stringify({ file_path: join(root, 'fixture.txt') }) } : { type: 'text_delta', text: 'done ' + alias } },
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
    const file = join(root, 'fixture.txt');
    await writeFile(file, 'password=syntheticRoundTripValue');
    const execution = await startPiiHostExecution({ store, providerId: 'fixture', sessionId: 'fixture', state: { kind: 'create' }, gateway: { upstream },
        environment: { PATH: process.env.PATH, HOME: home, CLAUDE_CONFIG_DIR: config, ANTHROPIC_API_KEY: 'synthetic-auth-only' } }); cleanup.push(execution.close);
    let child: ChildProcess | undefined;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    const run = execution.query(query, { prompt: 'Read fixture.txt then finish.', options: {
        tools: ['Read'], permissionMode: 'default', canUseTool: async (_name, input) => ({ behavior: 'allow', updatedInput: input }), env: execution.providerEnvironment, cwd: root, persistSession: false,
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
    // The real remote runner applies dynamic MCP and permission changes even
    // before iterating input. These controls must retain the verified route.
    await run.setMcpServers({});
    await run.setPermissionMode('default');
    for await (const message of run) messages.push(message);
    clearTimeout(timer);
    expect(requests.length).toBeGreaterThanOrEqual(2);
    expect(requests.join('')).not.toContain('syntheticRoundTripValue');
    expect(requests[1]).toMatch(/password=⟦SECRET_\d+⟧/);
    expect(JSON.stringify(messages)).toContain('done syntheticRoundTripValue');
}, 40_000);

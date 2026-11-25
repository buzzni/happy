import { expect, it, vi } from 'vitest';
import { PiiRequestMasker } from '../pii/request';
import { maskResponsesRequest, ResponsesSseTransformer } from './responses';

it('masks messages, tool output and JSON arguments without changing routing or signed reasoning', () => {
    const masker = new PiiRequestMasker();
    const result = maskResponsesRequest({ model: 'test', stream: true, input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Email alice@example.com' }] },
        { type: 'function_call', name: 'edit', call_id: 'c1', arguments: JSON.stringify({ email: 'alice@example.com' }) },
        { type: 'function_call_output', call_id: 'c1', output: 'alice@example.com' },
        { type: 'reasoning', encrypted_content: 'signed', summary: [] },
    ] }, masker);
    expect(JSON.stringify(result.body)).not.toContain('alice@example.com');
    expect(result.body.input[3]).toEqual({ type: 'reasoning', encrypted_content: 'signed', summary: [] });
    expect(result.body.input[1].call_id).toBe('c1');
    expect(JSON.parse(result.body.input[1].arguments).email).toContain('⟦');
    result.commitExposure();
    const resumed = PiiRequestMasker.restore(masker.snapshot());
    expect(maskResponsesRequest({ model: 'test', input: 'alice@example.com' }, resumed).body.input).toContain('⟦');
});
it.each([{ input: [{ type: 'unknown', text: 'alice@example.com' }] }, { input: [], unrecognized: 'alice@example.com' },
    { input: [{ type: 'message', role: 'user', content: [{ type: 'input_image', image_url: 'secret' }] }] }])('refuses unsupported payloads %j', body => {
    expect(() => maskResponsesRequest({ model: 'test', ...body }, new PiiRequestMasker())).toThrow();
});
it('restores fragmented response text and JSON tool deltas and completed output', () => {
    const masker = new PiiRequestMasker();
    const alias = maskResponsesRequest({ model: 'test', input: 'alice@example.com' }, masker).body.input;
    const transform = new ResponsesSseTransformer(masker.table);
    const events = [
        { type: 'response.output_text.delta', item_id: 'a', content_index: 0, delta: alias.slice(0, 4) },
        { type: 'response.output_text.delta', item_id: 'a', content_index: 0, delta: alias.slice(4) },
        { type: 'response.output_text.done', item_id: 'a', content_index: 0, text: alias },
        { type: 'response.function_call_arguments.delta', item_id: 'b', delta: JSON.stringify({ email: alias }) },
        { type: 'response.function_call_arguments.done', item_id: 'b', arguments: JSON.stringify({ email: alias }) },
        { type: 'response.completed', response: { output: [{ type: 'message', content: [{ type: 'output_text', text: alias }] }] } },
    ];
    const source = events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('');
    let output = '';
    for (const char of source) output += transform.push(char);
    output += transform.finish();
    const decoded = output.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
    expect(decoded.filter(event => event.type === 'response.output_text.delta').map(event => event.delta).join('')).toBe('alice@example.com');
    expect(JSON.parse(decoded.find(event => event.type === 'response.function_call_arguments.done').arguments).email).toBe('alice@example.com');
    expect(decoded.at(-1).response.output[0].content[0].text).toBe('alice@example.com');
});

it('routes Responses through durable masking and never forwards after storage failure', async () => {
    const { createServer } = await import('node:http');
    const { startPiiGateway } = await import('./gateway');
    const seen: any[] = [];
    const server = createServer(async (request, response) => {
        let raw = ''; for await (const chunk of request) raw += chunk;
        const body = JSON.parse(raw); seen.push({ path: request.url, body });
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify({ output: [{ type: 'message', content: [{ type: 'output_text', text: body.input }] }] }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    let fail = false;
    const gateway = await startPiiGateway({ protocol: 'responses', upstream: `http://127.0.0.1:${(server.address() as any).port}/v1`,
        persistBeforeForward: async () => { if (fail) throw new Error('synthetic storage failure'); } });
    try {
        const send = () => fetch(gateway.baseUrl + '/responses', { method: 'POST', body: JSON.stringify({ model: 'test', input: 'alice@example.com' }) });
        const response = await send(); expect(response.status).toBe(200);
        expect((await response.json() as any).output[0].content[0].text).toBe('alice@example.com');
        expect(seen).toHaveLength(1); expect(seen[0].path).toBe('/v1/responses');
        expect(JSON.stringify(seen)).not.toContain('alice@example.com');
        fail = true; expect((await send()).status).toBe(400);
        fail = false; expect((await send()).status).toBe(400); expect(seen).toHaveLength(1);
    } finally {
        await gateway.close(); await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    }
});

it.skipIf(!process.env.HAPPY_PII_CODEX_BINARY).each(['prompt', 'read', 'host-read', 'host-app-server', 'host-oauth', 'host-oauth-resume', 'host-fork'])('accepts official Codex %s content through the gateway', async mode => {
    const { createServer } = await import('node:http');
    const { startPiiGateway } = await import('./gateway');
    const { spawn } = await import('node:child_process');
    const { mkdtemp, rm, mkdir, writeFile } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const root = await mkdtemp(join(tmpdir(), 'pii-codex-'));
    await mkdir(join(root, 'home'));
    await writeFile(join(root, 'fixture.txt'), 'alice@example.com');
    const errors: string[] = [], seen: string[] = [];
    const masker = new PiiRequestMasker();
    const server = createServer(async (request, response) => {
        let raw = ''; for await (const chunk of request) raw += chunk;
        try {
            if (mode.startsWith('host-oauth')) {
                expect(request.headers.authorization).toBe(mode === 'host-oauth-resume' && seen.length >= 2
                    ? 'Bearer synthetic-refreshed-token' : 'Bearer synthetic-oauth-token');
                expect(request.headers['chatgpt-account-id']).toBe('synthetic-account');
            }
            const original = JSON.parse(raw);
            const masked = { body: original }; seen.push(JSON.stringify(masked.body));
            const alias = JSON.stringify(masked.body).match(/⟦EMAIL_\d+⟧/)?.[0];
            const read = mode !== 'prompt' && seen.length === 1;
            if (!read && !alias) throw new Error('missing alias: ' + JSON.stringify(original.input.at(-1)?.output));
            const output = { type: 'message', id: 'msg_test', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: alias, annotations: [] }] };
            response.writeHead(200, { 'content-type': 'text/event-stream' });
            if (read) {
                const call = { type: 'function_call', id: 'fc_read', call_id: 'call_read', name: 'exec_command', arguments: JSON.stringify({ cmd: 'cat fixture.txt', max_output_tokens: 1000 }) };
                for (const event of [{ type: 'response.output_item.done', output_index: 0, item: call }, { type: 'response.completed', response: { id: 'resp_read', status: 'completed', output: [call], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }]) response.write(`data: ${JSON.stringify(event)}\n\n`);
                response.end(); return;
            }
            for (const event of [
                { type: 'response.created', response: { id: 'resp_test', object: 'response', status: 'in_progress', output: [] } },
                { type: 'response.output_item.added', output_index: 0, item: { ...output, status: 'in_progress', content: [] } },
                { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: 'msg_test', delta: alias },
                { type: 'response.output_text.done', output_index: 0, content_index: 0, item_id: 'msg_test', text: alias },
                { type: 'response.output_item.done', output_index: 0, item: output },
                { type: 'response.completed', response: { id: 'resp_test', object: 'response', status: 'completed', output: [output], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
            ]) response.write(`data: ${JSON.stringify(event)}\n\n`);
            response.end();
        } catch (error) { errors.push(String(error) + ' keys=' + JSON.stringify({ top: Object.keys(JSON.parse(raw)), input: JSON.parse(raw).input.map((item: any) => ({ type: item.type, keys: Object.keys(item) })), tools: JSON.parse(raw).tools.map((tool: any) => ({ type: tool.type, keys: Object.keys(tool) })) })); response.writeHead(400); response.end('{}'); }
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    let saves = 0;
    const upstream = `http://127.0.0.1:${(server.address() as any).port}`;
    const environment = { PATH: process.env.PATH, HOME: join(root, 'home'), CODEX_HOME: join(root, 'home'), OPENAI_API_KEY: 'synthetic' };
    const { startCodexHostExecution } = await import('./codexHostExecution');
    const { PiiProtectionStore } = await import('../pii/protectionStore');
    const { PiiKeyCustody } = await import('../pii/keyCustody');
    const store = new PiiProtectionStore(join(root, 'records'), new PiiKeyCustody(join(root, 'keys'), { platform: 'linux', headlessServiceAbsent: () => true }));
    let execution = mode.startsWith('host-') ? await startCodexHostExecution({ store, sessionId: 's', providerId: 'p', state: { kind: 'create' }, environment, ...(mode.startsWith('host-oauth') ? { oauth: { accessToken: 'synthetic-oauth-token', accountId: 'synthetic-account', expiresAt: Date.now() + 60000 } } : {}), gateway: { upstream } }) : null;
    const gateway = execution ? null : await startPiiGateway({ protocol: 'responses', masker, upstream, persistBeforeForward: async () => { saves++; } });
    const provider = 'model_providers.pii_fixture';
    const routing = execution ? [...execution.args, '--sandbox', 'danger-full-access'] : [
        '-c', 'model_provider="pii_fixture"', '-c', `${provider}.name="fixture"`, '-c', `${provider}.base_url="${gateway!.baseUrl}"`,
        '-c', `${provider}.env_key="OPENAI_API_KEY"`, '-c', `${provider}.wire_api="responses"`,
        '-c', `${provider}.supports_websockets=false`, '-c', `${provider}.request_max_retries=0`, '-c', `${provider}.stream_max_retries=0`,
    ];
    const args = ['exec', '--skip-git-repo-check', '-m', 'gpt-5.1-codex-mini', ...routing,
        mode !== 'prompt' ? 'Read fixture.txt and repeat its contents.' : 'Repeat alice@example.com without using tools.'];
    let client: import('../codex/codexAppServerClient').CodexAppServerClient | undefined;
    try {
        let output = '', code: number | null = 0;
        const statuses: unknown[] = [];
        const record = (event: any) => { output += JSON.stringify(event); if (event.type === 'task_complete') statuses.push(event.status); };
        if (mode === 'host-app-server' || mode === 'host-fork' || mode.startsWith('host-oauth')) {
            const { CodexAppServerClient } = await import('../codex/codexAppServerClient');
            client = new CodexAppServerClient(undefined, undefined, undefined, 'owner-choice', null, undefined, false, undefined, undefined, false, false, execution!);
            client.setEventHandler(record);
            await client.connect();
            await client.startThread({ model: 'gpt-5.1-codex-mini', cwd: root, approvalPolicy: 'never', sandbox: 'danger-full-access' });
            expect(await client.sendTurnAndWait('Read fixture.txt and repeat its contents.', { turnTimeoutMs: 15000 })).toEqual({ aborted: false });
            const threadId = client.threadId!;
            await client.disconnect();
            if (mode === 'host-fork') {
                expect(await execution!.close()).toBe(true);
                const { forkProtectedThread } = await import('../codex/forkProtectedThread');
                const child = { threadId: await forkProtectedThread({ store, sourceSessionId: 's', sourceProviderId: 'p', sourceNativeId: threadId, environment, cwd: root }) };
                expect(child.threadId).not.toBe(threadId);
                expect(seen).toHaveLength(2); // Copying native history does not call the model.
                execution = await startCodexHostExecution({ store, sessionId: 'child', providerId: 'c',
                    state: { kind: 'fork', sourceProviderId: 'p' }, environment, gateway: { upstream } });
                await execution.close(); await store.release('p', 's');
                // Resume only the independently encrypted child after deleting the parent's key/table.
                execution = await startCodexHostExecution({ store, sessionId: 'child', providerId: 'c', state: { kind: 'resume' }, environment, gateway: { upstream } });
                client = new CodexAppServerClient(undefined, undefined, undefined, 'owner-choice', null, undefined, false, undefined, undefined, false, false, execution);
                client.setEventHandler(record); await client.connect();
                await client.resumeThread({ threadId: child.threadId, cwd: root, model: 'gpt-5.1-codex-mini', approvalPolicy: 'never', sandbox: 'danger-full-access' });
                expect(await client.sendTurnAndWait('Repeat the same fixture contents.', { turnTimeoutMs: 15000 })).toEqual({ aborted: false });
                expect(client.threadId).toBe(child.threadId); await client.disconnect();
            }
            if (mode === 'host-oauth-resume') {
                expect(await execution!.close()).toBe(true);
                execution = await startCodexHostExecution({ store, sessionId: 's', providerId: 'p',
                    state: { kind: 'resume' }, environment,
                    oauth: { accessToken: 'synthetic-refreshed-token', accountId: 'synthetic-account', expiresAt: Date.now() + 60000 },
                    gateway: { upstream } });
                client = new CodexAppServerClient(undefined, undefined, undefined, 'owner-choice', null, undefined, false, undefined, undefined, false, false, execution);
                client.setEventHandler(record);
                await client.connect();
                await client.resumeThread({ threadId, cwd: root, model: 'gpt-5.1-codex-mini', approvalPolicy: 'never', sandbox: 'danger-full-access' });
                expect(await client.sendTurnAndWait('Repeat the same fixture contents.', { turnTimeoutMs: 15000 })).toEqual({ aborted: false });
                expect(client.threadId).toBe(threadId);
                expect(errors).toEqual([]);
                expect(seen).toHaveLength(3);
                expect(statuses).toEqual(['completed', 'completed']);
                await client.disconnect();
            }
        } else {
            const child = spawn(process.env.HAPPY_PII_CODEX_BINARY!, args, { cwd: root,
                env: execution?.environment ?? environment, stdio: ['ignore', 'pipe', 'pipe'] });
            execution?.track(child);
            child.stdout.on('data', chunk => { output += chunk; }); child.stderr.resume();
            const timer = setTimeout(() => child.kill('SIGKILL'), 25000);
            try { code = await new Promise<number | null>((resolve, reject) => { child.once('exit', resolve); child.once('error', reject); }); }
            finally { clearTimeout(timer); }
        }
        expect(errors).toEqual([]); expect(code).toBe(0); expect(seen.length).toBe(['host-oauth-resume', 'host-fork'].includes(mode) ? 3 : mode !== 'prompt' ? 2 : 1); if (!execution) expect(saves).toBe(seen.length);
        else expect(JSON.stringify((await store.load(mode === 'host-fork' ? 'c' : 'p')).snapshot())).toContain('alice@example.com');
        expect(seen.join('')).not.toContain('alice@example.com'); expect(output).toContain('alice@example.com');
    } finally { await client?.disconnect(); await execution?.close(); await gateway?.close(); await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }); await rm(root, { recursive: true, force: true }); }
}, 30000);

it('masks plaintext reasoning summaries while preserving encrypted reasoning and schema controls', () => {
    const result = maskResponsesRequest({ model: 'test', input: [{ type: 'reasoning', encrypted_content: 'signed',
        summary: [{ type: 'summary_text', text: 'alice@example.com' }], content: [{ type: 'reasoning_text', text: 'alice@example.com' }] }],
        text: { format: { type: 'json_schema', name: 'answer', schema: { type: 'string', description: 'alice@example.com' } } },
    }, new PiiRequestMasker());
    expect(JSON.stringify(result.body)).not.toContain('alice@example.com');
    expect(result.body.input[0].encrypted_content).toBe('signed');
    expect(result.body.text.format.name).toBe('answer');
});

it.each([false, true])('pins OAuth identity and native originator instead of trusting provider headers: %s', async native => {
    const { createServer } = await import('node:http');
    const { startPiiGateway } = await import('./gateway');
    const seen: Array<{ authorization?: string; account?: string | string[]; body: string; originator?: string | string[]; version?: string | string[] }> = [];
    const server = createServer(async (req, res) => {
        let body = ''; for await (const chunk of req) body += chunk;
        seen.push({ authorization: req.headers.authorization, account: req.headers['chatgpt-account-id'], body, originator: req.headers.originator, version: req.headers.version });
        res.setHeader('content-type', 'application/json'); res.end('{"output":[]}');
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const auth = { ...(native ? { route: 'codex-chatgpt' as const } : {}), accessToken: 'synthetic-selected-token', accountId: 'synthetic-selected-account', expiresAt: Date.now() + 60000 };
    const gateway = await startPiiGateway({ upstream: `http://127.0.0.1:${(server.address() as { port: number }).port}`, protocol: 'responses', responsesAuth: auth });
    const expiresAt = auth.expiresAt;
    auth.accessToken = 'mutated'; auth.accountId = 'mutated';
    try {
        const response = await fetch(gateway.baseUrl + '/responses', { method: 'POST', headers: { Authorization: 'Bearer attacker', 'ChatGPT-Account-Id': 'attacker', originator: 'attacker@example.com', version: '0.166.0' }, body: JSON.stringify({ model: 'test', input: 'alice@example.com' }) });
        expect(response.status).toBe(200);
        expect(seen).toHaveLength(1);
        expect(seen[0].authorization).toBe('Bearer synthetic-selected-token');
        expect(seen[0].account).toBe('synthetic-selected-account');
        expect(seen[0].originator).toBe(native ? 'happy-codex' : undefined);
        expect(seen[0].version).toBe(native ? '0.166.0' : undefined);
        expect(seen[0].body).not.toContain('alice@example.com');
        const clock = vi.spyOn(Date, 'now').mockReturnValue(expiresAt);
        try {
            const expired = await fetch(gateway.baseUrl + '/responses', { method: 'POST', body: JSON.stringify({ model: 'test', input: 'alice@example.com' }) });
            expect(expired.status).toBeGreaterThanOrEqual(400);
            expect(seen).toHaveLength(1);
        } finally { clock.mockRestore(); }
    } finally { await gateway.close(); await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }); }
});

it('masks resumed assistant output with empty annotations but rejects unhandled citation payloads', () => {
    const request = { model: 'test', input: [{ type: 'message', role: 'assistant', content: [
        { type: 'output_text', text: 'alice@example.com', annotations: [] as unknown[] },
    ] }] };
    const masked = maskResponsesRequest(request, new PiiRequestMasker());
    expect(masked.body.input[0].content[0]).toEqual({ type: 'output_text', text: '⟦EMAIL_1⟧', annotations: [] });
    request.input[0].content[0].annotations.push({ type: 'url_citation', url: 'https://example.test/alice@example.com' });
    expect(() => maskResponsesRequest(request, new PiiRequestMasker())).toThrow('pii-responses-unsupported');
});

it('masks ordered developer additional_tools definitions emitted by official Codex', () => {
    const body = { model: 'test', input: [
        { type: 'additional_tools', id: 'tools-1', role: 'developer', tools: [{ type: 'namespace', name: 'local',
            description: 'Contact alice@example.com', tools: [{ type: 'function', name: 'read',
                description: 'Read for alice@example.com', parameters: { type: 'object', properties: {
                    path: { type: 'string', description: 'Contact alice@example.com' },
                } } }] }] },
        { type: 'message', role: 'user', content: 'alice@example.com' },
    ] };
    const masked = maskResponsesRequest(body, new PiiRequestMasker()).body;
    expect(JSON.stringify(masked)).not.toContain('alice@example.com');
    expect(JSON.stringify(masked)).toContain('⟦EMAIL_1⟧');
    expect(masked.input[0]).toMatchObject({ type: 'additional_tools', id: 'tools-1', role: 'developer' });
    expect(masked.input[1].type).toBe('message');
    expect(body.input[1].content).toBe('alice@example.com');
});
it.each([
    { type: 'additional_tools', role: 'user', tools: [] },
    { type: 'additional_tools', role: 'developer', tools: [{ type: 'unsupported', text: 'alice@example.com' }] },
    { type: 'additional_tools', role: 'developer', tools: [], unknown: 'alice@example.com' },
])('refuses unsupported additional_tools data without forwarding', item => {
    expect(() => maskResponsesRequest({ model: 'test', input: [item] }, new PiiRequestMasker())).toThrow();
});

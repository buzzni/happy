import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, request as httpRequest } from 'node:http';
import { startPiiGateway } from './gateway';
import { PiiTable } from '../pii/table';
import { PiiRequestMasker } from '../pii/request';
import { PiiSseTransformer } from './upstreamResponse';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { vi.unstubAllEnvs(); for (const close of cleanup.splice(0).reverse()) await close(); });
async function upstream(stream = false) {
    const requests: Array<{ body: any; headers: Record<string, unknown> }> = [];
    const server = createServer(async (req, res) => {
        let raw = ''; for await (const chunk of req) raw += chunk;
        const body = JSON.parse(raw); requests.push({ body, headers: req.headers });
        if (stream) {
            res.setHeader('content-type', 'text/event-stream');
            for (const event of [
                { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
                { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '⟦PH' } },
                { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ONE_1⟧' } },
                { type: 'content_block_stop', index: 0 },
            ]) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
            res.end();
        } else { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ content: [{ type: 'text', text: '⟦PHONE_1⟧' }] })); }
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    cleanup.push(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
    const address = server.address() as { port: number };
    return { url: `http://127.0.0.1:${address.port}`, requests };
}
const body = { model: 'test', max_tokens: 128, messages: [{ role: 'user', content: '010-1234-5678' }] };

describe('session loopback PII gateway', () => {
    it('revokes forwarding before releasing its listening port', async () => {
        const target = await upstream();
        const gateway = await startPiiGateway({ upstream: target.url }); cleanup.push(gateway.close);
        gateway.revoke(); gateway.revoke();
        const response = await fetch(gateway.baseUrl + '/v1/messages', { method: 'POST', body: JSON.stringify(body) });
        expect(response.status).toBe(400);
        expect(target.requests).toHaveLength(0);
        const contender = createServer();
        const error = await new Promise<NodeJS.ErrnoException>(resolve => {
            contender.once('error', resolve);
            contender.listen(Number(new URL(gateway.baseUrl).port), '127.0.0.1');
        });
        expect(error.code).toBe('EADDRINUSE');
    });
    it('waits for durable state before forwarding and latches a failed save', async () => {
        const target = await upstream();
        let release!: () => void;
        const wait = new Promise<void>(resolve => { release = resolve; });
        const persist = vi.fn(async () => { await wait; });
        const gateway = await startPiiGateway({ upstream: target.url, persistBeforeForward: persist }); cleanup.push(gateway.close);
        const send = () => fetch(gateway.baseUrl + '/v1/messages', { method: 'POST', body: JSON.stringify(body) });
        const response = send();
        await vi.waitFor(() => expect(persist).toHaveBeenCalledTimes(1));
        expect(target.requests).toHaveLength(0);
        release(); expect((await response).status).toBe(200);
        persist.mockRejectedValueOnce(new Error('synthetic-private-error'));
        expect((await send()).status).toBe(400);
        expect((await send()).status).toBe(400);
        expect(persist).toHaveBeenCalledTimes(2);
        expect(target.requests).toHaveLength(1);
    });
    it('never forwards after the request deadline expires during persistence', async () => {
        const target = await upstream();
        let release!: () => void;
        const wait = new Promise<void>(resolve => { release = resolve; });
        const persist = vi.fn(() => wait);
        const gateway = await startPiiGateway({ upstream: target.url, timeoutMs: 50, persistBeforeForward: persist }); cleanup.push(gateway.close);
        const response = await fetch(gateway.baseUrl + '/v1/messages', { method: 'POST', body: JSON.stringify(body) });
        expect(response.status).toBe(400);
        expect(persist).toHaveBeenCalledTimes(1);
        release();
        await new Promise(resolve => setTimeout(resolve, 30));
        expect(target.requests).toHaveLength(0);
    });
    it('serializes discovery and exposure snapshots across concurrent requests', async () => {
        const target = await upstream();
        const masker = new PiiRequestMasker();
        const saved: unknown[] = [];
        let release!: () => void;
        const wait = new Promise<void>(resolve => { release = resolve; });
        const gateway = await startPiiGateway({ upstream: target.url, masker, persistBeforeForward: async () => {
            if (!saved.length) { saved.push(masker.snapshot()); await wait; }
            else saved.push(masker.snapshot());
        } }); cleanup.push(gateway.close);
        const send = (content: string) => fetch(gateway.baseUrl + '/v1/messages', { method: 'POST', body: JSON.stringify({ ...body, messages: [{ role: 'user', content }] }) });
        const first = send('password=firstSynthetic');
        await vi.waitFor(() => expect(saved).toHaveLength(1));
        const second = send('password=secondSynthetic');
        await new Promise(resolve => setTimeout(resolve, 30));
        expect(masker.table.counts.SECRET).toBe(1);
        expect(target.requests).toHaveLength(0);
        release();
        expect((await Promise.all([first, second])).map(response => response.status)).toEqual([200, 200]);
        expect(saved).toHaveLength(2);
        const resumed = PiiRequestMasker.restore(saved[1]);
        expect(resumed.table.restore('⟦SECRET_1⟧ ⟦SECRET_2⟧')).toBe('firstSynthetic secondSynthetic');
    });
    it('masks body secrets without changing transport authentication and rejects incomplete secrets', async () => {
        const target = await upstream();
        const events: unknown[] = [];
        const gateway = await startPiiGateway({ upstream: target.url, onEvent: event => events.push(event) }); cleanup.push(gateway.close);
        const secret = 'sk-ant-syntheticOnly_AbCdEf0123456789';
        const send = (content: string) => fetch(gateway.baseUrl + '/v1/messages', { method: 'POST',
            headers: { authorization: 'Bearer synthetic-auth-only' }, body: JSON.stringify({ ...body, messages: [{ role: 'user', content }] }) });
        expect((await send(secret + ' password="short synthetic"')).status).toBe(200);
        expect(target.requests[0].body.messages[0].content).toBe('⟦SECRET_1⟧ password="⟦SECRET_2⟧"');
        expect(target.requests[0].headers.authorization).toBe('Bearer synthetic-auth-only');
        for (const value of ['-----BEGIN PRIVATE KEY-----\nsynthetic', 'password="unfinished', 'password=' + 'A'.repeat(65537)]) {
            const response = await send(value);
            expect(response.status).toBe(400);
            expect(await response.text()).not.toContain(value);
        }
        expect(target.requests).toHaveLength(1);
        expect(JSON.stringify(events)).not.toContain(secret);
        expect(JSON.stringify(events)).not.toContain('short synthetic');
    });
    it('masks before network transmission and restores the JSON response', async () => {
        const target = await upstream();
        const gateway = await startPiiGateway({ upstream: target.url }); cleanup.push(gateway.close);
        const response = await fetch(gateway.baseUrl + '/v1/messages?beta=true', { method: 'POST', headers: { authorization: 'Bearer test-only', 'content-type': 'application/json', 'accept-encoding': 'gzip' }, body: JSON.stringify(body) });
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ content: [{ type: 'text', text: '010-1234-5678' }] });
        expect(target.requests[0].body.messages[0].content).toBe('⟦PHONE_1⟧');
        expect(target.requests[0].headers.authorization).toBe('Bearer test-only');
        expect(target.requests[0].headers['accept-encoding']).toBe('identity');
    });
    it('restores aliases split across SSE events', async () => {
        const target = await upstream(true);
        const gateway = await startPiiGateway({ upstream: target.url }); cleanup.push(gateway.close);
        const response = await fetch(gateway.baseUrl + '/v1/messages', { method: 'POST', body: JSON.stringify({ ...body, stream: true }) });
        const wire = await response.text();
        const events = wire.split('\n\n').filter(Boolean).map(event => JSON.parse(event.split('data: ')[1]));
        expect(events.filter(event => event.delta?.type === 'text_delta').map(event => event.delta.text).join('')).toBe('010-1234-5678');
    });
    it('rejects missing tokens, unknown endpoints and malformed bodies before upstream', async () => {
        const target = await upstream();
        const gateway = await startPiiGateway({ upstream: target.url }); cleanup.push(gateway.close);
        const origin = new URL(gateway.baseUrl).origin;
        for (const [url, value] of [
            [origin + '/v1/messages', body], [gateway.baseUrl + '/v1/messages/count_tokens', body],
            [gateway.baseUrl + '/v1/messages', { ...body, messages: [{ role: 'user', content: [{ type: 'unknown', text: 'raw' }] }] }],
            [gateway.baseUrl + '/v1/messages', null],
            [gateway.baseUrl + '/v1/messages', { ...body, unknown_text: 'private-test-content' }],
            [gateway.baseUrl + '/v1/messages', { ...body, messages: [{ role: 'user', content: [{ type: 'text', text: 'safe', unknown_text: 'private-test-content' }] }] }],
        ]) {
            const response = await fetch(url as string, { method: 'POST', body: JSON.stringify(value) });
            expect(response.status).toBe(400);
            expect(await response.text()).toContain('pii-gateway-blocked');
        }
        expect(target.requests).toHaveLength(0);
    });
    it('replaces images and documents without sending their source', async () => {
        const target = await upstream();
        const gateway = await startPiiGateway({ upstream: target.url }); cleanup.push(gateway.close);
        await fetch(gateway.baseUrl + '/v1/messages', { method: 'POST', body: JSON.stringify({ ...body, messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', data: 'private-test-content' } }] }] }) });
        expect(JSON.stringify(target.requests)).not.toContain('private-test-content');
        expect(target.requests[0].body.messages[0].content[0].type).toBe('text');
    });
    it('rejects malformed JSON and oversize input without logging or forwarding originals', async () => {
        const target = await upstream();
        const events: unknown[] = [];
        const gateway = await startPiiGateway({ upstream: target.url, maxBodyBytes: 32, onEvent: event => events.push(event) }); cleanup.push(gateway.close);
        for (const raw of ['{"private-test-content":', JSON.stringify(body)]) {
            const response = await fetch(gateway.baseUrl + '/v1/messages', { method: 'POST', body: raw });
            expect(response.status).toBe(400);
        }
        expect(target.requests).toHaveLength(0);
        expect(JSON.stringify(events)).not.toContain('private-test-content');
    });

    it('times out an unfinished request before upstream and reports only a fixed code', async () => {
        const target = await upstream();
        const events: unknown[] = [];
        const gateway = await startPiiGateway({ upstream: target.url, timeoutMs: 30, onEvent: event => events.push(event) }); cleanup.push(gateway.close);
        const result = await new Promise<{ status: number; text: string }>((resolve, reject) => {
            const req = httpRequest(gateway.baseUrl + '/v1/messages', { method: 'POST' }, response => {
                let text = '';
                response.on('data', chunk => { text += chunk; });
                response.on('end', () => { resolve({ status: response.statusCode!, text }); req.destroy(); });
            });
            req.on('error', reject);
            req.write('{"unfinished":"private-test-content');
        });
        expect(result.status).toBe(400);
        expect(target.requests).toHaveLength(0);
        expect(events).toContainEqual({ code: 'blocked' });
        expect(JSON.stringify(events)).not.toContain('private-test-content');
    });

    it('preserves thinking while restoring escaped tool input at every SSE frame split', () => {
        const table = new PiiTable(); table.mask('010-1234-5678');
        const events = [
            { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
            { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '⟦PHONE_1⟧' } },
            { type: 'content_block_stop', index: 0 },
            { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'test', name: 'Edit', input: {} } },
            { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"old_string":"\\u27' } },
            { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: 'e6PHONE_1\\u27e7"}' } },
            { type: 'content_block_stop', index: 1 },
        ];
        const wire = events.map(event => `event: ${event.type}\r\ndata: ${JSON.stringify(event)}\r\n\r\n`).join('');
        for (let cut = 0; cut <= wire.length; cut++) {
            const transformer = new PiiSseTransformer(table);
            const output = transformer.push(wire.slice(0, cut)) + transformer.push(wire.slice(cut)) + transformer.finish();
            const received = output.trim().split('\n\n').map(frame => JSON.parse(frame.split('data: ')[1]));
            expect(received[1].delta.thinking).toBe('⟦PHONE_1⟧');
            const input = received.filter(event => event.delta?.type === 'input_json_delta').map(event => event.delta.partial_json).join('');
            expect(JSON.parse(input)).toEqual({ old_string: '010-1234-5678' });
        }
    });

    it('checks the elapsed deadline after synchronous masking before sending', async () => {
        const target = await upstream();
        class SlowMasker extends PiiRequestMasker {
            override mask<T>(body: T) {
                const result = super.mask(body);
                const until = performance.now() + 80;
                while (performance.now() < until) { /* Simulate CPU-bound transformation. */ }
                return result;
            }
        }
        const events: unknown[] = [];
        const gateway = await startPiiGateway({ upstream: target.url, masker: new SlowMasker(), timeoutMs: 40, onEvent: event => events.push(event) }); cleanup.push(gateway.close);
        const response = await fetch(gateway.baseUrl + '/v1/messages', { method: 'POST', body: JSON.stringify(body) });
        expect(response.status).toBe(400);
        expect(events).toEqual([{ code: 'blocked' }]);
        expect(target.requests).toHaveLength(0);
    });

    it('allows a continuously active stream to outlive the header timeout', async () => {
        const server = createServer((_req, res) => {
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            let count = 0;
            const timer = setInterval(() => {
                res.write(': ping\n\n');
                if (++count === 8) { clearInterval(timer); res.end(); }
            }, 30);
            res.on('close', () => clearInterval(timer));
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        cleanup.push(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
        const gateway = await startPiiGateway({ upstream: `http://127.0.0.1:${(server.address() as { port: number }).port}`, timeoutMs: 150 }); cleanup.push(gateway.close);
        const response = await fetch(gateway.baseUrl + '/v1/messages', { method: 'POST', body: JSON.stringify(body) });
        expect((await response.text()).match(/ping/g)).toHaveLength(8);
    });
    it('passes server-tool input and citations without restoring server-side values', () => {
        const table = new PiiTable(); table.mask('01012345678');
        const events = [
            { type: 'content_block_start', index: 0, content_block: { type: 'server_tool_use', input: {} } },
            { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '⟦PHONE_1⟧' } },
            { type: 'content_block_stop', index: 0 },
            { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
            { type: 'content_block_delta', index: 1, delta: { type: 'citations_delta', citation: { cited_text: '⟦PHONE_1⟧' } } },
            { type: 'content_block_stop', index: 1 },
        ];
        const transformer = new PiiSseTransformer(table);
        const output = transformer.push(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('')) + transformer.finish();
        expect(output).toContain('citations_delta');
        expect(output).toContain('⟦PHONE_1⟧');
    });
    it('preserves retryable non-JSON errors and retry headers', async () => {
        const server = createServer((_req, res) => { res.writeHead(502, { 'content-type': 'text/html', 'retry-after': '3' }); res.end('temporary upstream failure'); });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        cleanup.push(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
        const gateway = await startPiiGateway({ upstream: `http://127.0.0.1:${(server.address() as { port: number }).port}` }); cleanup.push(gateway.close);
        const response = await fetch(gateway.baseUrl + '/v1/messages', { method: 'POST', body: JSON.stringify(body) });
        expect(response.status).toBe(502);
        expect(response.headers.get('retry-after')).toBe('3');
        expect(await response.text()).toBe('temporary upstream failure');
    });

    it('uses the daemon proxy for upstream traffic while sending only masked text', async () => {
        const received: Array<{ path?: string; text: string }> = [];
        const proxy = createServer(async (req, res) => {
            let text = ''; for await (const chunk of req) text += chunk;
            received.push({ path: req.url, text });
            res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"content":[]}');
        });
        await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve));
        cleanup.push(() => new Promise<void>(resolve => { proxy.close(() => resolve()); proxy.closeAllConnections(); }));
        vi.stubEnv('http_proxy', `http://127.0.0.1:${(proxy.address() as { port: number }).port}`);
        vi.stubEnv('no_proxy', ''); vi.stubEnv('NO_PROXY', '');
        const gateway = await startPiiGateway({ upstream: 'http://synthetic-upstream.invalid' }); cleanup.push(gateway.close);
        vi.stubEnv('http_proxy', 'http://127.0.0.1:1');
        vi.stubEnv('HTTP_PROXY', 'http://127.0.0.1:1');
        const response = await fetch(gateway.baseUrl + '/v1/messages', { method: 'POST', body: JSON.stringify(body) });
        expect(response.status).toBe(200);
        expect(received).toHaveLength(1);
        expect(received[0].path).toBe('http://synthetic-upstream.invalid/v1/messages');
        expect(received[0].text).toContain('⟦PHONE_1⟧');
        expect(received[0].text).not.toContain('010-1234-5678');
    });
    it('terminates an idle upstream stream without allowing direct fallback', async () => {
        const server = createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(': ping\n\n'); });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        cleanup.push(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
        const events: unknown[] = [];
        const gateway = await startPiiGateway({ upstream: `http://127.0.0.1:${(server.address() as { port: number }).port}`, timeoutMs: 100, onEvent: event => events.push(event) }); cleanup.push(gateway.close);
        const response = await fetch(gateway.baseUrl + '/v1/messages', { method: 'POST', body: JSON.stringify(body) });
        await expect(response.text()).rejects.toThrow();
        expect(events.filter(event => (event as { code: string }).code === 'upstream-failed')).toHaveLength(1);
    });

    it('accepts text, prior tool use and tool result arrays at the network boundary', async () => {
        const target = await upstream();
        const gateway = await startPiiGateway({ upstream: target.url }); cleanup.push(gateway.close);
        const request = { ...body, messages: [
            { role: 'assistant', content: [{ type: 'tool_use', id: 'test', name: 'Read', input: { path: '01012345678' } }] },
            { role: 'user', content: [{ type: 'text', text: '01012345678' }, { type: 'tool_result', tool_use_id: 'test', content: [{ type: 'text', text: '01012345678' }] }] },
        ] };
        const response = await fetch(gateway.baseUrl + '/v1/messages', { method: 'POST', body: JSON.stringify(request) });
        expect(response.status).toBe(200);
        expect(JSON.stringify(target.requests)).not.toContain('01012345678');
        expect(target.requests[0].body.messages[1].content[1].content[0].text).toBe('⟦PHONE_1⟧');
    });
    it('uses CONNECT for HTTPS and never exposes upstream credentials to an HTTP proxy', async () => {
        const seen: Array<{ method?: string; path?: string; headers: unknown }> = [];
        const proxy = createServer((req, res) => { seen.push({ method: req.method, path: req.url, headers: req.headers }); res.writeHead(502); res.end(); });
        proxy.on('connect', (req, socket) => { seen.push({ method: req.method, path: req.url, headers: req.headers }); socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n'); });
        await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve));
        cleanup.push(() => new Promise<void>(resolve => { proxy.close(() => resolve()); proxy.closeAllConnections(); }));
        vi.stubEnv('https_proxy', `http://127.0.0.1:${(proxy.address() as { port: number }).port}`);
        vi.stubEnv('no_proxy', ''); vi.stubEnv('NO_PROXY', '');
        const gateway = await startPiiGateway({ upstream: 'https://synthetic-upstream.invalid' }); cleanup.push(gateway.close);
        const response = await fetch(gateway.baseUrl + '/v1/messages', { method: 'POST', headers: { authorization: 'Bearer synthetic-secret' }, body: JSON.stringify(body) });
        expect(response.status).toBe(400);
        expect(seen).toEqual([{ method: 'CONNECT', path: 'synthetic-upstream.invalid:443', headers: expect.not.objectContaining({ authorization: expect.anything() }) }]);
        expect(JSON.stringify(seen)).not.toContain('synthetic-secret');
    });

});

describe('selected Claude OAuth custody (personal one-shot / protected session)', () => {
    it('sends only the selected bearer upstream, ignores the provider placeholder and refuses after expiry without forwarding', async () => {
        const seen: Array<{ authorization?: string; apiKey?: string | string[]; body: string }> = [];
        const server = createServer(async (req, res) => {
            let body = ''; for await (const chunk of req) body += chunk;
            seen.push({ authorization: req.headers.authorization, apiKey: req.headers['x-api-key'], body });
            res.setHeader('content-type', 'application/json'); res.end('{"content":[]}');
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const auth = { accessToken: 'sk-ant-oat01-synthetic-selected', expiresAt: Date.now() + 60_000 };
        const gateway = await startPiiGateway({ upstream: `http://127.0.0.1:${(server.address() as { port: number }).port}`, messagesAuth: auth });
        const expiresAt = auth.expiresAt; auth.accessToken = 'mutated';
        const send = () => fetch(gateway.baseUrl + '/v1/messages', { method: 'POST', headers: { authorization: 'Bearer local-placeholder', 'x-api-key': 'local-placeholder' },
            body: JSON.stringify({ model: 'test', max_tokens: 1, messages: [{ role: 'user', content: 'alice@example.com' }] }) });
        try {
            expect((await send()).status).toBe(200);
            expect(seen).toEqual([{ authorization: 'Bearer sk-ant-oat01-synthetic-selected', apiKey: undefined, body: expect.not.stringContaining('alice@example.com') }]);
            const clock = vi.spyOn(Date, 'now').mockReturnValue(expiresAt);
            try { expect((await send()).status).toBeGreaterThanOrEqual(400); expect(seen).toHaveLength(1); }
            finally { clock.mockRestore(); }
        } finally { await gateway.close(); await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }); }
    });
    it('refuses an expired or malformed selection and a responses-protocol mix-up at start', async () => {
        await expect(startPiiGateway({ upstream: 'http://127.0.0.1:9', messagesAuth: { accessToken: 'x', expiresAt: Date.now() - 1 } })).rejects.toThrow('pii-provider-auth');
        await expect(startPiiGateway({ upstream: 'http://127.0.0.1:9', messagesAuth: { accessToken: 'bad token', expiresAt: Date.now() + 60_000 } })).rejects.toThrow('pii-provider-auth');
        await expect(startPiiGateway({ upstream: 'http://127.0.0.1:9', protocol: 'responses', messagesAuth: { accessToken: 'x', expiresAt: Date.now() + 60_000 } })).rejects.toThrow('pii-provider-auth');
    });
});

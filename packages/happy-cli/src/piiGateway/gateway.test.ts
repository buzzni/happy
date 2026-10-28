import { afterEach, describe, expect, it } from 'vitest';
import { createServer, request as httpRequest } from 'node:http';
import { startPiiGateway } from './gateway';
import { PiiTable } from '../pii/table';
import { PiiSseTransformer } from './upstreamResponse';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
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

});

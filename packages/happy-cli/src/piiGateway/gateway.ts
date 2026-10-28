import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { PiiRequestMasker } from '../pii/request';
import { restoreResponse } from '../pii/restore';
import { PiiSseTransformer } from './upstreamResponse';

type ObjectValue = Record<string, unknown>;
const object = (value: unknown): value is ObjectValue => value !== null && typeof value === 'object' && !Array.isArray(value);
const requireValue = (condition: unknown): void => { if (!condition) throw new Error('pii-invalid-request'); };

const onlyKeys = (value: ObjectValue, keys: string[]) => requireValue(Object.keys(value).every(key => keys.includes(key)));

function cacheControl(value: unknown): void {
    if (value === undefined || value === null) return;
    requireValue(object(value));
    const item = value as ObjectValue;
    onlyKeys(item, ['type', 'ttl']);
    requireValue(item.type === 'ephemeral' && (item.ttl === undefined || item.ttl === '5m' || item.ttl === '1h'));
}

function blocks(value: unknown, media: () => void): unknown {
    if (typeof value === 'string') return value;
    requireValue(Array.isArray(value));
    return (value as unknown[]).map(block => {
        requireValue(object(block));
        const item = block as ObjectValue;
        const keys: Record<string, string[]> = {
            text: ['type', 'text', 'cache_control', 'citations'],
            tool_use: ['type', 'id', 'name', 'input', 'cache_control', 'caller'],
            tool_result: ['type', 'tool_use_id', 'content', 'is_error', 'cache_control'],
            thinking: ['type', 'thinking', 'signature'], redacted_thinking: ['type', 'data'],
        };
        if (typeof item.type === 'string' && keys[item.type]) {
            onlyKeys(item, keys[item.type]);
            cacheControl(item.cache_control);
        }
        if (item.citations !== undefined && item.citations !== null) requireValue(Array.isArray(item.citations) && item.citations.length === 0);
        if (item.caller !== undefined) {
            requireValue(object(item.caller));
            onlyKeys(item.caller as ObjectValue, ['type']);
            requireValue((item.caller as ObjectValue).type === 'direct');
        }
        if (item.is_error !== undefined) requireValue(typeof item.is_error === 'boolean');
        if (item.type === 'image' || item.type === 'document') { media(); return { type: 'text', text: `개인정보 보호 설정으로 이 ${item.type === 'image' ? '이미지' : '문서'}는 전송하지 않았어요` }; }
        if (item.type === 'text') { requireValue(typeof item.text === 'string'); return item; }
        if (item.type === 'tool_use') { requireValue(typeof item.name === 'string' && typeof item.id === 'string' && object(item.input)); return item; }
        if (item.type === 'tool_result') { requireValue(typeof item.tool_use_id === 'string'); return { ...item, content: blocks(item.content ?? [], media) }; }
        if (item.type === 'thinking') { requireValue(typeof item.thinking === 'string' && typeof item.signature === 'string'); return item; }
        if (item.type === 'redacted_thinking') { requireValue(typeof item.data === 'string'); return item; }
        throw new Error('pii-unknown-content');
    });
}

function requestBody(value: unknown): { body: ObjectValue; blockedMedia: number } {
    let blockedMedia = 0;
    const media = () => { blockedMedia++; };
    requireValue(object(value));
    const body = value as ObjectValue;
    onlyKeys(body, ['model', 'max_tokens', 'messages', 'system', 'stream', 'cache_control', 'container', 'inference_geo',
        'metadata', 'output_config', 'service_tier', 'stop_sequences', 'temperature', 'thinking', 'tool_choice', 'tools',
        'top_k', 'top_p', 'context_management']);
    cacheControl(body.cache_control);
    requireValue(typeof body.model === 'string' && Number.isSafeInteger(body.max_tokens) && Number(body.max_tokens) > 0 && Array.isArray(body.messages));
    requireValue(body.stream === undefined || typeof body.stream === 'boolean');
    const result: ObjectValue = { ...body, messages: (body.messages as unknown[]).map(message => {
        requireValue(object(message));
        const item = message as ObjectValue;
        onlyKeys(item, ['role', 'content']);
        requireValue(item.role === 'user' || item.role === 'assistant');
        return { ...item, content: blocks(item.content ?? [], media) };
    }) };
    if (body.system !== undefined) result.system = blocks(body.system, media);
    return { body: result, blockedMedia };
}

function blocked(response: ServerResponse, forwarded = false): void {
    if (response.headersSent) { response.destroy(); return; }
    response.writeHead(400, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    response.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: forwarded ? 'pii-gateway-upstream-failed' : 'pii-gateway-blocked: request was not forwarded' } }));
}

async function readBody(request: IncomingMessage, limit: number): Promise<unknown> {
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const raw of request) {
        const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
        bytes += chunk.length;
        if (bytes > limit) throw new Error('pii-request-capacity');
        chunks.push(chunk);
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
}

export interface PiiGatewayOptions {
    upstream: string;
    masker?: PiiRequestMasker;
    maxBodyBytes?: number;
    timeoutMs?: number;
    onEvent?: (event: { code: 'masked' | 'blocked' | 'upstream-failed'; newValues?: number; previouslyExposed?: boolean; blockedMedia?: number; counts?: Record<string, number> }) => void;
}

export async function startPiiGateway(options: PiiGatewayOptions): Promise<{ baseUrl: string; close: () => Promise<void> }> {
    const upstream = new URL(options.upstream);
    requireValue(['http:', 'https:'].includes(upstream.protocol) && !upstream.username && !upstream.password && !upstream.search && !upstream.hash);
    const token = randomBytes(32).toString('hex');
    const masker = options.masker ?? new PiiRequestMasker();
    const pending = new Set<AbortController>();
    const notify = (event: Parameters<NonNullable<PiiGatewayOptions['onEvent']>>[0]) => { try { options.onEvent?.(event); } catch { /* Never log callback exceptions or request data. */ } };
    const server = createServer(async (request, response) => {
        let forwarded = false;
        const controller = new AbortController();
        pending.add(controller);
        let failureNotified = false;
        const fail = () => {
            if (!failureNotified) { notify({ code: forwarded ? 'upstream-failed' : 'blocked' }); failureNotified = true; }
            if (!response.writableEnded) blocked(response, forwarded);
        };
        const timer = setTimeout(() => { controller.abort(); fail(); }, options.timeoutMs ?? 120_000);
        response.on('close', () => { controller.abort(); if (!request.complete) request.destroy(); });
        try {
            requireValue(request.method === 'POST' && request.url?.startsWith('/'));
            const url = new URL(request.url!, 'http://127.0.0.1');
            const supplied = url.pathname.split('/')[1] ?? '';
            requireValue(supplied.length === token.length && timingSafeEqual(Buffer.from(supplied), Buffer.from(token)));
            requireValue(url.pathname === `/${token}/v1/messages` && (url.search === '' || url.search === '?beta=true'));
            const body = requestBody(await readBody(request, options.maxBodyBytes ?? 32 * 1024 * 1024));
            const before = masker.table.counts;
            const masked = masker.mask(body.body);
            const counts = Object.fromEntries(Object.entries(masker.table.counts).map(([kind, count]) => [kind, count - (before[kind as keyof typeof before] ?? 0)]).filter(([, count]) => Number(count) > 0));
            requireValue(!controller.signal.aborted);
            const headers = new Headers({ 'content-type': 'application/json', 'accept-encoding': 'identity' });
            for (const [key, value] of Object.entries(request.headers)) {
                if (typeof value === 'string' && (/^(?:authorization|x-api-key|anthropic-version|anthropic-beta|user-agent|accept)$/.test(key) || key.startsWith('x-stainless-'))) headers.set(key, value);
            }
            const target = new URL(upstream.toString());
            target.pathname = target.pathname.replace(/\/$/, '') + '/v1/messages';
            target.search = url.search;
            masked.commitExposure();
            forwarded = true;
            const result = await fetch(target, { method: 'POST', headers, body: JSON.stringify(masked.body), signal: controller.signal, redirect: 'error' });
            notify({ code: 'masked', newValues: masked.newValues, previouslyExposed: masked.previouslyExposed, blockedMedia: body.blockedMedia, counts });
            const type = result.headers.get('content-type') ?? '';
            if (type.includes('text/event-stream') && result.body) {
                response.writeHead(result.status, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
                const decoder = new TextDecoder('utf-8', { fatal: true });
                const transform = new PiiSseTransformer(masker.table);
                const reader = result.body.getReader();
                try {
                    for (;;) {
                        const chunk = await reader.read();
                        if (chunk.done) break;
                        if (!response.write(transform.push(decoder.decode(chunk.value, { stream: true })))) await once(response, 'drain', { signal: controller.signal });
                    }
                    response.end(transform.push(decoder.decode()) + transform.finish());
                } finally { reader.releaseLock(); }
            } else {
                const json = await result.json();
                const restored = object(json) && Array.isArray(json.content) ? restoreResponse({ ...json, content: json.content }, masker.table) : json;
                response.writeHead(result.status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
                response.end(JSON.stringify(restored));
            }
        } catch {
            fail();
        } finally { clearTimeout(timer); pending.delete(controller); }
    });
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); }); });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('pii-listen-failed');
    return { baseUrl: `http://127.0.0.1:${address.port}/${token}`, close: () => new Promise<void>(resolve => {
        for (const controller of pending) controller.abort();
        server.close(() => resolve()); server.closeAllConnections();
    }) };
}

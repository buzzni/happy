import axios from 'axios';
import { maskResponsesRequest, restoreResponses, ResponsesSseTransformer } from './responses';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { performance } from 'node:perf_hooks';
import { PiiRequestMasker } from '../pii/request';
import { restoreResponse } from '../pii/restore';
import { upstreamTransport } from './upstreamTransport';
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
        if (typeof item.type === 'string' && Object.hasOwn(keys, item.type)) {
            onlyKeys(item, keys[item.type as string]);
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
    protocol?: 'messages' | 'responses';
    /** Selected runner identity; never populated from incoming HTTP headers. */
    responsesAuth?: { route?: 'codex-chatgpt'; accessToken: string; accountId: string; expiresAt: number };
    /** Selected Claude OAuth for the messages protocol; the provider only holds a local placeholder. Never from HTTP headers. */
    messagesAuth?: { accessToken: string; expiresAt: number };
    /** Capture the host route before provider-only proxy overrides. Never mutate process.env. */
    transportEnvironment?: NodeJS.ProcessEnv;
    masker?: PiiRequestMasker;
    /** Local durable owner; called after conservative exposure commit, before any upstream connection. */
    persistBeforeForward?: () => Promise<void>;
    maxBodyBytes?: number;
    timeoutMs?: number;
    onEvent?: (event: { code: 'masked' | 'blocked' | 'upstream-failed'; newValues?: number; previouslyExposed?: boolean; blockedMedia?: number; counts?: Record<string, number> }) => void;
}

export async function startPiiGateway(options: PiiGatewayOptions): Promise<{ baseUrl: string; revoke: () => void; close: () => Promise<void> }> {
    const upstream = new URL(options.upstream);
    const responses = options.protocol === 'responses';
    const responsesAuth = options.responsesAuth ? { ...options.responsesAuth } : undefined;
    if (responsesAuth && (!responses || !/^[\x21-\x7e]{1,16384}$/.test(responsesAuth.accessToken)
        || !/^[\x21-\x7e]{1,256}$/.test(responsesAuth.accountId) || !Number.isFinite(responsesAuth.expiresAt)
        || responsesAuth.expiresAt <= Date.now())) throw new Error('pii-provider-auth');
    const messagesAuth = options.messagesAuth ? { ...options.messagesAuth } : undefined;
    if (messagesAuth && (responses || !/^[\x21-\x7e]{1,16384}$/.test(messagesAuth.accessToken)
        || !Number.isFinite(messagesAuth.expiresAt) || messagesAuth.expiresAt <= Date.now())) throw new Error('pii-provider-auth');
    const endpoint = responses ? '/responses' : '/v1/messages';
    const transportEnvironment = { ...(options.transportEnvironment ?? process.env) };
    requireValue(['http:', 'https:'].includes(upstream.protocol) && !upstream.username && !upstream.password && !upstream.search && !upstream.hash);
    const token = randomBytes(32).toString('hex');
    const masker = options.masker ?? new PiiRequestMasker();
    const pending = new Set<AbortController>();
    let stateUnavailable = false;
    let stateTail: Promise<unknown> = Promise.resolve();
    const serializeState = <T>(work: () => Promise<T>): Promise<T> => {
        const next = stateTail.then(work);
        stateTail = next.catch(() => {});
        return next;
    };
    const notify = (event: Parameters<NonNullable<PiiGatewayOptions['onEvent']>>[0]) => { try { options.onEvent?.(event); } catch { /* Never log callback exceptions or request data. */ } };
    const server = createServer(async (request, response) => {
        let forwarded = false;
        let transport: Awaited<ReturnType<typeof upstreamTransport>> | undefined;
        const deadline = performance.now() + (options.timeoutMs ?? 120_000);
        const controller = new AbortController();
        pending.add(controller);
        let failureNotified = false;
        let idleTimer: ReturnType<typeof setTimeout> | undefined;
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
            requireValue(url.pathname === `/${token}${endpoint}` && (url.search === '' || (!responses && url.search === '?beta=true')));
            const rawBody = await readBody(request, options.maxBodyBytes ?? 32 * 1024 * 1024);
            const body = responses ? { body: rawBody, blockedMedia: 0 } : requestBody(rawBody);
            const { masked, counts } = await serializeState(async () => {
                requireValue(!stateUnavailable && !controller.signal.aborted && performance.now() < deadline);
                const before = masker.table.counts;
                const masked = responses ? maskResponsesRequest(body.body, masker) : masker.mask(body.body);
                const counts = Object.fromEntries(Object.entries(masker.table.counts).map(([kind, count]) => [kind, count - (before[kind as keyof typeof before] ?? 0)]).filter(([, count]) => Number(count) > 0));
                // Persist exposure before sending. A crash/cancellation can over-report exposure,
                // but can never lose mappings for bytes already sent to the provider.
                masked.commitExposure();
                try { await options.persistBeforeForward?.(); }
                catch { stateUnavailable = true; throw new Error('pii-protection-unavailable'); }
                return { masked, counts };
            });
            requireValue(!stateUnavailable && !controller.signal.aborted && performance.now() < deadline);
            const headers = new Headers({ 'content-type': 'application/json', 'accept-encoding': 'identity' });
            for (const [key, value] of Object.entries(request.headers)) {
                if (typeof value === 'string' && (/^(?:authorization|x-api-key|anthropic-version|anthropic-beta|user-agent|accept)$/.test(key) || key.startsWith('x-stainless-'))) headers.set(key, value);
            }
            if (messagesAuth) {
                requireValue(messagesAuth.expiresAt > Date.now()); // Expiry is refused, never refreshed.
                headers.set('authorization', `Bearer ${messagesAuth.accessToken}`);
                headers.delete('x-api-key');
            }
            if (responsesAuth) {
                requireValue(responsesAuth.expiresAt > Date.now());
                headers.set('authorization', `Bearer ${responsesAuth.accessToken}`);
                headers.set('chatgpt-account-id', responsesAuth.accountId);
                headers.delete('x-api-key');
                if (responsesAuth.route === 'codex-chatgpt') {
                    headers.set('originator', 'happy-codex');
                    const version = request.headers.version;
                    if (typeof version === 'string' && /^\d{1,3}\.\d{1,3}\.\d{1,4}(?:[-+][a-zA-Z0-9.-]{1,64})?$/.test(version)) headers.set('version', version);
                }
            }
            const target = new URL(upstream.toString());
            target.pathname = target.pathname.replace(/\/$/, '') + endpoint;
            target.search = url.search;
            transport = await upstreamTransport(target, controller.signal, transportEnvironment);
            requireValue(!controller.signal.aborted && performance.now() < deadline);
            requireValue(!stateUnavailable);
            forwarded = true;
            const result = await axios.post(target.toString(), JSON.stringify(masked.body), {
                ...transport.config, headers: Object.fromEntries(headers.entries()), signal: controller.signal, maxRedirects: 0,
                responseType: 'stream', validateStatus: () => true,
            });
            clearTimeout(timer);
            const resetIdle = () => { clearTimeout(idleTimer); idleTimer = setTimeout(() => { controller.abort(); fail(); }, options.timeoutMs ?? 120_000); };
            resetIdle();
            notify({ code: 'masked', newValues: masked.newValues, previouslyExposed: masked.previouslyExposed, blockedMedia: body.blockedMedia, counts });
            const type = String(result.headers['content-type'] ?? '');
            const responseHeaders: Record<string, string> = { 'content-type': type || 'application/octet-stream', 'cache-control': 'no-store' };
            for (const [key, value] of Object.entries(result.headers)) {
                if (typeof value === 'string' && /^(?:retry-after|request-id|anthropic-ratelimit-[a-z0-9-]+)$/.test(key)) responseHeaders[key] = value;
            }
            if (type.includes('text/event-stream')) {
                response.writeHead(result.status, responseHeaders);
                const decoder = new TextDecoder('utf-8', { fatal: true });
                const transform = responses ? new ResponsesSseTransformer(masker.table) : new PiiSseTransformer(masker.table);
                for await (const chunk of result.data) {
                    resetIdle();
                    if (!response.write(transform.push(decoder.decode(chunk, { stream: true })))) await once(response, 'drain', { signal: controller.signal });
                }
                response.end(transform.push(decoder.decode()) + transform.finish());
            } else {
                const chunks: Buffer[] = [];
                let bytes = 0;
                for await (const chunk of result.data) {
                    resetIdle();
                    bytes += chunk.length;
                    requireValue(bytes <= (options.maxBodyBytes ?? 32 * 1024 * 1024));
                    chunks.push(chunk);
                }
                const raw = Buffer.concat(chunks);
                let output: string | Buffer = raw;
                if (type.includes('application/json')) {
                    const json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
                    output = JSON.stringify(responses ? restoreResponses(json, masker.table) : object(json) && Array.isArray(json.content) ? restoreResponse({ ...json, content: json.content }, masker.table) : json);
                }
                response.writeHead(result.status, responseHeaders);
                response.end(output);
            }
        } catch {
            fail();
        } finally { clearTimeout(timer); clearTimeout(idleTimer); transport?.close(); pending.delete(controller); }
    });
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); }); });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('pii-listen-failed');
    const revoke = () => {
        stateUnavailable = true;
        for (const controller of pending) controller.abort();
    };
    return { baseUrl: `http://127.0.0.1:${address.port}/${token}`, revoke, close: () => new Promise<void>(resolve => {
        revoke();
        server.close(() => resolve()); server.closeAllConnections();
    }) };
}

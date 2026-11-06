import { createHmac, randomBytes } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import { startPiiSession } from './session';

type Options = Parameters<typeof startPiiSession>[0] & { environment: NodeJS.ProcessEnv;
    oauth?: { route?: 'codex-chatgpt'; subject?: string; accessToken: string; accountId: string; expiresAt: number } };
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/** Explicit host masking, not OS isolation. The runner owns this object's lifetime.
 * Selected API-key or OAuth Responses; unsupported WebSocket transport never falls back.
 */
export async function startCodexHostExecution(options: Options) {
    const original = { ...options.environment };
    if (options.oauth) {
        if ((options.oauth.route !== undefined && options.oauth.route !== 'codex-chatgpt')
            || (options.oauth.route === 'codex-chatgpt' && !/^[\x21-\x7e]{1,256}$/.test(options.oauth.subject ?? ''))) throw new Error('pii-provider-route');
        if (!/^[\x21-\x7e]{1,16384}$/.test(options.oauth.accessToken) || !/^[\x21-\x7e]{1,256}$/.test(options.oauth.accountId)
            || !Number.isFinite(options.oauth.expiresAt) || options.oauth.expiresAt <= Date.now()) throw new Error('pii-provider-auth');
        original.OPENAI_API_KEY = randomBytes(32).toString('hex');
        original.CODEX_ACCESS_TOKEN = '';
    } else if (!original.OPENAI_API_KEY?.trim()) throw new Error('pii-provider-auth');
    for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY']) {
        const entries = Object.entries(original).filter(([key, value]) => key.toUpperCase() === name && value !== undefined);
        if (new Set(entries.map(([, value]) => value)).size > 1) throw new Error('pii-provider-environment');
        for (const [key] of entries) delete original[key];
        if (entries.length) original[name] = original[name.toLowerCase()] = entries[0][1];
    }
    const gateway = await startPiiSession({ ...options, gateway: { ...options.gateway,
        ...(options.oauth?.route === 'codex-chatgpt' ? { upstream: 'https://chatgpt.com/backend-api/codex' } : {}), protocol: 'responses', responsesAuth: options.oauth, transportEnvironment: original } });
    // Codex validates the saved provider before applying thread/resume overrides.
    // Keep its private namespace stable across process restarts and token renewal.
    let provider: string;
    try {
        const namespace = await options.store.providerNamespace(options.providerId, options.sessionId);
        // Token renewal preserves the identity; another account/route cannot resume its provider.
        provider = `saycode_pii_${options.oauth ? createHmac('sha256', Buffer.from(namespace, 'hex'))
            .update(JSON.stringify(['oauth-provider-v1', options.oauth.route ?? 'responses-api', options.oauth.accountId, options.oauth.subject ?? ''])).digest('hex') : namespace}`;
    }
    catch { await gateway.close(); throw new Error('pii-protection-unavailable'); }
    const config: Readonly<Record<string, string | boolean | number>> = Object.freeze({
        model_provider: provider,
        [`model_providers.${provider}.name`]: 'Saycode host masking',
        [`model_providers.${provider}.base_url`]: gateway.baseUrl,
        [`model_providers.${provider}.env_key`]: 'OPENAI_API_KEY',
        [`model_providers.${provider}.requires_openai_auth`]: false,
        [`model_providers.${provider}.wire_api`]: 'responses',
        [`model_providers.${provider}.supports_websockets`]: false,
        [`model_providers.${provider}.request_max_retries`]: 0,
        [`model_providers.${provider}.stream_max_retries`]: 0,
        'otel.exporter': 'none', 'otel.trace_exporter': 'none',
    });
    const bypass = [original.NO_PROXY, '127.0.0.1', 'localhost'].filter(Boolean).join(',');
    const environment: Readonly<NodeJS.ProcessEnv> = Object.freeze({ ...original, NO_PROXY: bypass, no_proxy: bypass });
    const args = Object.freeze(Object.entries(config).flatMap(([key, value]) => ['-c', `${key}=${JSON.stringify(value)}`]));
    const children = new Set<ChildProcess>();
    let closed = false, closing: Promise<boolean> | undefined;
    const assertOpen = () => { if (closed) throw new Error('pii-execution-unavailable'); };
    return {
        mode: 'host-masking' as const, environment, args,
        assertOpen,
        track(child: ChildProcess) {
            assertOpen(); children.add(child);
            child.once('exit', () => children.delete(child));
            child.once('error', () => { if (!child.pid) children.delete(child); });
        },
        request(method: string, params: unknown): unknown {
            assertOpen();
            // These APIs can replace the pinned provider or credentials after launch.
            if (/^(config\/.*(?:write|Write)|account\/login|account\/logout)/.test(method)) throw new Error('pii-provider-route');
            if (!['thread/start', 'thread/resume', 'thread/fork'].includes(method)) return params;
            if (!object(params) || (params.profile != null) || (params.modelProvider != null && params.modelProvider !== provider)) throw new Error('pii-provider-route');
            if (params.config != null && !object(params.config)) throw new Error('pii-provider-route');
            const supplied = object(params.config) ? params.config : {};
            for (const key of Object.keys(supplied)) {
                if (/^(model_provider|model_providers|profile|profiles|otel)(\.|$)/.test(key)) throw new Error('pii-provider-route');
            }
            return { ...params, modelProvider: provider, profile: null, config: { ...supplied, ...config } };
        },
        close(): Promise<boolean> {
            if (closing) return closing;
            closed = true;
            closing = (async () => {
                const stopped = await Promise.all([...children].map(child => new Promise<boolean>(resolve => {
                    if (child.exitCode !== null || child.signalCode !== null) { resolve(true); return; }
                    const exited = () => { clearTimeout(timer); resolve(true); };
                    const timer = setTimeout(() => { child.removeListener('exit', exited); resolve(false); }, 5000);
                    child.once('exit', exited);
                    try { child.kill(); } catch { /* Keep the gateway until child exit is proven. */ }
                })));
                if (stopped.some(value => !value)) return false;
                await gateway.close(); return true;
            })();
            return closing;
        },
    };
}
export type CodexHostExecution = Awaited<ReturnType<typeof startCodexHostExecution>>;

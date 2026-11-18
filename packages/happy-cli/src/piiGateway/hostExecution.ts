import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import type { Options as SdkOptions, SDKUserMessage, SpawnOptions, query } from '@anthropic-ai/claude-agent-sdk';
import { createProtectedQuery, PII_PROVIDER_AUTH_KEYS, PII_PROVIDER_TELEMETRY_ENV } from './providerQuery';
import { startPiiSession } from './session';

type SelectedOAuth = { accessToken: string; expiresAt: number };
type Options = Parameters<typeof startPiiSession>[0] & { environment: NodeJS.ProcessEnv;
    /** Selected OAuth kept in gateway custody; the provider receives only a local placeholder. */
    selectedOAuth?: SelectedOAuth };
const credentials = new Set(['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']);
const reserved = new Set<string>(PII_PROVIDER_AUTH_KEYS);

/** A daemon-proven personal login carried to a protected child: the trusted wrapper keeps it in gateway custody.
 * Only the daemon writes the personal source and its expiry (`HAPPY_AI_AUTH_*` never comes from a request).
 */
export function piiPersonalCredential(env: NodeJS.ProcessEnv): SelectedOAuth | undefined {
    if (env.HAPPY_AI_AUTH_SOURCE !== 'personal-subscription') return undefined;
    const accessToken = env.CLAUDE_CODE_OAUTH_TOKEN, expiry = env.HAPPY_AI_AUTH_PERSONAL_EXPIRES_AT;
    if (!accessToken || !expiry || !/^\d{1,16}$/.test(expiry)) throw new Error('pii-provider-auth');
    return { accessToken, expiresAt: Number(expiry) };
}

/** Explicit masking-only composition. No OS isolation or daemon admission proof.
 * Native tools keep their normal host permissions and can make direct network requests.
 */
export async function startPiiHostExecution(options: Options) {
    const original = { ...options.environment };
    for (const [key, value] of Object.entries(original)) {
        const upper = key.toUpperCase();
        if (value && reserved.has(upper) && upper !== 'ANTHROPIC_BASE_URL' && !credentials.has(upper)) throw new Error('pii-provider-environment');
    }
    for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY']) {
        const matches = Object.entries(original).filter(([key, value]) => key.toUpperCase() === name && value !== undefined);
        if (new Set(matches.map(([, value]) => value)).size > 1) throw new Error('pii-provider-environment');
        for (const [key] of matches) delete original[key];
        if (matches.length) original[name] = original[name.toLowerCase()] = matches[0][1];
    }
    if (options.selectedOAuth) for (const key of credentials) delete original[key];
    const session = await startPiiSession({ ...options, gateway: { ...options.gateway, transportEnvironment: original,
        ...(options.selectedOAuth ? { messagesAuth: options.selectedOAuth } : {}) } });
    const source = { ...original };
    for (const key of Object.keys(source)) if (reserved.has(key.toUpperCase()) || key.toUpperCase() in PII_PROVIDER_TELEMETRY_ENV) delete source[key];
    const bypass = [original.NO_PROXY, '127.0.0.1', 'localhost'].filter(Boolean).join(',');
    const selected = Object.fromEntries([...credentials].map(key => [key, original[key] ?? '']));
    if (options.selectedOAuth) selected.CLAUDE_CODE_OAUTH_TOKEN = 'pii-local-' + randomBytes(24).toString('hex');
    const providerEnvironment: Readonly<NodeJS.ProcessEnv> = Object.freeze({ ...source, ...selected, ...PII_PROVIDER_TELEMETRY_ENV,
        NO_PROXY: bypass, no_proxy: bypass, ANTHROPIC_BASE_URL: session.baseUrl, CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', DISABLE_AUTOUPDATER: '1' });
    const pinned = new Set([...reserved, ...Object.keys(PII_PROVIDER_TELEMETRY_ENV), 'CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST',
        'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'DISABLE_TELEMETRY', 'DISABLE_ERROR_REPORTING', 'DISABLE_AUTOUPDATER']);
    const lifetime = new AbortController();
    const children = new Set<ChildProcess>();
    let closing: Promise<boolean> | undefined;
    const close = (): Promise<boolean> => {
        if (closing) return closing;
        lifetime.abort();
        session.revoke(); // Refuse new model traffic even if a child cannot be proven stopped.
        closing = (async () => {
            const stopped = await Promise.all([...children].map(child => new Promise<boolean>(resolve => {
                if (child.exitCode !== null || child.signalCode !== null) { resolve(true); return; }
                const exited = () => { clearTimeout(timer); resolve(true); };
                const timer = setTimeout(() => { child.removeListener('exit', exited); resolve(false); }, 5000);
                child.once('exit', exited);
                try { child.kill(); } catch { /* Require exit evidence before freeing the route. */ }
            })));
            if (stopped.some(value => !value)) return false;
            await session.close(); return true;
        })();
        return closing;
    };
    const guardSpawn = <T>(launch: (input: SpawnOptions) => T) => (input: SpawnOptions): T => {
        if (lifetime.signal.aborted || input.signal.aborted) throw new Error('pii-execution-unavailable');
        const snapshot = { ...input, args: [...input.args], env: { ...input.env } };
        for (const key of pinned) if ((snapshot.env[key] ?? '') !== (providerEnvironment[key] ?? '')) throw new Error('pii-provider-environment');
        for (const key of Object.keys(snapshot.env)) if (pinned.has(key.toUpperCase()) && key !== key.toUpperCase()) throw new Error('pii-provider-environment');
        for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY']) {
            for (const key of [name, name.toLowerCase()]) {
                if (snapshot.env[key] !== providerEnvironment[key]) throw new Error('pii-provider-environment');
            }
            if (Object.keys(snapshot.env).some(key => key.toUpperCase() === name && key !== name && key !== name.toLowerCase())) throw new Error('pii-provider-environment');
        }
        const child = launch(snapshot);
        if (child && typeof child === 'object' && 'once' in child && 'kill' in child && 'exitCode' in child) {
            const tracked = child as unknown as ChildProcess;
            children.add(tracked);
            tracked.once('exit', () => children.delete(tracked));
            tracked.once('error', () => { if (!tracked.pid) children.delete(tracked); });
        }
        return child;
    };
    return { mode: 'host-masking' as const, providerEnvironment, close,
        query: (create: typeof query, params: { prompt: string | AsyncIterable<SDKUserMessage>; options: SdkOptions }) =>
            createProtectedQuery(create, params, { environment: providerEnvironment,
                // Preserve native tools and file-based permission policy. The shared query
                // verifies the effective model route before every input.
                options: {}, guardSpawn, isClosed: () => lifetime.signal.aborted, signal: lifetime.signal, hostControls: true }),
    };
}

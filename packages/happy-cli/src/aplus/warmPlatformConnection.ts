/**
 * aplus-dev-studio specs/agent-app-session-prewarm P3 (B2) — the Studio connection a warm app session's turn uses.
 *
 * A warm session waits minutes for its one turn; by then the connection of its startup `/mcp-config` fetch is gone
 * (fetch's idle keep-alive is about 4s) and the turn's fetch paid DNS + TCP + TLS again — 0.1-0.3s on a Fly machine,
 * against a 35-50ms route. This keeps a connection to the config URL's origin open while the session waits and serves
 * the turn's fetch over it.
 *
 * It is the `undici` package's own `fetch` with its own `Agent`, so the turn fetch behaves as the global fetch does
 * (status at headers, abort, redirects and their credential rules) with no mix of undici versions. While waiting, a
 * `GET /healthz` every interval keeps the connection alive (well inside the 300s load balancer idle timeout): one at a
 * time, each bounded, its body discarded. The first fetch ends the waiting and cancels a ping still out, so the turn
 * never queues behind one; `close` ends everything. Nothing here fails the session or keeps the process alive.
 */
import { Agent, fetch as undiciFetch } from 'undici';
import { fetchWithinOrigin } from './originBoundFetch';

export type WarmPlatformFetch = (url: string, init: NonNullable<Parameters<typeof fetch>[1]>) => Promise<Response>;

/** Well inside the front load balancer's 300s idle timeout. */
export const WARM_PLATFORM_PING_INTERVAL_MS = 60_000;
export const WARM_PLATFORM_PING_TIMEOUT_MS = 5_000;
/** Longer than a warm session waits (10 minutes); the server's own idle timeout still applies. */
const KEEP_ALIVE_MS = 10 * 60 * 1000;

const PROXY_ENV = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'NODE_USE_ENV_PROXY'];

/**
 * Whether the warm connection may stand in for the global fetch: only where that one goes straight to the origin
 * too. With a proxy configured, or a global dispatcher someone installed, the global path is kept as it is.
 */
export function warmPlatformConnectionApplies(env: NodeJS.ProcessEnv, globalDispatcher: unknown): boolean {
    if (PROXY_ENV.some((name) => env[name])) return false;
    if (globalDispatcher === undefined) return true;
    return (globalDispatcher as { constructor?: { name?: string } }).constructor?.name === 'Agent';
}

export function createWarmPlatformConnection(input: {
    configUrl: string;
    intervalMs?: number;
    pingTimeoutMs?: number;
    onPingFailure?: (error: unknown) => void;
}): { fetch: WarmPlatformFetch; close: () => Promise<void> } | null {
    let health: string;
    try {
        const origin = new URL(new URL(input.configUrl).origin);
        if (origin.protocol !== 'https:' && origin.protocol !== 'http:') return null;
        health = new URL('/healthz', origin).toString();
    } catch {
        return null;
    }
    const agent = new Agent({ keepAliveTimeout: KEEP_ALIVE_MS, keepAliveMaxTimeout: KEEP_ALIVE_MS });

    let waiting = true;
    let ping: AbortController | null = null;
    const sendPing = () => {
        if (!waiting || ping) return;
        const controller = new AbortController();
        ping = controller;
        undiciFetch(health, {
            dispatcher: agent,
            redirect: 'manual',
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(input.pingTimeoutMs ?? WARM_PLATFORM_PING_TIMEOUT_MS)]),
        })
            .then((response) => response.body?.cancel())
            .catch((error: unknown) => { if (!controller.signal.aborted) input.onPingFailure?.(error); })
            .finally(() => { if (ping === controller) ping = null; });
    };
    const stopWaiting = () => {
        waiting = false;
        clearInterval(timer);
        ping?.abort();
        ping = null;
    };
    sendPing();
    const timer = setInterval(sendPing, input.intervalMs ?? WARM_PLATFORM_PING_INTERVAL_MS);
    timer.unref();

    return {
        // Its requests carry credentials: redirects are followed only within the origin (originBoundFetch.ts).
        fetch: (url, init) => {
            stopWaiting();
            return fetchWithinOrigin((target, request) => undiciFetch(target, { ...(request as object), dispatcher: agent }) as unknown as Promise<Response>, url, init);
        },
        close: async () => {
            stopWaiting();
            await agent.destroy().catch(() => undefined);
        },
    };
}

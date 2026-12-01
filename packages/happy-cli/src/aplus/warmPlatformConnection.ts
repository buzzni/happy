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
 *
 * `undici` is loaded only here, when a warm connection is made: on load it installs its own Agent as the process's
 * global dispatcher if none is there yet, which would move every other fetch of the CLI onto it. Loaded after
 * Node's default exists (below), it leaves that one in place.
 */
import { fetchWithinOrigin } from './originBoundFetch';

export type WarmPlatformFetch = (url: string, init: NonNullable<Parameters<typeof fetch>[1]>) => Promise<Response>;

/** Well inside the front load balancer's 300s idle timeout. */
export const WARM_PLATFORM_PING_INTERVAL_MS = 60_000;
export const WARM_PLATFORM_PING_TIMEOUT_MS = 5_000;
/** Longer than a warm session waits (10 minutes); the server's own idle timeout still applies. */
const KEEP_ALIVE_MS = 10 * 60 * 1000;

const PROXY_ENV = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'NODE_USE_ENV_PROXY'];
const GLOBAL_DISPATCHER = Symbol.for('undici.globalDispatcher.1');

/**
 * Node's own default dispatcher, when this module can prove it is: none was installed when it loaded (it loads on the
 * CLI's synchronous startup path, before any fetch), so the one Node installs for the first fetch — made here with a
 * `data:` URL that touches no network — is Node's. Anything already there could be anyone's; then this is null.
 */
const nodeDefaultDispatcher: unknown = (() => {
    const registry = globalThis as Record<symbol, unknown>;
    if (registry[GLOBAL_DISPATCHER] !== undefined) return null;
    try {
        void fetch('data:,').catch(() => undefined);
    } catch {
        return null;
    }
    return registry[GLOBAL_DISPATCHER] ?? null;
})();

/**
 * Whether the warm connection may stand in for the global fetch: only where that one goes straight to the origin
 * too — no proxy environment, and the global dispatcher still Node's untouched default. A configured Agent
 * (corporate CA, client certificate, routing) is an Agent as well, so only that identity counts.
 */
export function warmPlatformConnectionApplies(env: NodeJS.ProcessEnv): boolean {
    if (PROXY_ENV.some((name) => env[name])) return false;
    return nodeDefaultDispatcher !== null && (globalThis as Record<symbol, unknown>)[GLOBAL_DISPATCHER] === nodeDefaultDispatcher;
}

export async function createWarmPlatformConnection(input: {
    configUrl: string;
    /**
     * Whether the warm path may still stand in for the global fetch (`warmPlatformConnectionApplies`). Asked again
     * once undici has loaded and before every request: the global dispatcher can change in between.
     */
    applies: () => boolean;
    /** Why the warm path is not, or no longer, used. Never thrown: the global path serves instead. */
    log?: (message: string) => void;
    /** How undici is loaded; a test replaces it. */
    loadUndici?: () => Promise<typeof import('undici')>;
    intervalMs?: number;
    pingTimeoutMs?: number;
    onPingFailure?: (error: unknown) => void;
}): Promise<{ fetch: WarmPlatformFetch; close: () => Promise<void> } | null> {
    let health: string;
    try {
        const origin = new URL(new URL(input.configUrl).origin);
        if (origin.protocol !== 'https:' && origin.protocol !== 'http:') return null;
        health = new URL('/healthz', origin).toString();
    } catch {
        return null;
    }
    let undiciFetch: typeof import('undici').fetch;
    let agent: import('undici').Agent;
    try {
        const undici = await (input.loadUndici ?? (() => import('undici')))();
        undiciFetch = undici.fetch;
        agent = new undici.Agent({ keepAliveTimeout: KEEP_ALIVE_MS, keepAliveMaxTimeout: KEEP_ALIVE_MS });
    } catch (error) {
        input.log?.(`[app-warm] Studio keep-alive unavailable: ${error instanceof Error ? error.message : 'unknown'}`);
        return null;
    }
    if (!input.applies()) {
        await agent.destroy().catch(() => undefined);
        input.log?.('[app-warm] Studio keep-alive not used: the global dispatcher changed while undici loaded');
        return null;
    }

    let waiting = true;
    let released = false;
    let ping: AbortController | null = null;
    let timer: ReturnType<typeof setInterval> | undefined;
    const stopWaiting = () => {
        waiting = false;
        clearInterval(timer);
        ping?.abort();
        ping = null;
    };
    /** Gives the warm path up for good once the check no longer holds; the global path serves from then on. */
    const stillWarm = () => {
        if (released) return false;
        if (input.applies()) return true;
        released = true;
        stopWaiting();
        void agent.destroy().catch(() => undefined);
        input.log?.('[app-warm] Studio keep-alive dropped: the global dispatcher changed, the global path serves');
        return false;
    };
    const sendPing = () => {
        if (!waiting || ping || !stillWarm()) return;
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
    sendPing();
    timer = setInterval(sendPing, input.intervalMs ?? WARM_PLATFORM_PING_INTERVAL_MS);
    timer.unref();

    return {
        // Its requests carry credentials: redirects are followed only within the origin (originBoundFetch.ts).
        // Each hop of a redirect is a request of its own: the check is asked again right before it is sent, and once it
        // no longer holds that hop and the rest go by the global path (still bound to the origin).
        fetch: (url, init) => {
            stopWaiting();
            return fetchWithinOrigin((target, request) => (stillWarm()
                ? undiciFetch(target, { ...(request as object), dispatcher: agent }) as unknown as Promise<Response>
                : fetch(target, request)), url, init);
        },
        close: async () => {
            stopWaiting();
            if (!released) await agent.destroy().catch(() => undefined);
        },
    };
}

/**
 * aplus-dev-studio specs/agent-app-session-prewarm P3 (B2) — keeps a warm app session's Studio connection alive.
 *
 * A warm session waits minutes for its one turn; by then the connection of its startup `/mcp-config` fetch is gone
 * (the global fetch keeps an idle connection about 4s) and the turn's fetch paid DNS + TCP + TLS again — 0.1-0.3s on a
 * Fly machine, against a 35-50ms route. While the session waits, a `GET /healthz` to the config URL's origin every 3s,
 * through the global fetch itself, keeps that connection open, and the turn's fetch — the same global fetch — reuses
 * it. Being the global fetch, it follows whatever proxy or dispatcher the process uses.
 *
 * A ping carries no credentials, runs one at a time with a short deadline, and its body is discarded. Nothing here
 * fails or holds up the session: a failed ping is reported and the next one tries again, and a ping still out never
 * holds the turn's fetch (which takes another connection). The timer does not keep the process alive, but a ping
 * still out holds its socket, and so the process: `stop()` aborts it at once, so the runner calls it before any other
 * cleanup; a process that never calls it exits by the ping deadline (2s) at the latest.
 */

/** Inside the global fetch's ~4s idle keep-alive. About 20 requests a minute per waiting warm session. */
export const STUDIO_KEEP_ALIVE_INTERVAL_MS = 3_000;
export const STUDIO_KEEP_ALIVE_PING_TIMEOUT_MS = 2_000;

export function startStudioKeepAlive(input: {
    configUrl: string;
    intervalMs?: number;
    pingTimeoutMs?: number;
    onPingFailure?: (error: unknown) => void;
}): { stop: () => void } | null {
    let health: string;
    try {
        const origin = new URL(new URL(input.configUrl).origin);
        if (origin.protocol !== 'https:' && origin.protocol !== 'http:') return null;
        health = new URL('/healthz', origin).toString();
    } catch {
        return null;
    }

    let stopped = false;
    let ping: AbortController | null = null;
    const sendPing = () => {
        if (stopped || ping) return;
        const controller = new AbortController();
        ping = controller;
        fetch(health, {
            redirect: 'manual',
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(input.pingTimeoutMs ?? STUDIO_KEEP_ALIVE_PING_TIMEOUT_MS)]),
        })
            .then(async response => {
                // Cancelling a partially received health check closes the connection.
                const reader = response.body?.getReader();
                if (!reader) return;
                try {
                    while (!(await reader.read()).done) { /* discard each chunk within the ping deadline */ }
                } finally {
                    reader.releaseLock();
                }
            })
            .catch((error: unknown) => { if (!controller.signal.aborted) input.onPingFailure?.(error); })
            .finally(() => { if (ping === controller) ping = null; });
    };
    sendPing();
    const timer = setInterval(sendPing, input.intervalMs ?? STUDIO_KEEP_ALIVE_INTERVAL_MS);
    timer.unref();

    return {
        stop: () => {
            stopped = true;
            clearInterval(timer);
            ping?.abort();
            ping = null;
        },
    };
}

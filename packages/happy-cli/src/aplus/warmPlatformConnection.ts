/**
 * aplus-dev-studio specs/agent-app-session-prewarm P3 (B2) — the Studio connection a warm app session's turn uses.
 *
 * A warm session waits minutes for its one turn; by then the connection of its startup `/mcp-config` fetch is gone
 * (fetch's idle keep-alive is about 4s) and the turn's fetch paid DNS + TCP + TLS again — 0.1-0.3s on a Fly machine,
 * against a 35-50ms route. This keeps one kept-alive connection to the config URL's origin open while the session
 * waits, with a cheap `GET /healthz` every interval (well inside the 300s load balancer idle timeout), and serves the
 * turn's fetch over it. The first fetch ends the waiting; `close` ends everything.
 *
 * It never fails the session: a failed ping is reported and the next one tries again, and nothing here keeps the
 * process alive (the timer and idle sockets are unreferenced).
 */
import http from 'node:http';
import https from 'node:https';

export type WarmPlatformFetch = (url: string, init: {
    method: string;
    headers: Record<string, string>;
    signal?: AbortSignal;
}) => Promise<Response>;

/** Well inside the front load balancer's 300s idle timeout. */
export const WARM_PLATFORM_PING_INTERVAL_MS = 60_000;

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

export function createWarmPlatformConnection(input: {
    configUrl: string;
    intervalMs?: number;
    onPingFailure?: (error: unknown) => void;
}): { fetch: WarmPlatformFetch; close: () => void } | null {
    let origin: URL;
    try {
        origin = new URL(new URL(input.configUrl).origin);
    } catch {
        return null;
    }
    const transport = origin.protocol === 'https:' ? https : origin.protocol === 'http:' ? http : null;
    if (!transport) return null;
    // One socket, kept: the ping and the turn share it. Idle sockets stay open until the server closes them.
    const agent = new transport.Agent({ keepAlive: true, maxSockets: 1 });

    const send: WarmPlatformFetch = (url, init) => new Promise<Response>((resolve, reject) => {
        const request = transport.request(url, { method: init.method, headers: init.headers, agent, signal: init.signal }, (response) => {
            const chunks: Buffer[] = [];
            response.on('data', (chunk: Buffer) => chunks.push(chunk));
            response.on('error', reject);
            response.on('end', () => {
                const status = response.statusCode ?? 0;
                const headers = new Headers();
                for (const [name, value] of Object.entries(response.headers)) {
                    if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
                }
                try {
                    resolve(new Response(NULL_BODY_STATUSES.has(status) ? null : Buffer.concat(chunks), { status, headers }));
                } catch (error) {
                    reject(error);
                }
            });
        });
        request.on('error', reject);
        request.end();
    });

    let timer: ReturnType<typeof setInterval> | undefined;
    const stopWaiting = () => {
        clearInterval(timer);
        timer = undefined;
    };
    const ping = () => {
        send(new URL('/healthz', origin).toString(), { method: 'GET', headers: {} })
            .catch((error: unknown) => input.onPingFailure?.(error));
    };
    ping();
    timer = setInterval(ping, input.intervalMs ?? WARM_PLATFORM_PING_INTERVAL_MS);
    timer.unref();

    return {
        fetch: (url, init) => {
            stopWaiting();
            return send(url, init);
        },
        close: () => {
            stopWaiting();
            agent.destroy();
        },
    };
}

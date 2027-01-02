import { spawn } from 'node:child_process';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { STUDIO_KEEP_ALIVE_INTERVAL_MS, STUDIO_KEEP_ALIVE_PING_TIMEOUT_MS, startStudioKeepAlive } from './studioKeepAlive';

/*
 * aplus-dev-studio specs/agent-app-session-prewarm P3 (B2) — a warm session's turn MCP config fetch found the global
 * fetch's connection gone (idle keep-alive ~4s) after minutes of waiting and paid DNS + TCP + TLS again. A small
 * request every 3s keeps that same connection — the global fetch's own — open for the turn.
 */
type Seen = { path: string; port: number; headers: IncomingMessage['headers'] };
type Handler = (req: IncomingMessage, res: ServerResponse) => boolean;

const servers: Server[] = [];
afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
    })));
});

async function studio(handle: Handler = () => false) {
    const seen: Seen[] = [];
    const server = createServer((req, res) => {
        seen.push({ path: req.url?.split('?')[0] ?? '', port: req.socket.remotePort!, headers: req.headers });
        if (handle(req, res)) return;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(req.url === '/healthz' ? '{"ok":true}' : '{"mcpServers":{}}');
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return { seen, origin, configUrl: `${origin}/api/me/mcp-config?project_id=P-1` };
}

const pings = (seen: Seen[]) => seen.filter(({ path }) => path === '/healthz');
const stallHealth: Handler = (req) => req.url === '/healthz';
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('startStudioKeepAlive', () => {
    it('pings inside the global fetch keep-alive window', () => {
        expect(STUDIO_KEEP_ALIVE_INTERVAL_MS).toBe(3_000);
    });

    it('keeps the global fetch connection open, so the turn fetch reuses it', async () => {
        let count = 0;
        const platform = await studio((req, res) => {
            if (req.url !== '/healthz' || ++count !== 3) return false;
            res.writeHead(200);
            res.flushHeaders();
            setTimeout(() => res.end('ok'), 100);
            return true;
        });
        const requests = vi.spyOn(globalThis, 'fetch');
        const keepAlive = startStudioKeepAlive({ configUrl: platform.configUrl, intervalMs: 40 })!;
        try {
            // The server sees the request before fetch finishes reading. Stopping mid-body
            // intentionally aborts the socket, which tests cancellation instead of reuse.
            await vi.waitFor(async () => {
                expect(pings(platform.seen).length).toBeGreaterThanOrEqual(3);
                const response = await requests.mock.results.at(-1)!.value as Response;
                expect(response.bodyUsed).toBe(true);
                expect(response.body?.locked).toBe(false);
                keepAlive.stop();
            }, { interval: 5 });

            await (await fetch(platform.configUrl, { headers: { Authorization: 'Bearer t' } })).text();

            expect(new Set(platform.seen.map(({ port }) => port)).size).toBe(1);
        } finally {
            keepAlive.stop();
            requests.mockRestore();
        }
    });

    it('reuses the connection when health headers arrive before the body', async () => {
        const platform = await studio((_req, res) => {
            res.writeHead(200);
            res.flushHeaders();
            setTimeout(() => res.end('ok'), 25);
            return true;
        });
        const keepAlive = startStudioKeepAlive({ configUrl: platform.configUrl, intervalMs: 100 })!;
        try {
            await vi.waitFor(() => expect(pings(platform.seen).length).toBeGreaterThanOrEqual(2));
            expect(platform.seen[1].port).toBe(platform.seen[0].port);
        } finally { keepAlive.stop(); }
    });

    it('sends no credentials with a ping', async () => {
        const platform = await studio();
        const keepAlive = startStudioKeepAlive({ configUrl: platform.configUrl, intervalMs: 60_000 })!;
        try {
            await vi.waitFor(() => expect(pings(platform.seen)).toHaveLength(1));
            const headers = pings(platform.seen)[0].headers;
            expect(Object.keys(headers).filter((name) => name === 'authorization' || name.startsWith('x-aplus'))).toEqual([]);
        } finally { keepAlive.stop(); }
    });

    it('stops pinging once stopped', async () => {
        const platform = await studio();
        const keepAlive = startStudioKeepAlive({ configUrl: platform.configUrl, intervalMs: 20 })!;
        await vi.waitFor(() => expect(pings(platform.seen).length).toBeGreaterThanOrEqual(1));
        keepAlive.stop();
        const atStop = pings(platform.seen).length;
        await wait(200);
        // A ping already on the wire may still land; a running pinger would add about ten.
        expect(pings(platform.seen).length - atStop).toBeLessThanOrEqual(1);
    });

    it('never runs a second ping while one is out, and bounds each one', async () => {
        const platform = await studio(stallHealth);
        const onPingFailure = vi.fn();
        const keepAlive = startStudioKeepAlive({ configUrl: platform.configUrl, intervalMs: 20, pingTimeoutMs: 150, onPingFailure })!;
        try {
            await wait(100);
            expect(pings(platform.seen)).toHaveLength(1);
            await vi.waitFor(() => expect(onPingFailure).toHaveBeenCalled());
            await vi.waitFor(() => expect(pings(platform.seen).length).toBeGreaterThanOrEqual(2));
        } finally { keepAlive.stop(); }
    });

    it('never holds the turn fetch behind a ping that does not answer', async () => {
        const platform = await studio(stallHealth);
        const keepAlive = startStudioKeepAlive({ configUrl: platform.configUrl, intervalMs: 60_000, pingTimeoutMs: 10_000 })!;
        try {
            await vi.waitFor(() => expect(pings(platform.seen)).toHaveLength(1));
            const startedAt = Date.now();

            const response = await fetch(platform.configUrl, { signal: AbortSignal.timeout(2_000) });

            expect(response.status).toBe(200);
            expect(Date.now() - startedAt).toBeLessThan(1_000);
        } finally { keepAlive.stop(); }
    });

    it('reports a failed ping and keeps going', async () => {
        const platform = await studio((req, res) => {
            if (req.url !== '/healthz') return false;
            res.socket?.destroy();
            return true;
        });
        const onPingFailure = vi.fn();
        const keepAlive = startStudioKeepAlive({ configUrl: platform.configUrl, intervalMs: 20, onPingFailure })!;
        try {
            await vi.waitFor(() => expect(onPingFailure.mock.calls.length).toBeGreaterThanOrEqual(2));
        } finally { keepAlive.stop(); }
    });

    it('has nothing for a config URL it cannot read', () => {
        expect(startStudioKeepAlive({ configUrl: 'not a url' })).toBeNull();
        expect(startStudioKeepAlive({ configUrl: 'file:///etc/passwd' })).toBeNull();
    });

    // Final review P2: a request still out holds its socket, and with it the process. stop() ends it at once; left
    // alone, the process waits at most for the ping deadline (2s in production).
    const exitTimes = async (configUrl: string, body: string) => {
        const script = `const { startStudioKeepAlive } = await import(${JSON.stringify(new URL('./studioKeepAlive.ts', import.meta.url).pathname)});
            const keepAlive = startStudioKeepAlive({ configUrl: ${JSON.stringify(configUrl)} });
            ${body}`;
        const child = spawn(process.execPath, ['--import', 'tsx', '--no-warnings', '--input-type=module', '-e', script], {
            stdio: ['ignore', 'pipe', 'inherit'], cwd: new URL('../..', import.meta.url).pathname,
        });
        let out = '';
        child.stdout!.on('data', (chunk) => { out += chunk; });
        const code = await new Promise<number | null>((resolve) => {
            const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(-1); }, 8_000);
            child.once('exit', (exitCode) => { clearTimeout(timer); resolve(exitCode); });
        });
        return { code, exitedAt: Date.now(), marks: out.trim().split('\n').filter(Boolean).map(Number) };
    };

    it('lets the process exit at once when stopped with a ping out, at the production deadline', async () => {
        const platform = await studio(stallHealth);

        const { code, exitedAt, marks } = await exitTimes(platform.configUrl, `
            await new Promise((resolve) => setTimeout(resolve, 300));
            console.log(Date.now());
            keepAlive.stop();`);

        expect(code).toBe(0);
        expect(pings(platform.seen)).toHaveLength(1);
        expect(exitedAt - marks[0]).toBeLessThan(1_000);
    }, 15_000);

    it('lets a process that never stops it exit by the ping deadline at the latest', async () => {
        const platform = await studio(stallHealth);

        const { code, exitedAt, marks } = await exitTimes(platform.configUrl, `console.log(Date.now());`);

        expect(code).toBe(0);
        expect(exitedAt - marks[0]).toBeLessThan(STUDIO_KEEP_ALIVE_PING_TIMEOUT_MS + 1_000);
    }, 15_000);
});

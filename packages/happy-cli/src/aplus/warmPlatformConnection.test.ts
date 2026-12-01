import { spawn } from 'node:child_process';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWarmPlatformConnection, warmPlatformConnectionApplies } from './warmPlatformConnection';

/*
 * aplus-dev-studio specs/agent-app-session-prewarm P3 (B2) — a warm session's turn MCP config fetch found its
 * connection gone (idle keep-alive ~4s) after minutes of waiting and paid DNS + TCP + TLS again (~0.1-0.3s on Fly).
 */
type Seen = { path: string; port: number; authorization?: string };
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
        const path = req.url?.split('?')[0] ?? '';
        seen.push({ path, port: req.socket.remotePort!, authorization: req.headers.authorization });
        if (handle(req, res)) return;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(path === '/healthz' ? '{"ok":true}' : '{"mcpServers":{}}');
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return { seen, origin, configUrl: `${origin}/api/me/mcp-config?project_id=P-1` };
}

const stallHealth: Handler = (req) => req.url === '/healthz';
/** In-process: this worker's dispatcher history is not clean, so provenance is checked in fresh processes below. */
const always = () => true;
const pings = (seen: Seen[]) => seen.filter(({ path }) => path === '/healthz').length;

describe('createWarmPlatformConnection', () => {
    it('keeps a connection to the origin open while waiting and runs the turn fetch over it', async () => {
        const platform = await studio();
        const connection = (await createWarmPlatformConnection({ applies: always, configUrl: platform.configUrl, intervalMs: 60_000 }))!;
        try {
            await vi.waitFor(() => expect(pings(platform.seen)).toBe(1));
            // The turn cancels a ping still out (tested below), which costs that socket: let this one finish first.
            await new Promise((resolve) => setTimeout(resolve, 250));

            const response = await connection.fetch(platform.configUrl, { method: 'GET', headers: { Authorization: 'Bearer t' } });

            expect(response.status).toBe(200);
            expect(await response.json()).toEqual({ mcpServers: {} });
            expect(new Set(platform.seen.map(({ port }) => port)).size).toBe(1);
        } finally { await connection.close(); }
    });

    it('stops waiting once the turn uses it, and on close', async () => {
        const platform = await studio();
        const connection = (await createWarmPlatformConnection({ applies: always, configUrl: platform.configUrl, intervalMs: 20 }))!;
        await vi.waitFor(() => expect(platform.seen.length).toBeGreaterThanOrEqual(1));
        await (await connection.fetch(platform.configUrl, { method: 'GET', headers: {} })).text();
        // A ping already on the wire when it stopped may still land; a running pinger would add about ten here.
        const afterTurn = platform.seen.length;
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(platform.seen.length - afterTurn).toBeLessThanOrEqual(1);
        await connection.close();

        const idle = (await createWarmPlatformConnection({ applies: always, configUrl: platform.configUrl, intervalMs: 20 }))!;
        await vi.waitFor(() => expect(platform.seen.length).toBeGreaterThan(afterTurn + 1));
        await idle.close();
        const afterClose = platform.seen.length;
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(platform.seen.length - afterClose).toBeLessThanOrEqual(1);
    });

    // Review #1: a ping that never answers holds the socket. The turn must not queue behind it.
    it('does not hold the turn fetch behind a ping that never answers', async () => {
        const platform = await studio(stallHealth);
        const connection = (await createWarmPlatformConnection({ applies: always, configUrl: platform.configUrl, intervalMs: 10_000, pingTimeoutMs: 10_000 }))!;
        try {
            await vi.waitFor(() => expect(pings(platform.seen)).toBe(1));
            const startedAt = Date.now();

            const response = await connection.fetch(platform.configUrl, { method: 'GET', headers: {}, signal: AbortSignal.timeout(2_000) });

            expect(response.status).toBe(200);
            expect(Date.now() - startedAt).toBeLessThan(1_000);
        } finally { await connection.close(); }
    });

    it('cancels a ping still out when the turn starts, instead of leaving it to its deadline', async () => {
        let pingClosed = false;
        const platform = await studio((req) => {
            if (req.url !== '/healthz') return false;
            req.socket.once('close', () => { pingClosed = true; });
            return true;
        });
        const connection = (await createWarmPlatformConnection({ applies: always, configUrl: platform.configUrl, intervalMs: 10_000, pingTimeoutMs: 10_000 }))!;
        try {
            await vi.waitFor(() => expect(pings(platform.seen)).toBe(1));

            await (await connection.fetch(platform.configUrl, { method: 'GET', headers: {} })).text();

            await vi.waitFor(() => expect(pingClosed).toBe(true), { timeout: 1_000 });
        } finally { await connection.close(); }
    });

    it('lets the turn fetch end on its own signal', async () => {
        const platform = await studio((req) => req.url?.startsWith('/api/me/mcp-config') === true);
        const connection = (await createWarmPlatformConnection({ applies: always, configUrl: platform.configUrl, intervalMs: 10_000 }))!;
        try {
            const startedAt = Date.now();
            await expect(connection.fetch(platform.configUrl, { method: 'GET', headers: {}, signal: AbortSignal.timeout(200) })).rejects.toThrow();
            expect(Date.now() - startedAt).toBeLessThan(1_500);
        } finally { await connection.close(); }
    });

    // Review #1: pings never pile up — one at a time, each bounded.
    it('never runs a second ping while one is out', async () => {
        const platform = await studio(stallHealth);
        const connection = (await createWarmPlatformConnection({ applies: always, configUrl: platform.configUrl, intervalMs: 20, pingTimeoutMs: 5_000 }))!;
        try {
            await new Promise((resolve) => setTimeout(resolve, 200));
            expect(pings(platform.seen)).toBe(1);
        } finally { await connection.close(); }
    });

    // Review #2: status at headers, as fetch gives it, whatever the body does after.
    it.each([401, 503])('answers %s as soon as its headers arrive', async (status) => {
        const platform = await studio((req, res) => {
            if (!req.url?.startsWith('/api/me/mcp-config')) return false;
            res.writeHead(status, { 'Content-Type': 'application/json' });
            res.write('{');
            return true;
        });
        const connection = (await createWarmPlatformConnection({ applies: always, configUrl: platform.configUrl, intervalMs: 10_000 }))!;
        try {
            const startedAt = Date.now();
            const response = await connection.fetch(platform.configUrl, { method: 'GET', headers: {}, signal: AbortSignal.timeout(3_000) });
            expect(response.status).toBe(status);
            expect(Date.now() - startedAt).toBeLessThan(1_000);
            await response.body?.cancel();
        } finally { await connection.close(); }
    });

    // Review #3 and re-review #1: same-origin redirects followed as fetch does; the request never goes to another origin.
    it('follows a same-origin redirect, sends nothing to another origin, and keeps redirect: error', async () => {
        const other = await studio();
        const platform = await studio((req, res) => {
            if (req.url?.split('?')[0] === '/api/me/mcp-config') {
                res.writeHead(302, { Location: '/api/me/mcp-config-moved' }).end();
                return true;
            }
            if (req.url === '/elsewhere') {
                res.writeHead(302, { Location: `${other.origin}/api/me/mcp-config` }).end();
                return true;
            }
            return false;
        });
        const connection = (await createWarmPlatformConnection({ applies: always, configUrl: platform.configUrl, intervalMs: 10_000 }))!;
        try {
            const followed = await connection.fetch(platform.configUrl, { method: 'GET', headers: { Authorization: 'Bearer t' } });
            expect(followed.status).toBe(200);
            expect(platform.seen.find(({ path }) => path === '/api/me/mcp-config-moved')?.authorization).toBe('Bearer t');

            await expect(connection.fetch(`${platform.origin}/elsewhere`, { method: 'GET', headers: { Authorization: 'Bearer t', 'X-Aplus-Caller-Grant': 'g' } }))
                .rejects.toThrow(/another origin/);
            expect(other.seen).toEqual([]);

            await expect(connection.fetch(platform.configUrl, { method: 'GET', headers: {}, redirect: 'error' })).rejects.toThrow();
        } finally { await connection.close(); }
    });

    it('reports a failed ping and leaves the turn fetch unaffected', async () => {
        const platform = await studio((req, res) => {
            if (req.url !== '/healthz') return false;
            res.socket?.destroy();
            return true;
        });
        const onPingFailure = vi.fn();
        const connection = (await createWarmPlatformConnection({ applies: always, configUrl: platform.configUrl, intervalMs: 20, onPingFailure }))!;
        try {
            await vi.waitFor(() => expect(onPingFailure).toHaveBeenCalled());
            const response = await connection.fetch(platform.configUrl, { method: 'GET', headers: {} });
            expect(await response.json()).toEqual({ mcpServers: {} });
        } finally { await connection.close(); }
    });

    // Final review #1: the global dispatcher can change after the runner checked it — during the undici import, or
    // while the session waits. Every warm request asks again; once it no longer holds, the global path serves.
    it('has nothing when the check no longer holds once undici has loaded', async () => {
        const platform = await studio();
        let loaded = false;
        const log = vi.fn();
        const connection = await createWarmPlatformConnection({
            applies: () => !loaded, configUrl: platform.configUrl, intervalMs: 20, log,
            loadUndici: async () => { const undici = await import('undici'); loaded = true; return undici; },
        });

        expect(connection).toBeNull();
        expect(log).toHaveBeenCalledWith(expect.stringContaining('dispatcher'));
        await new Promise((resolve) => setTimeout(resolve, 60));
        expect(platform.seen).toEqual([]);
    });

    it('stops pinging and sends the turn by the global path once the check no longer holds', async () => {
        const platform = await studio();
        let holds = true;
        const connection = (await createWarmPlatformConnection({ applies: () => holds, configUrl: platform.configUrl, intervalMs: 20 }))!;
        try {
            await vi.waitFor(() => expect(pings(platform.seen)).toBeGreaterThanOrEqual(1));
            const pingPort = platform.seen[0].port;
            holds = false;
            await new Promise((resolve) => setTimeout(resolve, 60));
            const pingsWhenLost = pings(platform.seen);
            await new Promise((resolve) => setTimeout(resolve, 100));
            expect(pings(platform.seen)).toBe(pingsWhenLost);

            const response = await connection.fetch(platform.configUrl, { method: 'GET', headers: {} });

            expect(response.status).toBe(200);
            expect(platform.seen.at(-1)!.port).not.toBe(pingPort);
        } finally { await connection.close(); }
    });

    // Last finding: a redirect is more than one request; each hop asks again.
    it('sends the hops after the check stopped holding by the global path', async () => {
        let holds = true;
        const platform = await studio((req, res) => {
            if (req.url !== '/start') return false;
            holds = false;
            res.writeHead(302, { Location: '/target' }).end();
            return true;
        });
        const connection = (await createWarmPlatformConnection({ applies: () => holds, configUrl: platform.configUrl, intervalMs: 60_000 }))!;
        const globalFetch = vi.fn(fetch);
        vi.stubGlobal('fetch', globalFetch);
        try {
            const response = await connection.fetch(`${platform.origin}/start`, { method: 'GET', headers: {} });

            expect(response.status).toBe(200);
            expect(platform.seen.map(({ path }) => path)).toEqual(expect.arrayContaining(['/start', '/target']));
            // /start went over the warm connection; /target, asked after the check stopped holding, over the global one.
            expect(globalFetch.mock.calls.map(([url]) => String(url))).toEqual([`${platform.origin}/target`]);
        } finally { vi.unstubAllGlobals(); await connection.close(); }
    });

    // Final review #2: no undici, or an Agent that cannot be built, leaves the session on the global path.
    it.each([
        ['undici does not load', async () => { throw new Error('Cannot find package undici'); }],
        ['its Agent cannot be built', async () => ({ ...(await import('undici')), Agent: class { constructor() { throw new Error('bad options'); } } })],
    ])('has nothing, and says why, when %s', async (_label, loadUndici) => {
        const platform = await studio();
        const log = vi.fn();

        await expect(createWarmPlatformConnection({ applies: always, configUrl: platform.configUrl, log, loadUndici: loadUndici as never })).resolves.toBeNull();
        expect(log).toHaveBeenCalledWith(expect.stringMatching(/unavailable/));
        expect(platform.seen).toEqual([]);
    });

    it('has nothing for a config URL it cannot read', async () => {
        await expect(createWarmPlatformConnection({ applies: always, configUrl: 'not a url' })).resolves.toBeNull();
    });

    it('never keeps a process alive by itself, even with a ping out', async () => {
        const platform = await studio(stallHealth);
        const script = `const { createWarmPlatformConnection, warmPlatformConnectionApplies } = await import(${JSON.stringify(new URL('./warmPlatformConnection.ts', import.meta.url).pathname)});
            await createWarmPlatformConnection({ applies: () => warmPlatformConnectionApplies({}), configUrl: ${JSON.stringify(platform.configUrl)}, intervalMs: 50, pingTimeoutMs: 300 });`;
        const child = spawn(process.execPath, ['--import', 'tsx', '--no-warnings', '--input-type=module', '-e', script], {
            stdio: 'ignore', cwd: new URL('../..', import.meta.url).pathname,
        });
        const code = await new Promise<number | null>((resolve) => {
            const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(-1); }, 5_000);
            child.once('exit', (exitCode) => { clearTimeout(timer); resolve(exitCode); });
        });

        expect(code).toBe(0);
        // Out when the child had nothing else to do. One more tick may fire after its deadline before the exit.
        expect(pings(platform.seen)).toBeGreaterThanOrEqual(1);
    }, 10_000);
});

// Review: the global fetch path honours a proxy (NODE_USE_ENV_PROXY) or a global dispatcher; the warm one must not
// silently bypass either, so it steps aside and the old path runs. Re-review #2: a configured Agent (corporate CA,
// client certificate, egress routing) is an Agent too, so only Node's own untouched default counts.
describe('warmPlatformConnectionApplies', () => {
    it('steps aside for a proxy environment', () => {
        expect(warmPlatformConnectionApplies({ NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://egress:8080' })).toBe(false);
        expect(warmPlatformConnectionApplies({ HTTPS_PROXY: 'http://egress:8080' })).toBe(false);
        expect(warmPlatformConnectionApplies({ https_proxy: 'http://egress:8080' })).toBe(false);
    });

    const inFreshProcess = async (script: string) => {
        const child = spawn(process.execPath, ['--import', 'tsx', '--no-warnings', '--input-type=module', '-e', script], {
            stdio: ['ignore', 'pipe', 'inherit'], cwd: new URL('../..', import.meta.url).pathname,
            env: Object.fromEntries(Object.entries(process.env).filter(([name]) => !/proxy/i.test(name))),
        });
        let out = '';
        child.stdout!.on('data', (chunk) => { out += chunk; });
        await new Promise((resolve) => child.once('exit', resolve));
        return out.trim().split('\n');
    };
    const modulePath = JSON.stringify(new URL('./warmPlatformConnection.ts', import.meta.url).pathname);

    it('applies with Node\'s own default dispatcher and not once a configured Agent is installed', async () => {
        expect(await inFreshProcess(`const { createWarmPlatformConnection, warmPlatformConnectionApplies } = await import(${modulePath});
            console.log(warmPlatformConnectionApplies({}));
            try { await fetch('http://127.0.0.1:9/'); } catch {}
            console.log(warmPlatformConnectionApplies({}));
            // Making a warm connection loads undici, which must leave Node's default dispatcher in place.
            await (await createWarmPlatformConnection({ applies: () => warmPlatformConnectionApplies({}), configUrl: 'http://127.0.0.1:9/api/me/mcp-config', intervalMs: 60_000, pingTimeoutMs: 100 }))?.close();
            console.log(warmPlatformConnectionApplies({}));
            const { Agent, setGlobalDispatcher } = await import('undici');
            setGlobalDispatcher(new Agent({ connect: { rejectUnauthorized: false } }));
            console.log(warmPlatformConnectionApplies({}));`)).toEqual(['true', 'true', 'true', 'false']);
    }, 15_000);

    it('lets a dispatcher installed during the wait decide the turn request, as it does every other fetch', async () => {
        const platform = await studio();
        expect(await inFreshProcess(`const { createWarmPlatformConnection, warmPlatformConnectionApplies } = await import(${modulePath});
            const connection = await createWarmPlatformConnection({ applies: () => warmPlatformConnectionApplies({}), configUrl: ${JSON.stringify(platform.configUrl)}, intervalMs: 60_000 });
            console.log(connection !== null);
            const { Agent, setGlobalDispatcher } = await import('undici');
            // An egress policy that refuses this target.
            setGlobalDispatcher(new Agent({ connect: (_options, callback) => callback(new Error('egress policy'), null) }));
            const outcome = await connection.fetch(${JSON.stringify(platform.configUrl)}, { method: 'GET', headers: {} }).then((response) => String(response.status), () => 'refused');
            console.log(outcome);
            await connection.close();`)).toEqual(['true', 'refused']);
    }, 15_000);

    it('lets a dispatcher installed between redirect hops decide the next hop', async () => {
        // The module first: an ESM import of node:http installs Node's default dispatcher, after which provenance is unknown.
        expect(await inFreshProcess(`const { createWarmPlatformConnection, warmPlatformConnectionApplies } = await import(${modulePath});
            const { createServer } = await import('node:http');
            const { Agent, setGlobalDispatcher } = await import('undici');
            const server = createServer((req, res) => {
                if (req.url === '/start') {
                    // An egress policy that refuses this target, installed while the first hop is answered.
                    setGlobalDispatcher(new Agent({ connect: (_options, callback) => callback(new Error('egress policy'), null) }));
                    res.writeHead(302, { Location: '/target' }).end();
                    return;
                }
                res.writeHead(200).end('{}');
            });
            await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
            const origin = 'http://127.0.0.1:' + server.address().port;
            const connection = await createWarmPlatformConnection({ applies: () => warmPlatformConnectionApplies({}), configUrl: origin + '/api/me/mcp-config', intervalMs: 60_000 });
            await new Promise((resolve) => setTimeout(resolve, 200));
            const outcome = await connection.fetch(origin + '/start', { method: 'GET', headers: {} }).then((response) => String(response.status), () => 'refused');
            console.log(outcome);
            await connection.close();
            server.closeAllConnections();
            server.close();`)).toEqual(['refused']);
    }, 15_000);

    it('does not apply when a dispatcher was already installed before it could tell whose it is', async () => {
        expect(await inFreshProcess(`const { Agent, setGlobalDispatcher } = await import('undici');
            setGlobalDispatcher(new Agent({ connect: { rejectUnauthorized: false } }));
            const { warmPlatformConnectionApplies } = await import(${modulePath});
            console.log(warmPlatformConnectionApplies({}));`)).toEqual(['false']);
    }, 15_000);
});

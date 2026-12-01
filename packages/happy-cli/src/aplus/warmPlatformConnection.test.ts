import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWarmPlatformConnection } from './warmPlatformConnection';

/*
 * aplus-dev-studio specs/agent-app-session-prewarm P3 (B2) — a warm session's turn MCP config fetch found its
 * connection gone (idle keep-alive ~4s) after minutes of waiting and paid DNS + TCP + TLS again (~0.1-0.3s on Fly).
 */
type Seen = { path: string; port: number };

let server: Server | undefined;
afterEach(async () => {
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
});

async function studio(handle: (path: string, res: import('node:http').ServerResponse) => boolean = () => false) {
    const seen: Seen[] = [];
    server = createServer((req, res) => {
        const path = req.url?.split('?')[0] ?? '';
        seen.push({ path, port: req.socket.remotePort! });
        if (handle(path, res)) return;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(path === '/healthz' ? '{"ok":true}' : '{"mcpServers":{}}');
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return { seen, origin, configUrl: `${origin}/api/me/mcp-config?project_id=P-1` };
}

describe('createWarmPlatformConnection', () => {
    it('keeps a connection to the origin open while waiting and runs the turn fetch over it', async () => {
        const platform = await studio();
        const connection = createWarmPlatformConnection({ configUrl: platform.configUrl, intervalMs: 30 })!;
        try {
            await vi.waitFor(() => expect(platform.seen.filter(({ path }) => path === '/healthz').length).toBeGreaterThanOrEqual(2));

            const response = await connection.fetch(platform.configUrl, { method: 'GET', headers: { Authorization: 'Bearer t' } });

            expect(response.status).toBe(200);
            expect(await response.json()).toEqual({ mcpServers: {} });
            const ports = new Set(platform.seen.map(({ port }) => port));
            expect(ports.size).toBe(1);
        } finally { connection.close(); }
    });

    it('stops waiting once the turn uses it, and on close', async () => {
        const platform = await studio();
        const connection = createWarmPlatformConnection({ configUrl: platform.configUrl, intervalMs: 20 })!;
        await vi.waitFor(() => expect(platform.seen.length).toBeGreaterThanOrEqual(1));
        await connection.fetch(platform.configUrl, { method: 'GET', headers: {} });
        // A ping already on the wire when it stopped may still land; a running pinger would add about ten here.
        const afterTurn = platform.seen.length;
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(platform.seen.length - afterTurn).toBeLessThanOrEqual(1);
        connection.close();

        const idle = createWarmPlatformConnection({ configUrl: platform.configUrl, intervalMs: 20 })!;
        await vi.waitFor(() => expect(platform.seen.length).toBeGreaterThan(afterTurn));
        idle.close();
        const afterClose = platform.seen.length;
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(platform.seen.length - afterClose).toBeLessThanOrEqual(1);
    });

    it('reports a failed ping and leaves the turn fetch unaffected', async () => {
        const platform = await studio((path, res) => {
            if (path !== '/healthz') return false;
            res.socket?.destroy();
            return true;
        });
        const onPingFailure = vi.fn();
        const connection = createWarmPlatformConnection({ configUrl: platform.configUrl, intervalMs: 20, onPingFailure })!;
        try {
            await vi.waitFor(() => expect(onPingFailure).toHaveBeenCalled());

            const response = await connection.fetch(platform.configUrl, { method: 'GET', headers: {} });
            expect(await response.json()).toEqual({ mcpServers: {} });
        } finally { connection.close(); }
    });

    it('has nothing for a config URL it cannot read', () => {
        expect(createWarmPlatformConnection({ configUrl: 'not a url' })).toBeNull();
    });

    it('never keeps a process alive by itself', async () => {
        const platform = await studio();
        const modulePath = fileURLToPath(new URL('./warmPlatformConnection.ts', import.meta.url));
        const script = `const { createWarmPlatformConnection } = await import(${JSON.stringify(modulePath)});
            createWarmPlatformConnection({ configUrl: ${JSON.stringify(platform.configUrl)}, intervalMs: 50 });
            setTimeout(() => {}, 300);`;
        const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', '--input-type=module', '-e', script], { stdio: 'ignore' });
        const code = await new Promise<number | null>((resolve) => {
            const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(-1); }, 5_000);
            child.once('exit', (exitCode) => { clearTimeout(timer); resolve(exitCode); });
        });

        expect(code).toBe(0);
        expect(platform.seen.some(({ path }) => path === '/healthz')).toBe(true);
    }, 10_000);
});

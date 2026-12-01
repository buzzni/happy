import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchWithinOrigin } from './originBoundFetch';

/*
 * aplus-dev-studio specs/agent-app-session-prewarm P3 re-review #1 — fetch's redirect rules drop Authorization on a
 * cross-origin redirect but keep custom headers, so the end user's X-Aplus-Caller-Grant reached another origin.
 */
type Seen = { path: string; headers: IncomingMessage['headers'] };

const servers: Server[] = [];
afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
    })));
});

async function origin(handle: (req: IncomingMessage, res: ServerResponse) => boolean = () => false) {
    const seen: Seen[] = [];
    const server = createServer((req, res) => {
        seen.push({ path: req.url ?? '', headers: req.headers });
        if (handle(req, res)) return;
        res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"mcpServers":{}}');
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { seen, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

const credentials = { Authorization: 'Bearer token', 'X-Aplus-Caller-Grant': 'end-user-grant', 'X-Aplus-Machine-Id': 'machine-1' };

describe('fetchWithinOrigin', () => {
    it('follows a redirect within the origin with the request as it was', async () => {
        const studio = await origin((req, res) => {
            if (req.url !== '/api/me/mcp-config') return false;
            res.writeHead(302, { Location: '/api/me/mcp-config-moved' }).end();
            return true;
        });

        const response = await fetchWithinOrigin(fetch, `${studio.url}/api/me/mcp-config`, { method: 'GET', headers: credentials });

        expect(response.status).toBe(200);
        expect(studio.seen.at(-1)).toMatchObject({ path: '/api/me/mcp-config-moved', headers: { 'x-aplus-caller-grant': 'end-user-grant', authorization: 'Bearer token' } });
    });

    it('refuses a redirect to another origin without sending anything there', async () => {
        const elsewhere = await origin();
        const studio = await origin((_req, res) => {
            res.writeHead(307, { Location: `${elsewhere.url}/collect` }).end();
            return true;
        });

        await expect(fetchWithinOrigin(fetch, `${studio.url}/api/me/mcp-config`, { method: 'GET', headers: credentials }))
            .rejects.toThrow(/another origin/);
        expect(elsewhere.seen).toEqual([]);
    });

    it('allows only the upgrade of the same host to https', async () => {
        const send = vi.fn(async (url: string | URL) => String(url).startsWith('http://')
            ? new Response(null, { status: 301, headers: { Location: String(url).replace('http://', 'https://') } })
            : new Response('{}', { status: 200 }));

        const response = await fetchWithinOrigin(send as typeof fetch, 'http://studio.test/api/me/mcp-config', { method: 'GET', headers: credentials });

        expect(response.status).toBe(200);
        expect(String(send.mock.calls[1][0])).toBe('https://studio.test/api/me/mcp-config');
        const downgrade = vi.fn(async () => new Response(null, { status: 302, headers: { Location: 'http://studio.test/x' } }));
        await expect(fetchWithinOrigin(downgrade as typeof fetch, 'https://studio.test/api/me/mcp-config', { method: 'GET', headers: {} }))
            .rejects.toThrow(/another origin/);
    });

    it('keeps redirect: error', async () => {
        const studio = await origin((req, res) => {
            if (req.url !== '/api/me/mcp-config') return false;
            res.writeHead(302, { Location: '/api/me/mcp-config-moved' }).end();
            return true;
        });

        await expect(fetchWithinOrigin(fetch, `${studio.url}/api/me/mcp-config`, { method: 'GET', headers: credentials, redirect: 'error' }))
            .rejects.toThrow();
        expect(studio.seen.map(({ path }) => path)).toEqual(['/api/me/mcp-config']);
    });

    it('stops a redirect loop', async () => {
        const studio = await origin((_req, res) => {
            res.writeHead(302, { Location: '/loop' }).end();
            return true;
        });

        await expect(fetchWithinOrigin(fetch, `${studio.url}/loop`, { method: 'GET', headers: {} })).rejects.toThrow(/redirect/);
    });
});

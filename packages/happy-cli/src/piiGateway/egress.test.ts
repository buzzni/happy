import { afterEach, describe, expect, it } from 'vitest';
import { createServer, request } from 'node:http';
import { startPiiEgress } from './egress';
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
async function connect(proxy: string, authority: string): Promise<number> {
    const address = new URL(proxy);
    return new Promise((resolve, reject) => {
        const req = request({ hostname: address.hostname, port: address.port, method: 'CONNECT', path: authority });
        req.on('connect', (response, socket) => { socket.destroy(); resolve(response.statusCode!); });
        req.on('response', response => { response.resume(); resolve(response.statusCode!); });
        req.on('error', reject); req.end();
    });
}
describe('protected-session egress', () => {
    it('denies model and telemetry connections before DNS or dialing', async () => {
        let lookups = 0;
        const proxy = await startPiiEgress({ lookup: async () => { lookups++; return [{ address: '8.8.8.8', family: 4 }]; } }); cleanup.push(proxy.close);
        for (const host of ['api.anthropic.com', 'http-intake.logs.us5.datadoghq.com', 'API.ANTHROPIC.COM', '127.0.0.1', 'unknown.example']) {
            expect(await connect(proxy.proxyUrl, host + ':443')).toBe(403);
        }
        expect(lookups).toBe(0);
        expect(proxy.environment.NO_PROXY).toBe('127.0.0.1,localhost');
    });
    it('chains allowed authentication connections through the original proxy', async () => {
        const seen: Array<{ authority: string; authorization?: string }> = [];
        const upstream = createServer();
        upstream.on('connect', (req, socket) => { seen.push({ authority: req.url!, authorization: req.headers['proxy-authorization'] }); socket.end('HTTP/1.1 200 Connection Established\r\n\r\n'); });
        await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
        cleanup.push(() => new Promise<void>(resolve => { upstream.close(() => resolve()); upstream.closeAllConnections(); }));
        const address = upstream.address() as { port: number };
        const proxy = await startPiiEgress({ originalProxy: `http://test:only@127.0.0.1:${address.port}`, lookup: async () => [{ address: '8.8.8.8', family: 4 }] }); cleanup.push(proxy.close);
        expect(await connect(proxy.proxyUrl, 'claude.ai:443')).toBe(200);
        expect(seen).toEqual([{ authority: 'claude.ai:443', authorization: 'Basic dGVzdDpvbmx5' }]);
        expect(await connect(proxy.proxyUrl, 'api.anthropic.com:443')).toBe(403);
        expect(seen).toHaveLength(1);
    });
    it('rejects authentication DNS resolving to a private address', async () => {
        const proxy = await startPiiEgress({ lookup: async () => [{ address: '127.0.0.1', family: 4 }] }); cleanup.push(proxy.close);
        expect(await connect(proxy.proxyUrl, 'claude.ai:443')).toBe(403);
    });
});

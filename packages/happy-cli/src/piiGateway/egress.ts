import { createServer, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { createConnection, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { resolveConnectTarget } from '../sandbox/egressProxy';

// Existing sandbox authentication hosts. Actual refresh acceptance remains T20b;
// model and telemetry hosts are never permitted by this allowlist.
const AUTH_DOMAINS = ['claude.ai', 'platform.claude.com'];
interface Options {
    originalProxy?: string;
    lookup?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
}

export async function startPiiEgress(options: Options = {}) {
    const original = options.originalProxy ? new URL(options.originalProxy) : undefined;
    if (original && (!['http:', 'https:'].includes(original.protocol) || !['', '/'].includes(original.pathname) || original.search || original.hash)) {
        throw new Error('pii-unsupported-proxy');
    }
    const sockets = new Set<Duplex>();
    const track = (socket: Duplex) => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); return socket; };
    const server = createServer((_request, response) => { response.writeHead(403); response.end(); });
    server.on('connect', (request, client, head) => {
        track(client);
        client.on('error', () => client.destroy());
        const deny = () => { if (!client.destroyed) client.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'); };
        const authority = request.url ?? '';
        (client as Socket).setTimeout(10_000, () => client.destroy());
        void resolveConnectTarget(authority, AUTH_DOMAINS, options.lookup).then(target => {
            if (client.destroyed) return;
            const pipe = (remote: Duplex, initial: Buffer = Buffer.alloc(0)) => {
                track(remote);
                remote.on('error', () => client.destroy()).on('close', () => client.destroy());
                client.once('close', () => remote.destroy());
                (client as Socket).setTimeout(120_000);
                if ('setTimeout' in remote) (remote as Socket).setTimeout(120_000, () => remote.destroy());
                client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
                if (initial.length) client.write(initial);
                if (head.length) remote.write(head);
                client.pipe(remote).pipe(client);
            };
            if (!original) {
                const remote = createConnection(target);
                track(remote);
                remote.setTimeout(10_000, () => remote.destroy());
                client.once('close', () => remote.destroy());
                remote.once('error', deny);
                remote.once('connect', () => pipe(remote));
                return;
            }
            const headers: Record<string, string> = { host: authority };
            if (original.username || original.password) headers['proxy-authorization'] = 'Basic ' + Buffer.from(`${decodeURIComponent(original.username)}:${decodeURIComponent(original.password)}`).toString('base64');
            const connect = original.protocol === 'https:' ? httpsRequest : httpRequest;
            const req = connect({ protocol: original.protocol, hostname: original.hostname, port: original.port || undefined,
                method: 'CONNECT', path: authority, headers, timeout: 10_000 });
            client.once('close', () => req.destroy());
            req.once('timeout', () => req.destroy());
            req.once('error', deny);
            req.once('response', response => { response.resume(); deny(); });
            req.once('connect', (response, remote, initial) => {
                if (response.statusCode !== 200 || client.destroyed) { remote.destroy(); deny(); return; }
                pipe(remote, initial);
            });
            req.end();
        }).catch(deny);
    });
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); }); });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('pii-egress-listen-failed');
    const proxyUrl = `http://127.0.0.1:${address.port}`;
    return { proxyUrl, environment: {
        HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, ALL_PROXY: proxyUrl,
        http_proxy: proxyUrl, https_proxy: proxyUrl, all_proxy: proxyUrl,
        NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
    }, close: () => new Promise<void>(resolve => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve()); server.closeAllConnections();
    }) };
}

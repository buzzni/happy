import { request as httpRequest } from 'node:http';
import { Agent, request as httpsRequest } from 'node:https';
import { connect as tlsConnect } from 'node:tls';
import type { AxiosRequestConfig } from 'axios';

function proxyFor(target: URL): string | undefined {
    const port = target.port || '443';
    const noProxy = process.env.no_proxy || process.env.NO_PROXY || '';
    for (const entry of noProxy.toLowerCase().split(/[\s,]+/).filter(Boolean)) {
        if (entry === '*') return;
        const match = /^(.*?)(?::(\d+))?$/.exec(entry)!;
        if (match[2] && match[2] !== port) continue;
        const host = match[1].replace(/^\*\./, '.');
        if (host.startsWith('.') ? target.hostname.endsWith(host) : target.hostname === host) return;
    }
    return process.env.https_proxy || process.env.HTTPS_PROXY || process.env.all_proxy || process.env.ALL_PROXY || undefined;
}

/** HTTPS always keeps provider credentials inside TLS, including through an HTTP proxy. */
export async function upstreamTransport(target: URL, signal: AbortSignal): Promise<{ config: AxiosRequestConfig; close(): void }> {
    const none = { config: {}, close() {} };
    // Axios's ordinary HTTP proxy handling is appropriate only for HTTP targets.
    if (target.protocol !== 'https:') return none;
    const address = proxyFor(target);
    if (!address) return { ...none, config: { proxy: false } };
    const proxy = new URL(address);
    if (!['http:', 'https:'].includes(proxy.protocol) || !['', '/'].includes(proxy.pathname) || proxy.search || proxy.hash) throw new Error('pii-unsupported-proxy');
    const authority = `${target.hostname}:${target.port || '443'}`;
    const headers: Record<string, string> = { host: authority };
    if (proxy.username || proxy.password) headers['proxy-authorization'] = 'Basic ' + Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64');
    const connect = proxy.protocol === 'https:' ? httpsRequest : httpRequest;
    return new Promise((resolve, reject) => {
        const request = connect({ protocol: proxy.protocol, hostname: proxy.hostname, port: proxy.port || undefined,
            method: 'CONNECT', path: authority, headers, signal });
        request.once('error', reject);
        request.once('response', response => { response.destroy(); reject(new Error('pii-proxy-connect')); });
        request.once('connect', (response, socket, head) => {
            if (response.statusCode !== 200 || signal.aborted) { socket.destroy(); reject(new Error('pii-proxy-connect')); return; }
            if (head.length) socket.unshift(head);
            const secure = tlsConnect({ socket, servername: target.hostname, rejectUnauthorized: true });
            const abort = () => secure.destroy(new Error('pii-upstream-aborted'));
            signal.addEventListener('abort', abort, { once: true });
            secure.once('close', () => signal.removeEventListener('abort', abort));
            secure.once('error', reject);
            secure.once('secureConnect', () => {
                const agent = new Agent({ keepAlive: false });
                agent.createConnection = () => secure;
                resolve({ config: { proxy: false, httpsAgent: agent }, close() { agent.destroy(); secure.destroy(); } });
            });
        });
        request.end();
    });
}

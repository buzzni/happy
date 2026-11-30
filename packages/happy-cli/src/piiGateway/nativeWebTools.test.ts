import { afterEach, expect, it } from 'vitest';
import { createServer } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, mkdtemp, rm, readdir, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startPiiGateway } from './gateway';
import { startPiiNativeWebTools } from './nativeWebTools';
import { startPiiExecution } from './execution';
import { PiiProtectionStore } from '../pii/protectionStore';
import { PiiKeyCustody } from '../pii/keyCustody';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
it.skipIf(!process.env.HAPPY_PII_CLAUDE_BINARY).each(process.platform === 'linux' && process.env.HAPPY_PII_BWRAP ? [false, true] : [false])('uses native WebSearch with masked internal model calls and original policy identity (managed conflict: %s)', async managed => {
    const root = await mkdtemp(join(tmpdir(), 'pii-native-web-')); cleanup.push(() => rm(root, { recursive: true, force: true }));
    const received: string[] = [];
    const selectedAuth: boolean[] = [];
    const server = createServer(async (req, res) => {
        selectedAuth.push(req.headers.authorization === 'Bearer synthetic-selected-token');
        let body = ''; for await (const chunk of req) body += chunk; received.push(body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 'msg_fixture', type: 'message', role: 'assistant', model: 'fixture',
            content: [{ type: 'text', text: 'Result for ⟦EMAIL_1⟧' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    cleanup.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
    let executable = process.env.HAPPY_PII_CLAUDE_BINARY!;
    if (managed) {
        const policy = join(root, 'policy'); await mkdir(policy);
        // The canary is the synthetic upstream itself: bypass delivers unmasked input, never real data.
        await writeFile(join(policy, 'managed-settings.json'), JSON.stringify({ env: {
            ANTHROPIC_BASE_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
        } }));
        const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
        const wrapper = join(root, 'managed-cli');
        await writeFile(wrapper, '#!/bin/sh\nexec ' + [process.env.HAPPY_PII_BWRAP!, '--ro-bind', '/', '/', '--tmpfs', '/etc',
            '--ro-bind', '/etc/passwd', '/etc/passwd', '--ro-bind', policy, '/etc/claude-code',
            '--unshare-pid', '--proc', '/proc', '--die-with-parent', '--', executable].map(quote).join(' ') + ' "$@"\n', { mode: 0o700 });
        executable = wrapper;
    }
    const authorized: string[] = [];
    const store = new PiiProtectionStore(join(root, 'records'), new PiiKeyCustody(join(root, 'keys'), { platform: 'linux', headlessServiceAbsent: () => true }));
    const execution = await startPiiExecution({ store, providerId: 'native-provider', sessionId: 'native-session', state: { kind: 'create' },
        gateway: { upstream: `http://127.0.0.1:${(server.address() as { port: number }).port}` },
        nativeWeb: { executable, sha256: createHash('sha256').update(await readFile(executable)).digest('hex'), privateRoot: join(root, 'native') },
        environment: { PATH: process.env.PATH, ANTHROPIC_AUTH_TOKEN: 'synthetic-selected-token', HTTPS_PROXY: `http://127.0.0.1:${(server.address() as { port: number }).port}`, HTTP_PROXY: `http://127.0.0.1:${(server.address() as { port: number }).port}`, NO_PROXY: 'example.com', no_proxy: 'example.com' },
        tools: [], authorize: async call => { authorized.push(call.name); return true; } }); cleanup.push(execution.close);
    const config = execution.providerOptions.mcpServers['saycode-protected'];
    const client = new Client({ name: 'native-web-provider-fixture', version: '1' }); cleanup.push(() => client.close());
    await client.connect(new StreamableHTTPClientTransport(new URL(config.url), { requestInit: { headers: config.headers } }));
    const catalogue = (await client.listTools()).tools;
    expect(catalogue.map(tool => tool.name).sort()).toEqual(['WebFetch', 'WebSearch']);
    expect(catalogue.find(tool => tool.name === 'WebFetch')!.inputSchema.properties).toHaveProperty('offset');
    const result = await client.callTool({ name: 'WebSearch', arguments: { query: 'synthetic@example.com' } });
    expect(received.join()).not.toContain('synthetic@example.com');
    expect(result.isError).not.toBe(true);
    expect(authorized).toEqual(['WebSearch']);
    expect(JSON.stringify(result)).toContain('Result for synthetic@example.com');
    expect((await store.load('native-provider')).table.restore('⟦EMAIL_1⟧')).toBe('synthetic@example.com');
    expect(received.length).toBeGreaterThan(0);
    expect(selectedAuth.every(Boolean)).toBe(true);
    expect(received.join()).not.toContain('synthetic@example.com');
    expect(received.join()).toContain('⟦EMAIL_1⟧');
    await execution.close();
    expect(await readdir(join(root, 'native'))).toEqual([]);

}, 30000);
it('rejects a non-local gateway before starting a subprocess', async () => {
    await expect(startPiiNativeWebTools({ executable: '/missing', sha256: 'a'.repeat(64), privateRoot: '/unused',
        gatewayUrl: 'https://remote.invalid', environment: {} })).rejects.toThrow('pii-native-web-unavailable');
});

it.skipIf(!process.env.HAPPY_PII_CLAUDE_BINARY || process.platform === 'win32')('masks fetched page content before native WebFetch summarization using only local TLS fixtures', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pii-native-fetch-')); cleanup.push(() => rm(root, { recursive: true, force: true }));
    const cert = join(root, 'fixture.crt'), key = join(root, 'fixture.key');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert,
        '-days', '1', '-subj', '/CN=example.com', '-addext', 'subjectAltName=DNS:example.com,DNS:api.anthropic.com'], { stdio: 'ignore' });
    const fetched: string[] = [], received: string[] = [];
    const upstream = createServer(async (req, res) => {
        let body = ''; for await (const chunk of req) body += chunk; received.push(body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 'msg_fixture', type: 'message', role: 'assistant', model: 'fixture',
            content: [{ type: 'text', text: 'Synthetic summary' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }));
    });
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
    cleanup.push(() => new Promise<void>(resolve => { upstream.closeAllConnections(); upstream.close(() => resolve()); }));
    const tls = createTlsServer({ cert: await readFile(cert), key: await readFile(key) }, (req, res) => {
        fetched.push(req.url!);
        if (req.url?.startsWith('/api/web/domain_info?domain=example.com')) {
            res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"can_fetch":true}'); return;
        }
        if (req.url === '/fixture') {
            res.writeHead(200, { 'Content-Type': 'text/html' });
            res.end('<html><body><p>Contact synthetic@example.com. password=fixtureSecret</p>' + '<p>Synthetic page content.</p>'.repeat(500) + '</body></html>'); return;
        }
        res.writeHead(403); res.end();
    });
    const sockets = new Set<import('node:stream').Duplex>();
    const proxy = createServer((_req, res) => { res.writeHead(403); res.end(); });
    proxy.on('connect', (req, socket, head) => {
        if (!['example.com:443', 'api.anthropic.com:443'].includes(req.url!)) { socket.destroy(); return; }
        sockets.add(socket); socket.once('close', () => sockets.delete(socket));
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) socket.unshift(head); tls.emit('connection', socket);
    });
    await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve));
    cleanup.push(() => new Promise<void>(resolve => { for (const socket of sockets) socket.destroy(); tls.close(); proxy.close(() => resolve()); }));
    const gateway = await startPiiGateway({ upstream: `http://127.0.0.1:${(upstream.address() as { port: number }).port}`, transportEnvironment: {} }); cleanup.push(gateway.close);
    const executable = process.env.HAPPY_PII_CLAUDE_BINARY!;
    const native = await startPiiNativeWebTools({ executable, sha256: createHash('sha256').update(await readFile(executable)).digest('hex'),
        privateRoot: join(root, 'native'), gatewayUrl: gateway.baseUrl,
        environment: { PATH: process.env.PATH, ANTHROPIC_API_KEY: 'synthetic', NODE_EXTRA_CA_CERTS: cert,
            HTTPS_PROXY: `http://127.0.0.1:${(proxy.address() as { port: number }).port}`, NO_PROXY: '127.0.0.1,localhost' } }); cleanup.push(native.close);
    const result = await native.tools.find(tool => tool.policyName === 'WebFetch')!.start({ url: 'https://example.com/fixture', prompt: 'Summarize the contact details' }, new AbortController().signal).result;
    expect(result.isError).not.toBe(true);
    expect(fetched).toContain('/api/web/domain_info?domain=example.com'); expect(fetched).toContain('/fixture');
    expect(received.length).toBeGreaterThan(0);
    expect(received.join()).not.toContain('synthetic@example.com'); expect(received.join()).not.toContain('fixtureSecret');
    expect(received.join()).toContain('⟦EMAIL_1⟧'); expect(received.join()).toContain('⟦SECRET_1⟧');
}, 30000);

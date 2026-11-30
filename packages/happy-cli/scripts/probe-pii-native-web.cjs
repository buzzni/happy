// Synthetic-only native web acceptance. No provider service or real credential is used.
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { createServer: createTlsServer } = require('node:https');
const { readFile, mkdtemp, rm } = require('node:fs/promises');
const { createHash } = require('node:crypto');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const [bundle, executable, certificate, privateKey] = process.argv.slice(2);
const { startPiiGateway, startPiiNativeWebTools } = require(bundle);
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = server => `http://127.0.0.1:${server.address().port}`;
const close = server => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); });
(async () => {
  const root = await mkdtemp(join(tmpdir(), 'pii-native-web-probe-'));
  const requests = [], pages = [], sockets = new Set();
  let gateway, native, upstream, proxy, tls;
  let plaintextProxyRequests = 0;
  try {
    upstream = createServer(async (req, res) => {
      let raw = ''; for await (const chunk of req) raw += chunk;
      requests.push(JSON.parse(raw));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'msg_fixture', type: 'message', role: 'assistant', model: 'fixture',
        content: [{ type: 'text', text: 'Synthetic result for ⟦EMAIL_1⟧' }], stop_reason: 'end_turn', stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 } }));
    });
    await listen(upstream);
    tls = createTlsServer({ cert: await readFile(certificate), key: await readFile(privateKey) }, (req, res) => {
      pages.push(req.url);
      if (req.url === '/api/web/domain_info?domain=example.com') {
        res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"can_fetch":true}'); return;
      }
      if (req.url === '/fixture') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html><body>synthetic@example.com password=fixtureSecret' + '<p>Synthetic content.</p>'.repeat(500) + '</body></html>'); return;
      }
      res.writeHead(403); res.end();
    });
    proxy = createServer((_req, res) => { plaintextProxyRequests++; res.writeHead(403); res.end(); });
    proxy.on('connect', (req, socket, head) => {
      if (!['example.com:443', 'api.anthropic.com:443'].includes(req.url)) { socket.destroy(); return; }
      sockets.add(socket); socket.once('close', () => sockets.delete(socket));
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) socket.unshift(head); tls.emit('connection', socket);
    });
    await listen(proxy);
    gateway = await startPiiGateway({ upstream: base(upstream), transportEnvironment: {} });
    native = await startPiiNativeWebTools({ executable,
      sha256: createHash('sha256').update(await readFile(executable)).digest('hex'), privateRoot: join(root, 'native'), gatewayUrl: gateway.baseUrl,
      environment: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR,
        ANTHROPIC_API_KEY: 'synthetic-not-real', NODE_EXTRA_CA_CERTS: certificate,
        HTTPS_PROXY: base(proxy), HTTP_PROXY: base(proxy), NO_PROXY: 'internal.example', no_proxy: 'different.example' } });
    assert.deepEqual(native.tools.map(tool => tool.policyName).sort(), ['WebFetch', 'WebSearch']);
    const search = await native.tools.find(tool => tool.policyName === 'WebSearch').start(
      { query: 'synthetic@example.com', allowed_domains: ['example.com'] }, new AbortController().signal).result;
    assert.notEqual(search.isError, true); assert.match(JSON.stringify(search), /Synthetic result for synthetic@example.com/);
    assert(requests.some(request => request.tools?.some(tool => tool.allowed_domains?.includes('example.com'))));
    const beforeFetch = requests.length;
    const fetched = await native.tools.find(tool => tool.policyName === 'WebFetch').start(
      { url: 'https://example.com/fixture', prompt: 'Summarize the contact details' }, new AbortController().signal).result;
    assert.notEqual(fetched.isError, true); assert(requests.length > beforeFetch);
    assert(pages.includes('/fixture')); assert(pages.includes('/api/web/domain_info?domain=example.com'));
    const raw = JSON.stringify(requests); assert(!raw.includes('synthetic@example.com')); assert(!raw.includes('fixtureSecret'));
    assert(raw.includes('⟦EMAIL_1⟧')); assert(raw.includes('⟦SECRET_1⟧'));
    assert.equal(plaintextProxyRequests, 0);
    console.log(JSON.stringify({ plaintextProxyRequests, platform: process.platform, node: process.version, nativeSearch: true, domainFilter: true,
      nativeFetch: true, pageMasking: true, modelRequests: requests.length, realProviderCalls: false }));
  } finally {
    await native?.close(); await gateway?.close();
    for (const socket of sockets) socket.destroy(); tls?.close();
    if (proxy) await close(proxy); if (upstream) await close(upstream);
    await rm(root, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });

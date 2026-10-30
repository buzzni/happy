import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { mkdtemp, rm, lstat } from 'node:fs/promises';
import { PiiPrivateFiles } from '../pii/privateFiles';
import { ensureLocalProxyBypass } from '../claude/utils/proxyBypass';
import { piiMcpTools } from './mcpTools';
import type { PiiHostTool } from './toolBroker';

/** Native tool semantics, not a substitute web service. Each helper owns a temporary directory beneath the caller's privateRoot.
 * The selected credential is local; every native helper model call uses the same session gateway.
 * Cancellation without a completed MCP result remains unproven and fences the calling broker.
 * OS containment and live OAuth/config acceptance still gate production activation.
 */
export async function startPiiNativeWebTools(options: {
    executable: string; sha256: string; privateRoot: string; gatewayUrl: string; environment: NodeJS.ProcessEnv; timeoutMs?: number;
}): Promise<{ tools: PiiHostTool[]; close: () => Promise<void> }> {
    options = { ...options, environment: { ...options.environment } };
    let client: Client | undefined; let transport: StdioClientTransport | undefined;
    let workRoot: string | undefined;
    let childClosed: Promise<void> = Promise.resolve();
    let closing: Promise<void> | undefined;
    const close = (): Promise<void> => closing ??= (async () => {
        const results = await Promise.allSettled([client?.close(), transport?.close()]);
        if (results.some(result => result.status === 'rejected')) throw new Error('pii-native-web-close-failed');
        // SDK close may return immediately after SIGKILL; wait for the actual stdio child close event.
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            await Promise.race([childClosed, new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => reject(new Error('pii-native-web-close-failed')), 5000);
            })]);
        } finally { if (timer) clearTimeout(timer); }
        if (workRoot) await rm(workRoot, { recursive: true, force: true });
    })();
    try {
        const gateway = new URL(options.gatewayUrl);
        if (gateway.protocol !== 'http:' || gateway.hostname !== '127.0.0.1' || !gateway.port || gateway.username || gateway.password
            || gateway.search || gateway.hash || !isAbsolute(options.executable) || !/^[a-f0-9]{64}$/.test(options.sha256)) throw new Error();
        const stat = await lstat(options.executable);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 512 * 1024 * 1024
            || (process.platform !== 'win32' && (stat.mode & 0o022))) throw new Error();
        const digest = createHash('sha256');
        for await (const chunk of createReadStream(options.executable)) digest.update(chunk);
        if (digest.digest('hex') !== options.sha256) throw new Error();
        const files = new PiiPrivateFiles(options.privateRoot); await files.ensure();
        workRoot = await mkdtemp(join(options.privateRoot, 'web-'));
        // No project/user settings, plugins, cloud provider selectors or inherited MCP configuration.
        const environment: Record<string, string> = {};
        for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT', 'TMPDIR', 'TEMP', 'TMP',
            'HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'all_proxy', 'no_proxy',
            'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN']) {
            if (options.environment[key] !== undefined) environment[key] = options.environment[key]!;
        }
        // The helper sends plaintext model input to the loopback gateway. Never let the
        // host proxy observe it before masking; normalize both spellings used by HTTP stacks.
        ensureLocalProxyBypass(environment);
        Object.assign(environment, { HOME: workRoot, USERPROFILE: workRoot, APPDATA: workRoot, LOCALAPPDATA: workRoot, CLAUDE_CONFIG_DIR: workRoot,
            ANTHROPIC_BASE_URL: options.gatewayUrl, CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
            DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', DISABLE_AUTOUPDATER: '1' });
        transport = new StdioClientTransport({ command: options.executable,
            args: ['--mcp-config', '{"mcpServers":{}}', '--strict-mcp-config', '--setting-sources', '', 'mcp', 'serve'],
            cwd: workRoot, env: environment, stderr: 'ignore' });
        childClosed = new Promise<void>(resolve => { transport!.onclose = resolve; });
        client = new Client({ name: 'saycode-native-web', version: '1' });
        await client.connect(transport, { timeout: 15000 });
        const catalogue = await piiMcpTools(client, 'saycode-native-web', options.timeoutMs);
        const tools = ['WebFetch', 'WebSearch'].map(name => {
            const tool = catalogue.find(tool => tool.policyName === `mcp__saycode-native-web__${name}`);
            if (!tool) throw new Error();
            // Only this factory may borrow native policy identity: its peer is the hash-pinned local CLI.
            return { ...tool, policyName: name, definition: { ...tool.definition, name } };
        });
        return { tools, close };
    } catch { await close().catch(() => {}); throw new Error('pii-native-web-unavailable'); }
}

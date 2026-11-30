import { bindNativeReadProof } from './nativeReadProof';
import { readPiiIsolatedFile } from './isolatedRead';
import type { ReadProofResolver } from '../pii/readContext';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { SandboxConfig } from '../persistence';
import { preparePiiSandboxProcess } from './sandboxProcess';
import { SandboxMcpTransport } from './sandboxMcpTransport';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { mkdtemp, rm, lstat } from 'node:fs/promises';
import { PiiPrivateFiles } from '../pii/privateFiles';
import { ensureLocalProxyBypass } from '../claude/utils/proxyBypass';
import { piiMcpTools } from './mcpTools';
import { PII_PROVIDER_AUTH_KEYS, PII_PROVIDER_TELEMETRY_ENV } from './providerQuery';
import type { PiiHostTool } from './toolBroker';

/** Native tool semantics, not a substitute web service. Each helper owns a temporary directory beneath the caller's privateRoot.
 * The selected credential is local; every native helper model call uses the same session gateway.
 * Cancellation without a completed MCP result remains unproven and fences the calling broker.
 * OS containment and live OAuth/config acceptance still gate production activation.
 */
export async function startPiiNativeWebTools(options: {
    executable: string; sha256: string; privateRoot: string; gatewayUrl: string; environment: NodeJS.ProcessEnv; timeoutMs?: number;
    nativeFiles?: boolean;
    mandatorySandbox?: { sessionPath: string; config: SandboxConfig };
}): Promise<{ tools: PiiHostTool[]; readProof?: ReadProofResolver; close: () => Promise<void> }> {
    options = { ...options, environment: { ...options.environment }, mandatorySandbox: options.mandatorySandbox && structuredClone(options.mandatorySandbox) };
    let client: Client | undefined; let transport: Transport | undefined;
    let workRoot: string | undefined;
    let nativeRead: ReturnType<typeof bindNativeReadProof> | undefined;
    let sandbox: Awaited<ReturnType<typeof preparePiiSandboxProcess>> | undefined;
    let childClosed: Promise<void> = Promise.resolve();
    let closing: Promise<void> | undefined;
    const close = (): Promise<void> => closing ??= (async () => {
        await nativeRead?.tool.close?.();
        const results = await Promise.allSettled([client?.close(), transport?.close()]);
        if (results.some(result => result.status === 'rejected')) throw new Error('pii-native-web-close-failed');
        // SDK close may return immediately after SIGKILL; wait for the actual stdio child close event.
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            await Promise.race([childClosed, new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => reject(new Error('pii-native-web-close-failed')), 5000);
            })]);
        } finally { if (timer) clearTimeout(timer); }
        await sandbox?.close();
        if (workRoot) await rm(workRoot, { recursive: true, force: true });
    })();
    try {
        if (options.nativeFiles && !options.mandatorySandbox) throw new Error();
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
            'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']) {
            if (options.environment[key] !== undefined) environment[key] = options.environment[key]!;
        }
        // The helper sends plaintext model input to the loopback gateway. Never let the
        // host proxy observe it before masking; normalize both spellings used by HTTP stacks.
        ensureLocalProxyBypass(environment);
        Object.assign(environment, { HOME: workRoot, USERPROFILE: workRoot, APPDATA: workRoot, LOCALAPPDATA: workRoot, CLAUDE_CONFIG_DIR: workRoot,
            ANTHROPIC_BASE_URL: options.gatewayUrl, CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
            DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', DISABLE_AUTOUPDATER: '1' });
        // Freeze provider selectors and credentials across settings loading. Do not place
        // credentials in --settings JSON argv; use the helper's existing private lifetime.
        const pinned: Record<string, string> = Object.fromEntries(PII_PROVIDER_AUTH_KEYS.map(key => [key, '']));
        for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']) pinned[key] = environment[key] ?? '';
        Object.assign(pinned, PII_PROVIDER_TELEMETRY_ENV, { ANTHROPIC_BASE_URL: options.gatewayUrl,
            CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
            DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', DISABLE_AUTOUPDATER: '1' });
        Object.assign(environment, pinned);
        const args = ['--mcp-config', '{"mcpServers":{}}', '--strict-mcp-config', '--setting-sources', '', 'mcp', 'serve'];
        if (options.mandatorySandbox) {
            // The helper's ordinary web requests retain the installation proxy. Model
            // requests use the separate masked gateway channel in its private namespace.
            const proxy = new URL(environment.HTTPS_PROXY ?? environment.HTTP_PROXY ?? 'http://127.0.0.1:3128');
            if (proxy.protocol !== 'http:' || proxy.hostname !== '127.0.0.1' || proxy.port !== '3128' || proxy.username || proxy.password || proxy.pathname !== '/' || proxy.search || proxy.hash) throw new Error();
            Object.assign(environment, { HTTPS_PROXY: proxy.href, HTTP_PROXY: proxy.href, https_proxy: proxy.href, http_proxy: proxy.href, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' });
            sandbox = await preparePiiSandboxProcess({ sessionPath: options.mandatorySandbox.sessionPath,
                sandboxConfig: options.mandatorySandbox.config, stderr: 'pipe', ports: [Number(gateway.port), 3128], nativeSettings: { command: options.executable, apiKeyHelper: '', env: pinned } });
            const owned = sandbox;
            const isolated = new SandboxMcpTransport(() => owned.spawn({ command: options.executable, args,
                cwd: options.mandatorySandbox!.sessionPath, env: environment, signal: new AbortController().signal }));
            transport = isolated; childClosed = isolated.closed;
        } else {
            const settings = new PiiPrivateFiles(workRoot); await settings.ensure();
            await settings.write('provider-settings.json', Buffer.from(JSON.stringify({ apiKeyHelper: '', env: pinned })), true);
            transport = new StdioClientTransport({ command: options.executable,
                args: ['--settings', settings.path('provider-settings.json'), ...args], cwd: workRoot, env: environment, stderr: 'ignore' });
            childClosed = new Promise<void>(resolve => { transport!.onclose = resolve; });
        }
        client = new Client({ name: 'saycode-native-web', version: '1' });
        await client.connect(transport, { timeout: 15000 });
        const catalogue = await piiMcpTools(client, 'saycode-native-web', options.timeoutMs);
        const names = ['WebFetch', 'WebSearch', ...(options.nativeFiles ? ['Read', 'Edit', 'Write', 'NotebookEdit'] : [])];
        const tools = names.map(name => {
            const tool = catalogue.find(tool => tool.policyName === `mcp__saycode-native-web__${name}`);
            if (!tool) throw new Error();
            // Only this factory may borrow native policy identity: its peer is the hash-pinned local CLI.
            return { ...tool, policyName: name, definition: { ...tool.definition, name } };
        });
        if (options.nativeFiles) {
            const index = tools.findIndex(tool => tool.policyName === 'Read');
            nativeRead = bindNativeReadProof(tools[index], input => readPiiIsolatedFile({ ...input, cwd: options.mandatorySandbox!.sessionPath, spawn: sandbox!.spawn }));
            tools[index] = nativeRead.tool;
        }
        return { tools, readProof: nativeRead?.resolve, close };
    } catch { await close().catch(() => {}); throw new Error('pii-native-web-unavailable'); }
}

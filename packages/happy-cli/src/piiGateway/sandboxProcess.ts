import { PII_PROVIDER_AUTH_KEYS } from './providerQuery';
import { realpathSync } from 'node:fs';
import type { SpawnedProcess, SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import type { SandboxConfig } from '../persistence';
import { configuration } from '../configuration';
import { prepareClaudeProcessSandbox } from '../sandbox/claudeProcessSandbox';
import { checkProxyReachable, checkSandboxPrerequisites } from '../sandbox/sandboxPreflight';
import { watchSandboxNamespace } from '../sandbox/namespaceExit';
import { startSandboxRelaySocket } from './sandboxRelaySocket';
import { PII_SANDBOX_BOOTSTRAP } from './sandboxBootstrap';

/** Host-owned factory. Gateway/upstream must independently retain the installation
 * proxy policy. This adapter does not authorize daemon admission or host tools.
 */
const relayable = (config: SandboxConfig | undefined): config is SandboxConfig =>
    !!config?.enabled && config.networkMode === 'allowed' && !config.deniedDomains.length;

export async function preparePiiSandboxProcess(input: Parameters<typeof prepareClaudeProcessSandbox>[0] & { ports: readonly number[]; nativeSettings?: { command: string; apiKeyHelper: string; env: Record<string, string> } }) {
    if (!relayable(input.sandboxConfig)) throw new Error('pii-sandbox-policy');
    const ports = [...input.ports];
    const settings = input.nativeSettings && structuredClone(input.nativeSettings);
    const relay = await startSandboxRelaySocket({ ports });
    let sandbox: Awaited<ReturnType<typeof prepareClaudeProcessSandbox>>;
    try { sandbox = await prepareClaudeProcessSandbox({ ...input, mcpSocketPath: relay.path,
        sandboxConfig: { ...input.sandboxConfig, networkMode: 'blocked' } }); }
    catch (error) { await relay.close(); throw error; }
    let closed = false, closing: Promise<void> | undefined;
    return { claudeConfigDir: sandbox.claudeConfigDir, spawn(options: SpawnOptions) {
        if (closed || options.signal.aborted || !options.command.startsWith('/') || options.args.some(arg => arg.includes('\0'))) throw new Error('pii-sandbox-unavailable');
        // Preserve the launcher's HOME/config/path and prevent runtime-loader injection.
        const env = Object.fromEntries(Object.entries(options.env).filter(([key, value]) => value !== undefined &&
            (PII_PROVIDER_AUTH_KEYS.includes(key) || /^(?:ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_BASE_URL|CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST|(?:HTTP|HTTPS|ALL|NO)_PROXY|CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC|DISABLE_TELEMETRY|DISABLE_ERROR_REPORTING|DISABLE_AUTOUPDATER|CLAUDE_CODE_ENABLE_TELEMETRY|OTEL_LOG_USER_PROMPTS|OTEL_LOG_TOOL_DETAILS|OTEL_SDK_DISABLED)$/i.test(key))));
        const frame = Buffer.from(JSON.stringify({ path: relay.path, token: relay.token.toString('hex'), ports,
            command: options.command, args: options.args, env, settings: settings?.command === options.command ? { apiKeyHelper: settings.apiKeyHelper, env: settings.env } : undefined }) + '\n');
        if (frame.length > 4 * 1024 * 1024) throw new Error('pii-sandbox-unavailable');
        const child = sandbox.spawn({ ...options, command: '/usr/bin/node', args: ['-e', PII_SANDBOX_BOOTSTRAP], env: {} });
        if (!child.stdin) { child.kill('SIGTERM'); throw new Error('pii-sandbox-unavailable'); }
        child.stdin.write(frame); return child;
    }, close() {
        closed = true;
        // Keep the authenticated listener owned until the isolated process is gone.
        return closing ??= sandbox.close().then(() => relay.close());
    } };
}

/** Mandatory-policy provider isolation for a tool-less one-shot: the provider reaches only the masked gateway port.
 * `available` is the capability evidence; a supplied factory alone never advertises support.
 */
export function createPiiProviderIsolation(options: { sandboxConfig(): Promise<SandboxConfig | undefined>; platform?: NodeJS.Platform; closeTimeoutMs?: number;
    deps?: { realpath?: (path: string) => string; prerequisites?: typeof checkSandboxPrerequisites; proxyReachable?: typeof checkProxyReachable;
        watchNamespace?: (rootPid: number) => Pick<ReturnType<typeof watchSandboxNamespace>, 'exited' | 'stop'> } }) {
    const deps = options.deps ?? {};
    return {
        async available(cwd: string): Promise<boolean> {
            try {
                if ((options.platform ?? process.platform) !== 'linux' || !relayable(await options.sandboxConfig())) return false;
                const path = (deps.realpath ?? realpathSync)(cwd);
                if (path !== '/work' && !path.startsWith('/work/')) return false;
                (deps.prerequisites ?? checkSandboxPrerequisites)(undefined, configuration.happyHomeDir);
                await (deps.proxyReachable ?? checkProxyReachable)();
                return true;
            } catch { return false; }
        },
        async prepare(route: { gatewayUrl: string; cwd: string }) {
            const gateway = new URL(route.gatewayUrl);
            if (gateway.protocol !== 'http:' || gateway.hostname !== '127.0.0.1' || !gateway.port || gateway.username || gateway.password) throw new Error('pii-sandbox-policy');
            // The launcher preflight runs again here; availability is not reused as execution evidence.
            const sandbox = await preparePiiSandboxProcess({ sessionPath: route.cwd, sandboxConfig: await options.sandboxConfig(), stderr: 'pipe', ports: [Number(gateway.port)] });
            // The launcher exits when its outer bwrap does, before the PID namespace (and provider) finish dying,
            // so its exit is not cleanup evidence; the namespace init's own exit is.
            const namespaces: (ReturnType<NonNullable<typeof deps.watchNamespace>> | undefined)[] = [];
            const timeoutMs = options.closeTimeoutMs ?? 10_000;
            return {
                spawn(spawnOptions: SpawnOptions) {
                    const child = sandbox.spawn(spawnOptions);
                    namespaces.push(child.pid ? (deps.watchNamespace ?? watchSandboxNamespace)(child.pid) : undefined);
                    child.stderr?.resume(); // Provider diagnostics are discarded, never logged.
                    return child as unknown as SpawnedProcess; // The launcher child has piped stdin/stdout, as the SDK requires.
                },
                async close() {
                    const deadline = Date.now() + timeoutMs;
                    let timer: ReturnType<typeof setTimeout> | undefined;
                    try {
                        await Promise.race([sandbox.close(), new Promise<never>((_resolve, reject) => {
                            timer = setTimeout(() => reject(new Error('pii-sandbox-close-unconfirmed')), timeoutMs);
                        })]);
                    } catch (error) { for (const namespace of namespaces) namespace?.stop(); throw error; }
                    finally { clearTimeout(timer); }
                    const exited = await Promise.all(namespaces.map(namespace => namespace?.exited(Math.max(0, deadline - Date.now())) ?? false));
                    if (exited.some(value => !value)) throw new Error('pii-sandbox-close-unconfirmed');
                },
            };
        },
    };
}

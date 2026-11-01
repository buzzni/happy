import { PII_PROVIDER_AUTH_KEYS } from './providerQuery';
import type { SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import { prepareClaudeProcessSandbox } from '../sandbox/claudeProcessSandbox';
import { startSandboxRelaySocket } from './sandboxRelaySocket';
import { PII_SANDBOX_BOOTSTRAP } from './sandboxBootstrap';

/** Host-owned factory. Gateway/upstream must independently retain the installation
 * proxy policy. This adapter does not authorize daemon admission or host tools.
 */
export async function preparePiiSandboxProcess(input: Parameters<typeof prepareClaudeProcessSandbox>[0] & { ports: readonly number[]; nativeSettings?: { command: string; apiKeyHelper: string; env: Record<string, string> } }) {
    if (!input.sandboxConfig?.enabled || input.sandboxConfig.networkMode !== 'allowed' || input.sandboxConfig.deniedDomains.length) throw new Error('pii-sandbox-policy');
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

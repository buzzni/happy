import type { SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import { CLAUDE_AUTH_OVERRIDE_ENV_KEYS } from '../claude/utils/claudeAuthOverrideEnv';
import { createPiiBackgroundShellTools } from './backgroundShellTools';
import { startPiiNativeWebTools } from './nativeWebTools';
import { startPiiSession } from './session';
import { startPiiEgress } from './egress';
import { startPiiToolBroker } from './toolBroker';

type Session = Parameters<typeof startPiiSession>[0];
type Broker = Parameters<typeof startPiiToolBroker>[0];
interface Options extends Session, Broker {
    /** The host's already selected credential/environment, before provider-only overrides. */
    environment: NodeJS.ProcessEnv;
    shell?: Omit<Parameters<typeof createPiiBackgroundShellTools>[0], 'environment'>;
    nativeWeb?: Pick<Parameters<typeof startPiiNativeWebTools>[0], 'executable' | 'sha256' | 'privateRoot'>;
}

// Credentials remain selected by the host. All other auth overrides can select a
// different provider route or override the gateway's credential headers.
const credentialKeys = new Set(['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']);
const forbiddenKeys = new Set<string>(CLAUDE_AUTH_OVERRIDE_ENV_KEYS.filter(key => key !== 'ANTHROPIC_BASE_URL' && !credentialKeys.has(key)));
function rejectProviderOverrides(environment: NodeJS.ProcessEnv): void {
    for (const [key, value] of Object.entries(environment)) {
        if (forbiddenKeys.has(key.toUpperCase()) && value) throw new Error('pii-provider-environment');
    }
}

/** Local composition only. Daemon activation still requires complete tool/platform acceptance. */
export async function startPiiExecution(options: Options) {
    const original = { ...options.environment };
    rejectProviderOverrides(original);
    // Never silently lose a corporate proxy because Windows supplied Https_Proxy.
    // Conflicting spellings have platform-dependent precedence: require one value.
    for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY']) {
        const matches = Object.entries(original).filter(([key, value]) => key.toUpperCase() === name && value !== undefined);
        if (new Set(matches.map(([, value]) => value)).size > 1) throw new Error('pii-provider-environment');
        for (const [key] of matches) delete original[key];
        if (matches.length) original[name] = original[name.toLowerCase()] = matches[0][1];
    }
    // Windows environment names are case-insensitive. Do not retain duplicate
    // spellings of values that the host pins below (including empty overrides).
    const providerSource = { ...original };
    for (const key of Object.keys(providerSource)) {
        if (forbiddenKeys.has(key.toUpperCase()) || /^(?:ANTHROPIC_BASE_URL|(?:HTTP|HTTPS|ALL|NO)_PROXY)$/i.test(key)) delete providerSource[key];
    }
    const originalProxy = original.https_proxy || original.HTTPS_PROXY || original.all_proxy || original.ALL_PROXY;
    let session: Awaited<ReturnType<typeof startPiiSession>> | undefined;
    let egress: Awaited<ReturnType<typeof startPiiEgress>> | undefined;
    let broker: Awaited<ReturnType<typeof startPiiToolBroker>> | undefined;
    let nativeWeb: Awaited<ReturnType<typeof startPiiNativeWebTools>> | undefined;
    let closed = false;
    let closing: Promise<boolean> | undefined;
    const close = (): Promise<boolean> => {
        if (closing) return closing;
        closed = true;
        closing = Promise.resolve().then(async () => {
            const results = await Promise.allSettled([session?.close(), egress?.close(), broker?.close(), nativeWeb?.close()]);
            return results.every(result => result.status === 'fulfilled' && result.value !== false);
        });
        return closing;
    };
    try {
        // Host routes stay separate; no global env mutation is allowed.
        egress = await startPiiEgress({ originalProxy });
        session = await startPiiSession({ ...options, gateway: { ...options.gateway, transportEnvironment: original } });
        if (options.nativeWeb) nativeWeb = await startPiiNativeWebTools({ ...options.nativeWeb, environment: original, gatewayUrl: session.baseUrl, timeoutMs: options.timeoutMs });
        const tools = [...options.tools, ...(nativeWeb?.tools ?? []), ...(options.shell ? createPiiBackgroundShellTools({ ...options.shell, environment: original }) : [])];
        broker = await startPiiToolBroker({ ...options, tools });
        broker.signal.addEventListener('abort', () => { void close(); }, { once: true });
        if (broker.signal.aborted) { await close(); throw new Error('pii-execution-unavailable'); }
        const providerEnvironment: NodeJS.ProcessEnv = Object.freeze({ ...providerSource, ...egress.environment,
            ANTHROPIC_BASE_URL: session.baseUrl, CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1',
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', DISABLE_AUTOUPDATER: '1' });
        const providerOptions = {
            tools: [] as string[], settingSources: [] as [], strictMcpConfig: true,
            mcpServers: { 'saycode-protected': { type: 'http' as const, url: broker.url, headers: { authorization: 'Bearer ' + broker.token } } },
            permissionMode: 'default' as const,
            // All permission decisions occur at the host broker, with original tool identities.
            allowedTools: tools.map(tool => `mcp__saycode-protected__${tool.definition.name}`),
        };
        const pinnedKeys = new Set([...Object.keys(egress.environment), 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST',
            'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'DISABLE_TELEMETRY', 'DISABLE_ERROR_REPORTING', 'DISABLE_AUTOUPDATER']);
        const pinnedUpper = new Set([...pinnedKeys].map(key => key.toUpperCase()));
        // Use at the SDK spawn callback, after SDK environment merging.
        // CLI file/inline settings are evaluated inside the child and are not checked here.
        // This validates routing only; it does not attest OS sandbox or CLI settings.
        const guardProviderSpawn = <T>(launch: (input: SpawnOptions) => T) => (input: SpawnOptions): T => {
            if (closed || input.signal.aborted) throw new Error('pii-execution-unavailable');
            const snapshot = { ...input, args: [...input.args], env: { ...input.env } };
            rejectProviderOverrides(snapshot.env);
            for (const key of pinnedKeys) {
                if (snapshot.env[key] !== providerEnvironment[key]) throw new Error('pii-provider-environment');
            }
            for (const key of Object.keys(snapshot.env)) {
                if (pinnedUpper.has(key.toUpperCase()) && !pinnedKeys.has(key)) throw new Error('pii-provider-environment');
            }
            return launch(snapshot);
        };
        return { providerEnvironment, providerOptions, guardProviderSpawn, close, isClosed: () => closed };
    } catch { await close(); throw new Error('pii-execution-unavailable'); }
}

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

/** Local composition only. Daemon activation still requires complete tool/platform acceptance. */
export async function startPiiExecution(options: Options) {
    const original = { ...options.environment };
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
        egress = await startPiiEgress({ originalProxy: original.https_proxy || original.HTTPS_PROXY || original.all_proxy || original.ALL_PROXY });
        session = await startPiiSession({ ...options, gateway: { ...options.gateway, transportEnvironment: original } });
        if (options.nativeWeb) nativeWeb = await startPiiNativeWebTools({ ...options.nativeWeb, environment: original, gatewayUrl: session.baseUrl, timeoutMs: options.timeoutMs });
        const tools = [...options.tools, ...(nativeWeb?.tools ?? []), ...(options.shell ? createPiiBackgroundShellTools({ ...options.shell, environment: original }) : [])];
        broker = await startPiiToolBroker({ ...options, tools });
        broker.signal.addEventListener('abort', () => { void close(); }, { once: true });
        if (broker.signal.aborted) { await close(); throw new Error('pii-execution-unavailable'); }
        const providerEnvironment: NodeJS.ProcessEnv = Object.freeze({ ...original, ...egress.environment,
            ANTHROPIC_BASE_URL: session.baseUrl, CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1',
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', DISABLE_AUTOUPDATER: '1' });
        const providerOptions = {
            tools: [] as string[], settingSources: [] as [], strictMcpConfig: true,
            mcpServers: { 'saycode-protected': { type: 'http' as const, url: broker.url, headers: { authorization: 'Bearer ' + broker.token } } },
            permissionMode: 'default' as const,
            // All permission decisions occur at the host broker, with original tool identities.
            allowedTools: tools.map(tool => `mcp__saycode-protected__${tool.definition.name}`),
        };
        return { providerEnvironment, providerOptions, close, isClosed: () => closed };
    } catch { await close(); throw new Error('pii-execution-unavailable'); }
}

import { createProviderToolGuard } from './providerToolGuard';
import type { ChildProcess } from 'node:child_process';
import type { SpawnOptions, Options as SdkOptions, SDKUserMessage, query } from '@anthropic-ai/claude-agent-sdk';
import { createProtectedQuery, PII_PROVIDER_AUTH_KEYS, PII_PROVIDER_TELEMETRY_ENV } from './providerQuery';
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
    nativeOrchestration?: boolean;
    shell?: Omit<Parameters<typeof createPiiBackgroundShellTools>[0], 'environment'>;
    nativeWeb?: Pick<Parameters<typeof startPiiNativeWebTools>[0], 'executable' | 'sha256' | 'privateRoot' | 'mandatorySandbox' | 'nativeFiles'>;
}

// Credentials remain selected by the host. All other auth overrides can select a
// different provider route or override the gateway's credential headers.
const credentialKeys = new Set(['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']);
const forbiddenKeys = new Set<string>(PII_PROVIDER_AUTH_KEYS.filter(key => key !== 'ANTHROPIC_BASE_URL' && !credentialKeys.has(key)));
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
        if (forbiddenKeys.has(key.toUpperCase()) || key.toUpperCase() in PII_PROVIDER_TELEMETRY_ENV || /^(?:ANTHROPIC_BASE_URL|(?:HTTP|HTTPS|ALL|NO)_PROXY)$/i.test(key)) delete providerSource[key];
    }
    const originalProxy = original.https_proxy || original.HTTPS_PROXY || original.all_proxy || original.ALL_PROXY;
    let session: Awaited<ReturnType<typeof startPiiSession>> | undefined;
    let egress: Awaited<ReturnType<typeof startPiiEgress>> | undefined;
    let broker: Awaited<ReturnType<typeof startPiiToolBroker>> | undefined;
    let nativeWeb: Awaited<ReturnType<typeof startPiiNativeWebTools>> | undefined;
    const children = new Set<ChildProcess>();
    const stopProvider = (child: ChildProcess): Promise<boolean> => new Promise(resolve => {
        if (child.exitCode !== null || child.signalCode !== null) { resolve(true); return; }
        let kill: ReturnType<typeof setTimeout>, deadline: ReturnType<typeof setTimeout>;
        const finish = (known: boolean) => { clearTimeout(kill); clearTimeout(deadline); child.removeListener('exit', exited); resolve(known); };
        const exited = () => finish(true);
        child.once('exit', exited);
        kill = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* Deadline retains listeners. */ } }, 1000);
        deadline = setTimeout(() => finish(false), 5000);
        try { child.kill('SIGTERM'); } catch { /* Require actual exit evidence. */ }
    });
    const lifetime = new AbortController();
    let closed = false;
    let closing: Promise<boolean> | undefined;
    const close = (): Promise<boolean> => {
        if (closing) return closing;
        closed = true;
        lifetime.abort();
        closing = Promise.resolve().then(async () => {
            const revocation = broker?.revoke(); // Fence tool admission without freeing its port.
            const stopped = await Promise.all([...children].map(stopProvider));
            const revoked = await revocation;
            // A still-live child retains its route and credential. Do not free the
            // loopback ports for another local process until it has exited.
            if (stopped.some(known => !known) || revoked === false) return false;
            try { await nativeWeb?.close(); } catch { return false; }
            const results = await Promise.allSettled([session?.close(), egress?.close(), broker?.close()]);
            return results.every(result => result.status === 'fulfilled' && result.value !== false);
        });
        return closing;
    };
    try {
        // Host routes stay separate; no global env mutation is allowed.
        egress = await startPiiEgress({ originalProxy });
        session = await startPiiSession({ ...options, readProof: (id, path, text) => nativeWeb?.readProof?.(id, path, text) ?? options.readProof?.(id, path, text), gateway: { ...options.gateway, transportEnvironment: original } });
        if (options.nativeWeb) nativeWeb = await startPiiNativeWebTools({ ...options.nativeWeb, environment: original, gatewayUrl: session.baseUrl, timeoutMs: options.timeoutMs });
        const tools = [...options.tools, ...(nativeWeb?.tools ?? []), ...(options.shell ? createPiiBackgroundShellTools({ ...options.shell, environment: original }) : [])];
        broker = await startPiiToolBroker({ ...options, tools });
        broker.signal.addEventListener('abort', () => { void close(); }, { once: true });
        if (broker.signal.aborted) { await close(); throw new Error('pii-execution-unavailable'); }
        const providerEnvironment: NodeJS.ProcessEnv = Object.freeze({ ...providerSource, ...egress.environment, ...PII_PROVIDER_TELEMETRY_ENV,
            ANTHROPIC_BASE_URL: session.baseUrl, CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1',
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', DISABLE_AUTOUPDATER: '1' });
        const nativeNames = options.nativeOrchestration ? ['Agent', 'TaskOutput', 'TaskStop'] : [];
        const brokerNames = tools.map(tool => `mcp__saycode-protected__${tool.definition.name}`);
        const toolGuard = createProviderToolGuard({ brokerNames, nativeNames, authorize: options.authorize, isClosed: () => closed });
        const providerOptions = {
            tools: nativeNames, settingSources: [] as [], strictMcpConfig: true,
            mcpServers: { 'saycode-protected': { type: 'http' as const, url: broker.url, headers: { authorization: 'Bearer ' + broker.token } } },
            permissionMode: 'default' as const,
            // All permission decisions occur at the host broker, with original tool identities.
            allowedTools: [...brokerNames, ...nativeNames],
        };
        const pinnedKeys = new Set([...Object.keys(egress.environment), ...Object.keys(PII_PROVIDER_TELEMETRY_ENV), 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST',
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
            const launched = launch(snapshot);
            if (launched && typeof launched === 'object' && 'once' in launched && 'kill' in launched && 'exitCode' in launched) {
                const child = launched as unknown as ChildProcess;
                children.add(child);
                child.once('exit', () => children.delete(child));
                child.once('error', () => { if (!child.pid) children.delete(child); });
            }
            return launched;
        };
        const sealedOptions = structuredClone(providerOptions);
        const protectedQuery = (create: typeof query, params: { prompt: string | AsyncIterable<SDKUserMessage>; options: SdkOptions }) =>
            createProtectedQuery(create, params, { environment: providerEnvironment, options: sealedOptions, guardSpawn: guardProviderSpawn, isClosed: () => closed, signal: lifetime.signal, toolGuard });
        return { providerEnvironment, providerOptions, guardProviderSpawn, query: protectedQuery, close, isClosed: () => closed };
    } catch { await close(); throw new Error('pii-execution-unavailable'); }
}

import { realpath, stat } from 'node:fs/promises';
import { createPiiOneShotRpc } from './piiOneShotRpc';
import { runPiiHostOneShot } from '../piiGateway/oneShot';
import { PII_PROVIDER_AUTH_KEYS } from '../piiGateway/providerQuery';
import { sanitizeChildEnv } from '../utils/childEnv';
import { verifyAiAuthSelection } from './sessionEnv';
import { resolveSessionSandboxPolicyMode, type SandboxPolicyMode } from '../sandbox/sandboxPolicy';
import type { PiiLaunchFence } from './piiLaunchFence';
import type { createOwnedSpawnRuntime } from './ownedSpawnRuntime';
import type { PiiOneShotResult } from '../piiGateway/oneShot';

type ExecutionInput = Parameters<typeof runPiiHostOneShot>[0];
export interface DaemonPiiOneShotOptions {
    platform?: NodeJS.Platform;
    managed?: boolean;
    environment: NodeJS.ProcessEnv;
    ready(): boolean;
    resolve: ReturnType<typeof createOwnedSpawnRuntime>['preparePiiResume'];
    fence: Pick<PiiLaunchFence, 'runOwnedHost'>;
    credentials: {
        sessionEnvironment(agent: 'claude', selection?: { kind: 'org-bundle' | 'machine-personal' }): Promise<Record<string, string>>;
        launchSession<T>(environment: Record<string, string>, work: () => Promise<T>): Promise<T>;
        /** The proven personal login behind an environment the credential runtime prepared; kept in gateway custody only. */
        personalCredential?(environment: Record<string, string>): { accountRef: string; accessToken: string; expiresAt: number } | undefined;
        /** Same login still current; valid only inside that environment's `launchSession`. */
        recheckPersonal?(environment: Record<string, string>): Promise<boolean>;
        /** Proof that an unselected, credential-free default environment spends this machine's own personal login. */
        proveDefaultPersonal?(environment: Record<string, string>): Promise<{ accountRef: string; accessToken: string; expiresAt: number } | undefined>;
    };
    execute?: (input: ExecutionInput) => Promise<PiiOneShotResult>;
    /** Windows has no supported in-process provider; only the native Job executor may run it. */
    windowsExecute?: (input: ExecutionInput) => Promise<PiiOneShotResult>;
    /** Root-owned machine policy raised by the environment; read again at every authority check. */
    policyMode?: () => SandboxPolicyMode;
    /** Linux mandatory policy: the provider runs only inside the installed UID launcher. Disabled tools do not waive it.
     * Only a positive `available` check of the installation, policy and canonical folder admits the call. */
    mandatoryIsolation?: { available(cwd: string): Promise<boolean>; prepare: NonNullable<ExecutionInput['isolation']> };
}
// The installation proxy keeps the mandatory egress policy for the gateway's own upstream connection.
const INSTALLATION_PROXY = 'http://127.0.0.1:3128';

/** No native-session resume occurs. Only its verified descriptor authorizes this separate ephemeral call. */
export function createDaemonPiiOneShotRuntime(options: DaemonPiiOneShotOptions) {
    const inherited = { ...options.environment };
    const auth = new Set(['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']);
    const routes = new Set(PII_PROVIDER_AUTH_KEYS.filter(key => !auth.has(key) && key !== 'ANTHROPIC_BASE_URL'));
    const platform = options.platform ?? process.platform, windows = platform === 'win32';
    const policy = options.policyMode ?? (() => resolveSessionSandboxPolicyMode(inherited));
    const allowed = (mode = policy()) => (!windows || !!options.windowsExecute) && !options.managed
        && (mode !== 'mandatory' || (platform === 'linux' && !!options.mandatoryIsolation)) && !inherited.HAPPY_PROJECT_SANDBOX_CONFIG
        && (!inherited.ANTHROPIC_BASE_URL || inherited.ANTHROPIC_BASE_URL === 'https://api.anthropic.com')
        && !Object.entries(inherited).some(([key, value]) => value && routes.has(key.toUpperCase() as typeof PII_PROVIDER_AUTH_KEYS[number])) && options.ready();
    const assertReady = () => { if (!allowed()) throw new Error('pii-one-shot-unavailable'); };
    // Only the Anthropic upstream is supported: a credential for another endpoint must never reach the gateway's upstream.
    const anthropicCredential = (selected: Record<string, string>) => [...auth].some(key => selected[key]?.trim())
        && (!selected.ANTHROPIC_BASE_URL || selected.ANTHROPIC_BASE_URL === 'https://api.anthropic.com')
        && !Object.entries(selected).some(([key, value]) => value && key.toUpperCase() !== 'ANTHROPIC_BASE_URL'
            && !auth.has(key.toUpperCase()) && (PII_PROVIDER_AUTH_KEYS as readonly string[]).includes(key.toUpperCase()));
    type Personal = { accountRef: string; accessToken: string; expiresAt: number };
    return createPiiOneShotRpc<{ cwd: string; selected: Record<string, string>; mandatory: boolean; personal?: Personal; verify(): Promise<void> }>({
        admit: async (scope, work) => {
            const mode = policy();
            if (!allowed(mode)) throw new Error('pii-one-shot-unavailable');
            if (!scope.sessionId || !scope.confirmedReceipt) throw new Error('pii-one-shot-unavailable');
            const owned = await options.resolve(scope.sessionId, scope.confirmedReceipt);
            assertReady();
            // A personal selection needs the runtime's proof and gateway custody (the host gateway keeps the token; a mandatory
            // launcher receives only a placeholder). It never crosses the Windows Job channel; nothing is substituted for it.
            const personal = !!owned && (owned.personalSelected || owned.authSelection === 'machine-personal');
            if (personal && (platform !== 'linux' || !options.credentials.personalCredential || !options.credentials.recheckPersonal)) throw new Error('pii-one-shot-unavailable');
            if (!owned || (owned.authSelection && owned.authSelection !== 'org-bundle' && owned.authSelection !== 'machine-personal')
                || owned.oneShotPolicyCompatible !== true || owned.launch.agent !== 'claude'
                || owned.launch.projectId !== scope.projectId || owned.launch.sessionId !== scope.sessionId
                || owned.launch.mode !== 'host-masking') throw new Error('pii-one-shot-unavailable');
            const [cwd, expected] = await Promise.all([realpath(scope.cwd), realpath(owned.launch.directory)]);
            if (cwd !== expected || !(await stat(cwd)).isDirectory()) throw new Error('pii-one-shot-unavailable');
            if (mode === 'mandatory' && !await options.mandatoryIsolation!.available(expected)) throw new Error('pii-one-shot-unavailable');
            // The folder fence refreshes authoritative state and holds its reader barrier through cleanup.
            return options.fence.runOwnedHost({ ...owned.launch, directory: expected }, async () => {
                assertReady();
                if (await realpath(scope.cwd) !== expected) throw new Error('pii-one-shot-unavailable');
                const selection = personal ? { kind: 'machine-personal' as const } : owned.authSelection === 'org-bundle' ? { kind: 'org-bundle' as const } : undefined;
                const selected = await (selection ? options.credentials.sessionEnvironment('claude', selection)
                    : options.credentials.sessionEnvironment('claude'));
                assertReady();
                // Never fall back to daemon env or disk login; an explicit selection needs the same positive proof as a spawn.
                // The app sends no selection for an ordinary personal login: a credential-free default environment is
                // spent only when the machine's own login is positively proven and the daemon carries no inherited
                // credential of its own (the session would then be spending that, not the personal login).
                const defaultPersonal = !selection && !Object.keys(selected).length && !!options.credentials.recheckPersonal
                    && ![...auth].some(key => inherited[key]?.trim());
                const login = personal ? options.credentials.personalCredential!(selected)
                    : defaultPersonal ? await options.credentials.proveDefaultPersonal?.(selected) : undefined;
                assertReady();
                if ((personal || defaultPersonal) && !login) throw new Error('pii-one-shot-unavailable');
                if ((!login && !anthropicCredential(selected)) || verifyAiAuthSelection(selection, selected).rejection) {
                    throw new Error('pii-one-shot-unavailable');
                }
                const verify = async () => {
                    // A policy change during the call is not silently absorbed by either execution path.
                    if (policy() !== mode) throw new Error('pii-one-shot-unavailable');
                    assertReady();
                    const current = await options.resolve(scope.sessionId!, scope.confirmedReceipt);
                    if (!current || current.personalSelected !== owned.personalSelected || current.authSelection !== owned.authSelection || current.oneShotPolicyCompatible !== true
                        || JSON.stringify(current.launch) !== JSON.stringify(owned.launch)
                        || await realpath(scope.cwd) !== expected) throw new Error('pii-one-shot-unavailable');
                    // A fresh proof of the same login and token before each model request (inside the launch lock); a swap is refused.
                    if (login && !await options.credentials.recheckPersonal!(selected)) throw new Error('pii-one-shot-unavailable');
                    assertReady();
                };
                return work({ cwd: expected, selected, mandatory: mode === 'mandatory', ...(login ? { personal: login } : {}), verify });
            });
        },
        execute: async (input, binding) => options.credentials.launchSession(binding.selected, async () => {
            assertReady();
            if (input.signal.aborted || await realpath(input.cwd) !== binding.cwd) return { ok: false, code: 'cancelled' };
            await binding.verify();
            const environment = sanitizeChildEnv(inherited);
            const reserved = new Set(PII_PROVIDER_AUTH_KEYS.map(key => key.toUpperCase()));
            for (const key of Object.keys(environment)) if (reserved.has(key.toUpperCase())) delete environment[key];
            // A personal token stays in gateway custody: the provider environment receives only a placeholder.
            if (!binding.personal) Object.assign(environment, binding.selected);
            if (binding.mandatory) {
                for (const key of Object.keys(environment)) if (/^(?:HTTP|HTTPS|ALL|NO)_PROXY$/i.test(key)) delete environment[key];
                Object.assign(environment, { HTTPS_PROXY: INSTALLATION_PROXY, HTTP_PROXY: INSTALLATION_PROXY, https_proxy: INSTALLATION_PROXY, http_proxy: INSTALLATION_PROXY });
            }
            return ((windows ? options.windowsExecute : options.execute) ?? runPiiHostOneShot)({ cwd: binding.cwd, prompt: input.prompt, model: input.model,
                timeoutMs: input.timeoutSeconds * 1000, signal: input.signal, environment, beforeModelRequest: binding.verify,
                ...(binding.mandatory ? { isolation: options.mandatoryIsolation!.prepare } : {}),
                ...(binding.personal ? { selectedOAuth: { accessToken: binding.personal.accessToken, expiresAt: binding.personal.expiresAt } } : {}) });
        }),
    });
}

import { realpath, stat } from 'node:fs/promises';
import { createPiiOneShotRpc } from './piiOneShotRpc';
import { runPiiHostOneShot } from '../piiGateway/oneShot';
import { PII_PROVIDER_AUTH_KEYS } from '../piiGateway/providerQuery';
import { sanitizeChildEnv } from '../utils/childEnv';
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
        sessionEnvironment(agent: 'claude'): Promise<Record<string, string>>;
        launchSession<T>(environment: Record<string, string>, work: () => Promise<T>): Promise<T>;
    };
    execute?: (input: ExecutionInput) => Promise<PiiOneShotResult>;
}

/** No native-session resume occurs. Only its verified descriptor authorizes this separate ephemeral call. */
export function createDaemonPiiOneShotRuntime(options: DaemonPiiOneShotOptions) {
    const inherited = { ...options.environment };
    const auth = new Set(['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']);
    const routes = new Set(PII_PROVIDER_AUTH_KEYS.filter(key => !auth.has(key) && key !== 'ANTHROPIC_BASE_URL'));
    const allowed = () => (options.platform ?? process.platform) !== 'win32' && !options.managed
        && inherited.HAPPY_SANDBOX_POLICY_MODE !== 'mandatory' && !inherited.HAPPY_PROJECT_SANDBOX_CONFIG
        && (!inherited.ANTHROPIC_BASE_URL || inherited.ANTHROPIC_BASE_URL === 'https://api.anthropic.com')
        && !Object.entries(inherited).some(([key, value]) => value && routes.has(key.toUpperCase() as typeof PII_PROVIDER_AUTH_KEYS[number])) && options.ready();
    const assertReady = () => { if (!allowed()) throw new Error('pii-one-shot-unavailable'); };
    return createPiiOneShotRpc<{ cwd: string; selected: Record<string, string>; verify(): Promise<void> }>({
        admit: async (scope, work) => {
            assertReady();
            if (!scope.sessionId || !scope.confirmedReceipt) throw new Error('pii-one-shot-unavailable');
            const owned = await options.resolve(scope.sessionId, scope.confirmedReceipt);
            assertReady();
            if (!owned || owned.personalSelected || owned.authSelection || owned.oneShotPolicyCompatible !== true || owned.launch.agent !== 'claude'
                || owned.launch.projectId !== scope.projectId || owned.launch.sessionId !== scope.sessionId
                || owned.launch.mode !== 'host-masking') throw new Error('pii-one-shot-unavailable');
            const [cwd, expected] = await Promise.all([realpath(scope.cwd), realpath(owned.launch.directory)]);
            if (cwd !== expected || !(await stat(cwd)).isDirectory()) throw new Error('pii-one-shot-unavailable');
            // The folder fence refreshes authoritative state and holds its reader barrier through cleanup.
            return options.fence.runOwnedHost({ ...owned.launch, directory: expected }, async () => {
                assertReady();
                if (await realpath(scope.cwd) !== expected) throw new Error('pii-one-shot-unavailable');
                const selected = await options.credentials.sessionEnvironment('claude');
                assertReady();
                if (!['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'].some(key => selected[key]?.trim())) {
                    throw new Error('pii-one-shot-unavailable'); // Never fall back to daemon env or disk login.
                }
                const verify = async () => {
                    assertReady();
                    const current = await options.resolve(scope.sessionId!, scope.confirmedReceipt);
                    if (!current || current.personalSelected || current.authSelection || current.oneShotPolicyCompatible !== true
                        || JSON.stringify(current.launch) !== JSON.stringify(owned.launch)
                        || await realpath(scope.cwd) !== expected) throw new Error('pii-one-shot-unavailable');
                    assertReady();
                };
                return work({ cwd: expected, selected, verify });
            });
        },
        execute: async (input, binding) => options.credentials.launchSession(binding.selected, async () => {
            assertReady();
            if (input.signal.aborted || await realpath(input.cwd) !== binding.cwd) return { ok: false, code: 'cancelled' };
            await binding.verify();
            const environment = sanitizeChildEnv(inherited);
            const reserved = new Set(PII_PROVIDER_AUTH_KEYS.map(key => key.toUpperCase()));
            for (const key of Object.keys(environment)) if (reserved.has(key.toUpperCase())) delete environment[key];
            Object.assign(environment, binding.selected);
            return (options.execute ?? runPiiHostOneShot)({ cwd: binding.cwd, prompt: input.prompt, model: input.model,
                timeoutMs: input.timeoutSeconds * 1000, signal: input.signal, environment, beforeModelRequest: binding.verify });
        }),
    });
}

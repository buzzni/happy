import { AbortError } from '@anthropic-ai/claude-agent-sdk';
import type { Options, Query, SDKUserMessage, query } from '@anthropic-ai/claude-agent-sdk';
import { CLAUDE_AUTH_OVERRIDE_ENV_KEYS } from '../utils/claudeAuthOverrideEnv';

import { logger } from '@/lib';
import { ORG_ENDPOINT_CLEARED_ENV_KEYS, ORG_ENDPOINT_VALUE_ENV_KEYS, ORG_ENDPOINT_OPTIONAL_VALUE_ENV_KEYS, ORG_ENDPOINT_MACHINE_ENV_KEYS } from '../utils/orgEndpointEnvKeys';
import {
    ClaudeAuthNotVerifiedError, ORG_ENDPOINT_CLAUDE_AUTH_FAILURE, ORGANIZATION_CLAUDE_AUTH_FAILURE, PERSONAL_CLAUDE_AUTH_FAILURE,
    type ClaudeAuthCheckReason, type ClaudeAuthCheckStage,
} from '../utils/launchFailureMessage';
const CONTROL_TIMEOUT_MS = 10_000;
// Initialization waits for SessionStart hooks, and no input exists until it resolves, so a longer
// wait delays the first request without weakening any check. Same as the SDK's startup() default.
const INITIALIZE_TIMEOUT_MS = 60_000;
type ObjectValue = Record<string, unknown>;
const object = (v: unknown): v is ObjectValue => !!v && typeof v === 'object' && !Array.isArray(v);
type LiveSettings = { effective: ObjectValue; sources: Array<{ source: string; settings: ObjectValue }> };
type PinControls = { getSettings(): Promise<unknown> };

/** What differs between the credentials this pin can hold: the values it forces, and what it accepts as proof. */
type PinSpec = {
    failureCode: string;
    onVerified?(): void;
    /** Names the pin in debug logs; never a value. */
    label: string;
    /** Forced into the flag settings and re-checked against the live effective settings before every input. */
    authEnv: Record<string, string>;
    /** False when an administrator policy conflicts with the credential, whatever the env says. */
    policyAllows(effective: ObjectValue): boolean;
    /** The account Claude Code reports after a reinitialize; false when it is not the one pinned. */
    accountMatches(account: ObjectValue | undefined): boolean;
};

/** Fail closed if the installed SDK/CLI cannot prove the session's effective authentication. */
export function queryWithPinnedCredential(
    create: typeof query,
    params: { prompt: string | AsyncIterable<SDKUserMessage>; options: Options },
    oauthToken: string,
    source: 'personal' | 'organization' = 'personal',
): Query {
    const failureCode = source === 'organization' ? ORGANIZATION_CLAUDE_AUTH_FAILURE : PERSONAL_CLAUDE_AUTH_FAILURE;
    if (!oauthToken || /[\r\n\0]/.test(oauthToken)) throw new Error(failureCode);
    const authEnv = Object.fromEntries(CLAUDE_AUTH_OVERRIDE_ENV_KEYS.map(key => [key, '']));
    // Newer backends/profiles must not inherit a different credential route.
    for (const key of ['ANTHROPIC_PROFILE', 'CLAUDE_CODE_USE_ANTHROPIC_AWS', 'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD', 'CLAUDE_CODE_USE_MANTLE']) authEnv[key] = '';
    // A socket moves every request to a local listener under the same address and token.
    authEnv.ANTHROPIC_UNIX_SOCKET = '';
    // Native host routing ignores authentication env from settings even during live reloads.
    authEnv.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST = '1';
    authEnv.CLAUDE_CODE_OAUTH_TOKEN = oauthToken;
    authEnv.ANTHROPIC_BASE_URL = params.options.env?.ANTHROPIC_BASE_URL ?? '';
    return pinQuery(create, params, {
        failureCode, label: source, authEnv,
        policyAllows: effective => !(effective.forceLoginOrgUUID !== undefined
            || (effective.forceLoginMethod !== undefined && effective.forceLoginMethod !== 'claudeai')
            || (effective.allowedProviders !== undefined && (!Array.isArray(effective.allowedProviders) || !effective.allowedProviders.includes('anthropic')))),
        accountMatches: account => !(!account || account.apiProvider !== 'firstParty' || account.tokenSource !== 'CLAUDE_CODE_OAUTH_TOKEN'
            || (account.apiKeySource !== undefined && account.apiKeySource !== 'none')),
    });
}

/**
 * An organization LLM endpoint session (aplus specs/org-llm-endpoints r2). The daemon built the session's
 * environment from the synced entry and handed it to this process; Claude Code then reads the user's and the
 * project's `settings.json`, whose `env` would replace the address, the token and the model. Every owned key is
 * therefore forced into the flag settings (above those files) and compared with what Claude Code reports as
 * effective before each input: an address or token that is not the daemon's refuses the request instead of
 * sending the endpoint's token — or the conversation — to wherever a project file points.
 */
export function queryWithPinnedEndpoint(
    create: typeof query,
    params: { prompt: string | AsyncIterable<SDKUserMessage>; options: Options },
    environment: Record<string, string | undefined>,
): Query {
    const failureCode = ORG_ENDPOINT_CLAUDE_AUTH_FAILURE;
    const authEnv: Record<string, string> = {};
    // A route the endpoint closes is empty whatever the environment says: a value left there (a daemon that predates the
    // key, an inherited variable) is not the daemon's choice to keep, and its absence is not a reason to refuse.
    for (const key of ORG_ENDPOINT_CLEARED_ENV_KEYS) authEnv[key] = '';
    for (const key of ORG_ENDPOINT_VALUE_ENV_KEYS) {
        const value = environment[key];
        if (value === undefined || /[\r\n\0]/.test(value)) throw new Error(failureCode);
        authEnv[key] = value;
    }
    if (environment.HAPPY_AI_AUTH_SOURCE === 'personal-endpoint') for (const key of ORG_ENDPOINT_MACHINE_ENV_KEYS) authEnv[key] = environment[key] ?? '';
    for(const key of ORG_ENDPOINT_OPTIONAL_VALUE_ENV_KEYS) {const value=environment[key]; if(value!==undefined) {if(!/^[1-9]\d{0,5}$/.test(value)) throw new Error(failureCode); authEnv[key]=value}}
    if (!authEnv.ANTHROPIC_BASE_URL || !authEnv.ANTHROPIC_AUTH_TOKEN || authEnv.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST !== '1') throw new Error(failureCode);
    return pinQuery(create, params, {
        failureCode, label: 'org-endpoint', authEnv,
        onVerified: () => {
            if (environment.HAPPY_AI_AUTH_SOURCE === 'platform-plan-pending') {
                environment.HAPPY_AI_AUTH_SOURCE = 'platform-plan';
                process.env.HAPPY_AI_AUTH_SOURCE = 'platform-plan';
                process.env.HAPPY_AI_AUTH_CONNECTION_VERSION = '';
            }
        },
        // A provider allow-list admits a custom endpoint only when the same managed source pins its address, and that
        // address would then differ from the daemon's: nothing a list can say makes this session verifiable.
        policyAllows: effective => effective.allowedProviders === undefined,
        // Claude Code reports a custom address with a bearer token as a first-party account whose token source is
        // ANTHROPIC_AUTH_TOKEN (observed with the real SDK); a cloud provider, an API key or a login is another route.
        accountMatches: account => account !== undefined && account.apiProvider === 'firstParty'
            && account.tokenSource === 'ANTHROPIC_AUTH_TOKEN'
            && (account.apiKeySource === undefined || account.apiKeySource === 'none'),
    });
}

let launchSequence = 0;
function pinQuery(
    create: typeof query,
    params: { prompt: string | AsyncIterable<SDKUserMessage>; options: Options },
    spec: PinSpec,
): Query {
    const { failureCode, authEnv } = spec;
    const source = spec.label;
    const signal = params.options.abortController?.signal;
    const startedAt = Date.now();
    const trace = process.platform === 'win32'
        ? ` launch=${++launchSequence} kind=${params.options.persistSession === false ? 'ephemeral' : 'session'}`
        : '';
    let firstInputAt = 0;
    let seenInit = false;
    const fail = (stage: ClaudeAuthCheckStage, reason: ClaudeAuthCheckReason): never => {
        throw new ClaudeAuthNotVerifiedError(failureCode, stage, reason);
    };
    const diagnosis = (error: unknown, stage: ClaudeAuthCheckStage, requestHeld = false) => error instanceof ClaudeAuthNotVerifiedError
        ? (requestHeld && !error.requestHeld ? new ClaudeAuthNotVerifiedError(failureCode, error.stage, error.reason, true) : error)
        : new ClaudeAuthNotVerifiedError(failureCode, stage, 'control_failed', requestHeld);
    let response: Query;
    let loggedRefusal: Error | undefined;
    let rejectFailure!: (error: Error) => void;
    const failed = new Promise<never>((_resolve, reject) => { rejectFailure = reject; });
    void failed.catch(() => {});

    function refuse(upstreamError: Error | undefined, refusal: ClaudeAuthNotVerifiedError): never {
        const error = signal?.aborted ? new AbortError('Claude request aborted') : upstreamError ?? refusal;
        // checked() refuses first and guardedInput's catch refuses again with the same error; log once.
        if (error === refusal && loggedRefusal !== refusal) {
            loggedRefusal = refusal;
            logger.debug(`[credentialPin] ${source} credential refused: stage=${refusal.stage} reason=${refusal.reason} ${Date.now() - startedAt}ms after query start${trace}`);
        }
        rejectFailure(error);
        try { response.close(); } catch { /* already closed */ }
        throw error;
    }
    async function checked(requestHeld = false) { try { await verify(); } catch (error) { refuse(undefined, diagnosis(error, 'recheck', requestHeld)); } }
    async function control<T>(stage: ClaudeAuthCheckStage, call: () => Promise<T>, timeoutMs = CONTROL_TIMEOUT_MS): Promise<T> {
        if (signal?.aborted) fail(stage, 'control_failed');
        const began = Date.now();
        let timer: ReturnType<typeof setTimeout>;
        let onAbort: () => void;
        const refused = new Promise<never>((_resolve, reject) => {
            onAbort = () => reject(new ClaudeAuthNotVerifiedError(failureCode, stage, 'control_failed'));
            timer = setTimeout(() => reject(new ClaudeAuthNotVerifiedError(failureCode, stage, 'timeout')), timeoutMs);
            signal?.addEventListener('abort', onAbort, { once: true });
        });
        try {
            const value = await Promise.race([Promise.resolve().then(call).catch(() => fail(stage, 'control_failed')), refused]);
            logger.debug(`[credentialPin] ${stage} answered in ${Date.now() - began}ms${trace}`);
            return value;
        } catch (error) {
            logger.debug(`[credentialPin] ${stage} ${error instanceof ClaudeAuthNotVerifiedError ? error.reason : 'control_failed'} after ${Date.now() - began}ms${trace}`);
            throw error;
        } finally { clearTimeout(timer!); signal?.removeEventListener('abort', onAbort!); }
    }
    async function settings(stage: ClaudeAuthCheckStage): Promise<LiveSettings> {
        // getSettings exists in the pinned SDK runtime, but is not in its public Query type.
        // Capability/shape checks are mandatory; a missing/changed implementation refuses input.
        const controls = response as Query & Partial<PinControls>;
        if (typeof controls.getSettings !== 'function') fail(stage, 'unsupported');
        const value = await control(stage, () => controls.getSettings!());
        if (!object(value) || !object(value.effective) || !Array.isArray(value.sources)
            || value.sources.some(source => !object(source) || typeof source.source !== 'string' || !object(source.settings))) fail(stage, 'unsupported');
        return value as LiveSettings;
    }
    async function verify() {
        const [{ effective }, info] = await Promise.all([
            settings('recheck'),
            control('recheck', () => response.reinitialize()),
        ]);
        const env = effective.env;
        if (!spec.policyAllows(effective)) fail('recheck', 'policy');
        if (effective.apiKeyHelper !== '' || !object(env)
            || Object.entries(authEnv).some(([key, value]) => env[key] !== value)) fail('recheck', 'mismatch');
        if (!spec.accountMatches(info.account as ObjectValue | undefined)) fail('recheck', 'mismatch');
        spec.onVerified?.();
    }
    async function* guardedInput(): AsyncGenerator<SDKUserMessage> {
        let readingInput = false;
        try {
            // The SDK may start consuming its input inside create(), before it returns the Query.
            await Promise.resolve();
            if (typeof response.initializationResult !== 'function' || typeof response.applyFlagSettings !== 'function'
                || typeof response.reinitialize !== 'function') fail('initialize', 'unsupported');
            const initialized = await control('initialize', () => response.initializationResult(), INITIALIZE_TIMEOUT_MS);
            const version = (initialized as { claude_code_version?: string }).claude_code_version?.match(/^2\.1\.(\d+)$/);
            if (!version || Number(version[1]) < 308 || initialized.hooks_applied !== true) fail('initialize', 'unsupported');
            const before = await settings('settings');
            const flag = before.sources.find(source => source.source === 'flagSettings')?.settings;
            // Preserve existing flag-level non-auth env without promoting project/user values.
            await control('apply', () => response.applyFlagSettings({ apiKeyHelper: '', env: {
                ...(object(flag?.env) ? flag.env as Record<string, string> : {}), ...authEnv,
            } }));
            const input = typeof params.prompt === 'string'
                ? (async function* () { yield { type: 'user' as const, parent_tool_use_id: null, message: { role: 'user' as const, content: params.prompt as string } }; })()
                : params.prompt;
            readingInput = true;
            // Every refusal in this generator comes before its request is yielded: the request is held.
            for await (const message of input) {
                await checked(true);
                if (trace && !firstInputAt) {
                    firstInputAt = Date.now();
                    logger.debug(`[timing] claude first-input ${firstInputAt - startedAt}ms${trace}`);
                }
                yield message;
            }
        } catch (error) {
            // Only trusted input-producer errors retain their identity (authority refusal/abort).
            // Control errors are sanitized by checked() or by this initialization catch.
            refuse(readingInput && error instanceof Error ? error : undefined, diagnosis(error, 'initialize', true));
        }
    }
    response = create({ prompt: guardedInput(), options: {
        ...params.options, env: { ...params.options.env, ...authEnv },
        hooks: { ...params.options.hooks, ConfigChange: [
            ...(params.options.hooks?.ConfigChange ?? []),
            { hooks: [async input => {
                // Never override an administrator's changed policy. End the credential generation
                // so the next launch can validate it before any more model requests.
                if (input.hook_event_name === 'ConfigChange' && input.source === 'policy_settings') refuse(undefined, new ClaudeAuthNotVerifiedError(failureCode, 'recheck', 'policy'));
                return {};
            }] },
        ] },
    } });
    // Startup hooks are the usual reason initialization is slow; log their timing, never their output.
    const hookStarts = new Map<string, number>();
    function observeHook<R extends IteratorResult<unknown>>(result: R): R {
        const message = result.done ? undefined : result.value;
        if (trace && !seenInit && object(message) && message.type === 'system' && message.subtype === 'init') {
            seenInit = true;
            const now = Date.now();
            logger.debug(`[timing] claude sdk-init ${now - startedAt}ms${trace} inputToInit=${firstInputAt ? now - firstInputAt : 'unknown'}`);
        }
        if (!object(message) || message.type !== 'system' || message.hook_event !== 'SessionStart' || typeof message.hook_id !== 'string') return result;
        const name = typeof message.hook_name === 'string' && /^[A-Za-z]+(?::[\w.-]*)?$/.test(message.hook_name) ? message.hook_name : 'SessionStart';
        const at = Date.now() - startedAt;
        if (message.subtype === 'hook_started') {
            hookStarts.set(message.hook_id, Date.now());
            logger.debug(`[credentialPin] ${name} hook started at +${at}ms${trace}`);
        } else if (message.subtype === 'hook_response') {
            const began = hookStarts.get(message.hook_id);
            hookStarts.delete(message.hook_id);
            const outcome = typeof message.outcome === 'string' && /^\w+$/.test(message.outcome) ? message.outcome : 'unknown';
            logger.debug(`[credentialPin] ${name} hook ${outcome} at +${at}ms${began === undefined ? '' : ` after ${Date.now() - began}ms`}${trace}`);
        }
        return result;
    }
    let proxy: Query;
    proxy = new Proxy(response, { get(target, key) {
        if (key === Symbol.asyncIterator) return () => proxy;
        // The SDK can swallow input-stream failures. Surface refusal to every consumer, including
        // the main launcher and off-turn title queries, even when close() ends the underlying stream.
        if (key === 'request') {
            const request = Reflect.get(target, key, target);
            if (typeof request !== 'function') return request;
            return async (body: unknown, ...args: unknown[]) => {
                if (object(body) && body.subtype === 'side_question') await checked();
                return request.call(target, body, ...args);
            };
        }
        if (key === 'streamInput') return () => refuse(undefined, new ClaudeAuthNotVerifiedError(failureCode, 'recheck', 'unsupported'));
        if (key === 'next') return (...args: [] | [undefined]) => Promise.race([target.next(...args).then(observeHook), failed]);
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
    } });
    return proxy;
}

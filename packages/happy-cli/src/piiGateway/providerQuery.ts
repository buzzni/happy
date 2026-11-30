import type { HookCallback } from '@anthropic-ai/claude-agent-sdk';
import { spawn } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import type { Options, Query, SDKUserMessage, SpawnOptions, query } from '@anthropic-ai/claude-agent-sdk';
import { CLAUDE_AUTH_OVERRIDE_ENV_KEYS } from '../claude/utils/claudeAuthOverrideEnv';

export const PII_PROVIDER_AUTH_KEYS = [...CLAUDE_AUTH_OVERRIDE_ENV_KEYS, 'ANTHROPIC_PROFILE',
    'CLAUDE_CODE_USE_ANTHROPIC_AWS', 'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD', 'CLAUDE_CODE_USE_MANTLE'];
export const PII_PROVIDER_TELEMETRY_ENV = { CLAUDE_CODE_ENABLE_TELEMETRY: '', OTEL_LOG_USER_PROMPTS: '', OTEL_LOG_TOOL_DETAILS: '', OTEL_SDK_DISABLED: 'true' };
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const failure = () => new Error('pii-provider-not-verified');
interface Binding {
    environment: NodeJS.ProcessEnv;
    options: Options;
    guardSpawn<T>(launch: (input: SpawnOptions) => T): (input: SpawnOptions) => T;
    isClosed(): boolean;
    signal?: AbortSignal;
    toolGuard?: HookCallback;
    /** Native host permissions/MCP remain user-controlled; never enable for isolation. */
    hostControls?: boolean;
}

function inlineSettings(value: Options['settings']): Record<string, unknown> {
    if (value === undefined) return {};
    if (isObject(value)) return structuredClone(value);
    if (typeof value !== 'string') throw failure();
    let raw = value;
    if (!value.trimStart().startsWith('{')) {
        const stat = statSync(value);
        if (!stat.isFile() || stat.size > 4 * 1024 * 1024) throw failure();
        raw = readFileSync(value, 'utf8');
    }
    if (Buffer.byteLength(raw) > 4 * 1024 * 1024) throw failure();
    const parsed: unknown = JSON.parse(raw);
    if (!isObject(parsed)) throw failure();
    return parsed;
}

/** Final SDK consumer. Authority is a process-local execution object, never an RPC boolean.
 * Input waits for native settings verification; file settings cannot replace the host route.
 * This does not establish OS sandbox compatibility or authorize daemon admission.
 */
export function createProtectedQuery(create: typeof query,
    params: { prompt: string | AsyncIterable<SDKUserMessage>; options: Options }, binding: Binding): Query {
    if (binding.isClosed() || binding.signal?.aborted || params.options.abortController?.signal.aborted || params.options.agents) throw failure();
    if (!['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'].some(key => binding.environment[key])) throw failure();
    if (params.options.extraArgs || params.options.plugins?.length || params.options.executableArgs?.length) throw failure();
    let settings: Record<string, unknown>;
    try { settings = inlineSettings(params.options.settings); } catch { throw failure(); }
    const authEnv: Record<string, string> = Object.fromEntries(PII_PROVIDER_AUTH_KEYS.map(key => [key, '']));
    Object.assign(authEnv, PII_PROVIDER_TELEMETRY_ENV);
    for (const [key, value] of Object.entries(binding.environment)) {
        if (value !== undefined && (PII_PROVIDER_AUTH_KEYS.includes(key as never)
            || /^(?:(?:HTTP|HTTPS|ALL|NO)_PROXY|CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST|CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC|DISABLE_TELEMETRY|DISABLE_ERROR_REPORTING|DISABLE_AUTOUPDATER)$/i.test(key))) authEnv[key] = value;
    }
    if (settings.env !== undefined && !isObject(settings.env)) throw failure();
    const settingEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries(settings.env ?? {})) {
        if (typeof value !== 'string' || value.includes('\0')) throw failure();
        settingEnv[key] = value;
    }
    const reserved = new Set(Object.keys(authEnv).map(key => key.toUpperCase()));
    for (const key of Object.keys(settingEnv)) if (reserved.has(key.toUpperCase())) delete settingEnv[key];
    const callerEnv = Object.fromEntries(Object.entries(params.options.env ?? {}).filter(([key]) => !reserved.has(key.toUpperCase())));
    const pinnedSettings = { ...settings, apiKeyHelper: '', env: { ...settingEnv, ...authEnv } };
    const signal = params.options.abortController?.signal;
    let response: Query;
    let rejectFailure!: (error: Error) => void;
    let refused = false;
    const failed = new Promise<never>((_resolve, reject) => { rejectFailure = reject; });
    void failed.catch(() => {});
    function cleanup() { binding.signal?.removeEventListener('abort', end); }
    function end() {
        if (refused) return;
        refused = true;
        rejectFailure(failure()); cleanup();
        try { response?.close(); } catch { /* already closed */ }
    }
    function refuse(): never { end(); throw failure(); }
    async function bounded<T>(call: () => Promise<T>): Promise<T> {
        if (refused || binding.isClosed() || signal?.aborted) return refuse();
        let timer: ReturnType<typeof setTimeout> | undefined;
        let abort!: () => void;
        try {
            const deadline = new Promise<never>((_resolve, reject) => {
                abort = () => reject(failure()); timer = setTimeout(abort, 10_000);
                signal?.addEventListener('abort', abort, { once: true });
            });
            const result = await Promise.race([Promise.resolve().then(call), deadline, failed]);
            if (binding.isClosed() || signal?.aborted) return refuse();
            return result;
        } catch { return refuse(); }
        finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); }
    }
    async function verify() {
        const control = response as Query & { getSettings?(): Promise<unknown> };
        if (typeof control.getSettings !== 'function') return refuse();
        const live = await bounded(() => control.getSettings!());
        if (!isObject(live) || !isObject(live.effective) || !isObject(live.effective.env)) return refuse();
        const effectiveEnv = live.effective.env;
        if (live.effective.apiKeyHelper !== '' || Object.entries(authEnv).some(([key, value]) => effectiveEnv[key] !== value)) return refuse();
        for (const key of Object.keys(live.effective.env)) {
            if (reserved.has(key.toUpperCase()) && !(key in authEnv)) return refuse();
        }
    }
    let initialized: Promise<void> | undefined;
    function initialize(): Promise<void> {
        return initialized ??= Promise.resolve().then(async () => {
            if (typeof response.initializationResult !== 'function' || typeof response.applyFlagSettings !== 'function') return refuse();
            const init = await bounded(() => response.initializationResult());
            const version = init.claude_code_version?.match(/^2\.1\.(\d+)$/);
            if (!version || Number(version[1]) < 308 || init.hooks_applied !== true) return refuse();
            await bounded(() => response.applyFlagSettings(pinnedSettings));
        });
    }
    async function* input(): AsyncGenerator<SDKUserMessage> {
        try {
            await initialize();
            const prompt = typeof params.prompt === 'string'
                ? (async function* () { yield { type: 'user' as const, parent_tool_use_id: null, message: { role: 'user' as const, content: params.prompt as string } }; })()
                : params.prompt;
            for await (const message of prompt) { await verify(); yield message; }
        } catch { return refuse(); }
    }
    const launch = params.options.spawnClaudeCodeProcess ?? (options => spawn(options.command, options.args,
        { cwd: options.cwd, env: options.env, stdio: ['pipe', 'pipe', 'pipe'], signal: options.signal }));
    response = create({ prompt: input(), options: {
        ...params.options, ...structuredClone(binding.options),
        env: { ...callerEnv, ...binding.environment, ...authEnv }, // Credentials are pinned over SDK stdin control, never added to --settings argv.
        settings: JSON.stringify({ ...settings, apiKeyHelper: '', env: settingEnv }),
        spawnClaudeCodeProcess: binding.guardSpawn(launch),
        hooks: { ...params.options.hooks,
            ...(binding.toolGuard ? { PreToolUse: [...(params.options.hooks?.PreToolUse ?? []), { hooks: [binding.toolGuard] }] } : {}),
            ConfigChange: [...(params.options.hooks?.ConfigChange ?? []),
            { hooks: [async () => refuse()] }] },
    } });
    binding.signal?.addEventListener('abort', end, { once: true });
    if (binding.isClosed() || binding.signal?.aborted) end();
    const pass = new Set(['interrupt', 'setModel', 'setMaxThinkingTokens', 'initializationResult',
        'supportedCommands', 'supportedModels', 'mcpServerStatus', 'accountInfo']);
    let proxy: Query;
    proxy = new Proxy(Object.create(null), { get(_target, key) {
        const target = response;
        if (key === Symbol.asyncIterator) return () => proxy;
        if (key === 'close') return () => { cleanup(); target.close(); };
        if (key === 'next') return async (...args: [] | [undefined]) => {
            try { const result = await Promise.race([target.next(...args), failed]); if (result.done) cleanup(); return result; }
            catch (error) { cleanup(); throw error; }
        };
        if (binding.hostControls && ['setMcpServers', 'setPermissionMode', 'reconnectMcpServer', 'toggleMcpServer'].includes(String(key))) return async (...args: unknown[]) => {
            await initialize(); await verify();
            const control = Reflect.get(target, key, target);
            if (typeof control !== 'function') return refuse();
            const result = await bounded(() => control.apply(target, args));
            await verify(); return result;
        };
        if (['streamInput', 'setMcpServers', 'applyFlagSettings', 'setPermissionMode', 'setMcpPermissionModeOverride',
            'updateSettings', 'reinitialize', 'seedReadState', 'rewindFiles', 'reconnectMcpServer', 'toggleMcpServer', 'reloadSkills', 'reloadOutputStyles'].includes(String(key))) return () => refuse();
        if (key === 'request') return async (body: unknown, ...args: unknown[]) => {
            if (!isObject(body) || body.subtype !== 'side_question') return refuse();
            await verify();
            const request = Reflect.get(target, key, target);
            if (typeof request !== 'function') return refuse();
            return request.call(target, body, ...args);
        };
        if (!pass.has(String(key))) return undefined;
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
    } });
    return proxy;
}

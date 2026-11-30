import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { query, type Query, type SpawnOptions, type SpawnedProcess } from '@anthropic-ai/claude-agent-sdk';
import { PiiRequestMasker } from '../pii/request';
import { sanitizeChildEnv } from '../utils/childEnv';
import { startPiiHostExecution } from './hostExecution';

export type PiiOneShotResult = { ok: true; text: string } | { ok: false; code:
    'invalid-request' | 'generation-failed' | 'cancelled' | 'timeout' | 'cleanup-unconfirmed' };
export interface PiiOneShotInput {
    prompt: string;
    cwd: string;
    model: string;
    /** Already selected by the daemon, never accepted from encrypted RPC request fields. */
    environment: NodeJS.ProcessEnv;
    upstream?: string;
    executablePath?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    /** Daemon-owned fresh authority check; never supplied by the encrypted request. */
    beforeModelRequest?: () => Promise<void>;
    /** Daemon-proven personal OAuth: kept in gateway custody, the provider gets a local placeholder. */
    selectedOAuth?: { accessToken: string; expiresAt: number };
    /** Daemon-selected OS isolation (mandatory policy). Prepared once the gateway route exists; the provider spawns only through it. */
    isolation?: (route: { gatewayUrl: string; cwd: string }) => Promise<PiiProviderIsolation>;
}
export interface PiiProviderIsolation { spawn(options: SpawnOptions): SpawnedProcess; close(): Promise<void> }
type ExecutionInput = Parameters<typeof startPiiHostExecution>[0];
interface Dependencies { query?: typeof query; start?: typeof startPiiHostExecution }

/** No files, custody keys or conversation references: this owner exists for exactly one invocation. */
function ephemeralStore(): { store: ExecutionInput['store']; dispose(): void } {
    let owner: { id: string; session: string; masker: PiiRequestMasker } | undefined;
    let closed = false;
    const current = (id: string) => {
        if (closed || !owner || owner.id !== id) throw new Error('pii-one-shot-closed');
        return owner;
    };
    const refuse = async (): Promise<never> => { throw new Error('pii-one-shot-closed'); };
    return { store: {
        create: async (id, session) => {
            if (closed || owner) throw new Error('pii-one-shot-closed');
            owner = { id, session, masker: new PiiRequestMasker() };
        },
        load: async id => current(id).masker,
        save: async (id, session, masker) => {
            const value = current(id);
            if (value.session !== session || value.masker !== masker) throw new Error('pii-one-shot-closed');
        },
        attach: refuse, fork: refuse,
    }, dispose: () => { closed = true; owner?.masker.clear(); owner = undefined; } };
}

/** Internal host-masking executor, not an admission/capability proof. The daemon must wrap it in R2 checks. */
export async function runPiiHostOneShot(input: PiiOneShotInput, dependencies: Dependencies = {}): Promise<PiiOneShotResult> {
    const timeout = input.timeoutMs ?? 80_000;
    if (typeof input.prompt !== 'string' || !input.prompt.trim() || Buffer.byteLength(input.prompt) > 512 * 1024
        || typeof input.cwd !== 'string' || !isAbsolute(input.cwd) || input.cwd.includes('\0')
        || typeof input.model !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(input.model) || !Number.isSafeInteger(timeout) || timeout < 1 || timeout > 120_000) {
        return { ok: false, code: 'invalid-request' };
    }
    if (input.signal?.aborted) return { ok: false, code: 'cancelled' };
    const lifetime = new AbortController(), ephemeral = ephemeralStore();
    let timedOut = false;
    const cancelled = () => lifetime.abort();
    input.signal?.addEventListener('abort', cancelled, { once: true });
    const timer = setTimeout(() => { timedOut = true; lifetime.abort(); }, timeout);
    let execution: Awaited<ReturnType<typeof startPiiHostExecution>> | undefined;
    let response: Query | undefined;
    let isolating: Promise<PiiProviderIsolation> | undefined;
    let result: PiiOneShotResult = { ok: false, code: 'generation-failed' };
    let cleanupKnown = true;
    const assertLive = () => { if (lifetime.signal.aborted) throw new Error('pii-one-shot-closed'); };
    const stopped = new Promise<never>((_resolve, reject) => {
        lifetime.signal.addEventListener('abort', () => reject(new Error('pii-one-shot-closed')), { once: true });
    });
    void stopped.catch(() => {});
    try {
        const id = 'one-shot:' + randomUUID();
        execution = await (dependencies.start ?? startPiiHostExecution)({
            store: ephemeral.store, providerId: id, sessionId: id, state: { kind: 'create' },
            environment: sanitizeChildEnv(input.environment), beforeModelRequest: async () => { assertLive(); await input.beforeModelRequest?.(); assertLive(); },
            gateway: { upstream: input.upstream ?? 'https://api.anthropic.com', timeoutMs: timeout },
            ...(input.selectedOAuth ? { selectedOAuth: input.selectedOAuth } : {}),
        });
        assertLive();
        if (input.isolation) isolating = input.isolation({ gatewayUrl: execution.providerEnvironment.ANTHROPIC_BASE_URL!, cwd: input.cwd });
        const isolated = isolating && await Promise.race([isolating, stopped]);
        assertLive();
        response = execution.query(dependencies.query ?? query, { prompt: input.prompt, options: {
            cwd: input.cwd, model: input.model, env: execution.providerEnvironment, abortController: lifetime,
            persistSession: false, maxTurns: 1, tools: [], allowedTools: [], mcpServers: {}, strictMcpConfig: true,
            settingSources: [], canUseTool: async () => ({ behavior: 'deny', message: 'pii-one-shot-tools-disabled' }),
            ...(input.executablePath ? { pathToClaudeCodeExecutable: input.executablePath } : {}),
            ...(isolated ? { spawnClaudeCodeProcess: isolated.spawn } : {}),
            stderr: () => {},
        } });
        const read = async (): Promise<PiiOneShotResult> => {
            for await (const message of response!) {
                assertLive();
                if (message.type !== 'result') continue;
                if (message.subtype !== 'success' || message.is_error || typeof message.result !== 'string'
                    || !message.result.trim() || Buffer.byteLength(message.result) > 262_144) break;
                return { ok: true, text: message.result };
            }
            return { ok: false, code: 'generation-failed' };
        };
        result = await Promise.race([read(), stopped]);
    } catch {
        result = { ok: false, code: lifetime.signal.aborted ? (timedOut ? 'timeout' : 'cancelled') : 'generation-failed' };
    } finally {
        lifetime.abort();
        try { response?.close(); } catch { cleanupKnown = false; }
        try { if (execution && !await execution.close()) cleanupKnown = false; } catch { cleanupKnown = false; }
        // The isolation's relay outlives the provider; a preparation still running is closed when it settles.
        if (isolating) {
            const prepared = await isolating.catch(() => undefined); // A failed preparation owns nothing.
            try { await prepared?.close(); } catch { cleanupKnown = false; }
        }
        ephemeral.dispose();
        clearTimeout(timer); input.signal?.removeEventListener('abort', cancelled);
    }
    return cleanupKnown ? result : { ok: false, code: 'cleanup-unconfirmed' };
}

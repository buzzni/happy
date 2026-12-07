/**
 * The channel host's session requests, answered by the daemon (Saycode specs/happy-cli-channel-host
 * — T3 in phase0-results, plan D10).
 *
 * The host serves only sessions this daemon runs, and it has to read them: it gets their data key
 * from here. So for a host spawn the daemon, not the session child, makes the key. It creates the
 * session record itself, sealed with a key it generated and wrapped to the account public key (the
 * parent-creates-session order of the managed runtime), then starts the child on that session with
 * the HAPPY_RECONNECT_* handoff a resume already uses — the child attaches instead of minting a key
 * of its own. The key is remembered only for sessions started this way, and only in memory.
 *
 * Only the Claude and Codex runners honour the reconnect handoff; any other agent would create a
 * second session under its own key, so it is refused rather than half-served. A legacy account has
 * no per-session key — the host already holds the account secret — so its spawns take the ordinary
 * path and report null keys.
 */
import { randomUUID } from 'node:crypto';
import { basename, dirname } from 'node:path';

import { encodeBase64, getRandomBytes, wrapDataEncryptionKey } from '@/api/encryption';
import type { Metadata, Session } from '@/api/types';
import { buildReconnectSessionEnvironment } from '@/daemon/reconnectSessionEnv';
import { stripUnsafeRequestedEnvironment } from '@/daemon/sessionEnv';
import type { ResumeSessionResult, SpawnSessionOptions, SpawnSessionResult } from '@/modules/common/registerCommonHandlers';
import type { Credentials } from '@/persistence';

import { ChannelHostRequestError } from './channelHostSupervisor';

type SessionKeys = { dataEncryptionKey: string | null; dek: string | null };

const RECONNECTING_AGENTS = new Set(['claude', 'codex']);
/** A messenger conversation, not one started in a Saycode client (aplus-dev-studio specs/session-source-metadata). */
const CHANNEL_SESSION_SOURCE = 'channel';

type ChatProcessState = 'missing' | 'present' | 'unknown';
type RetiredChat = { idleExit: boolean; metadata?: { source?: string; machineId?: string } };

export function channelChatProcessState(input: {
    machineId: string; ready: boolean; launching: boolean; live: boolean; exited?: RetiredChat;
}): ChatProcessState {
    if (!input.ready || input.launching) return 'unknown';
    if (input.live) return 'present';
    const { exited } = input;
    return exited?.idleExit && exited.metadata?.source === CHANNEL_SESSION_SOURCE && exited.metadata.machineId === input.machineId
        ? 'missing' : 'unknown';
}

export function isChannelChatMetadata(metadata: Pick<Metadata, 'source' | 'machineId' | 'path'>, machineId: string, chatId: string): boolean {
    return metadata.source === CHANNEL_SESSION_SOURCE && metadata.machineId === machineId
        && basename(metadata.path) === chatId && basename(dirname(metadata.path)) === 'chats';
}

type ResumeChatOptions = { personalChatId: string; environmentVariables?: Record<string, string>; mcpCallerGrantEnvelope?: string };

const KNOWN_AGENTS = new Set(['claude', 'codex', 'gemini', 'grok', 'openclaw', 'opencode']);

type SpawnRequest = {
    directory: string;
    agent: NonNullable<SpawnSessionOptions['agent']>;
    environmentVariables?: Record<string, string>;
    mcpCallerGrantEnvelope?: string;
    createdByAccountId?: string;
};

function optionalString(value: unknown): value is string | undefined {
    return value === undefined || typeof value === 'string';
}

function readSpawnRequest(params: unknown): SpawnRequest {
    const invalid = new ChannelHostRequestError('INVALID_PARAMS');
    if (!params || typeof params !== 'object' || Array.isArray(params)) throw invalid;
    const { directory, agent = 'claude', environmentVariables, mcpCallerGrantEnvelope, createdByAccountId } = params as Record<string, unknown>;
    if (typeof directory !== 'string' || directory.length === 0) throw invalid;
    if (typeof agent !== 'string' || !KNOWN_AGENTS.has(agent)) throw invalid;
    if (!optionalString(mcpCallerGrantEnvelope) || !optionalString(createdByAccountId)) throw invalid;
    if (environmentVariables !== undefined && (
        !environmentVariables || typeof environmentVariables !== 'object' || Array.isArray(environmentVariables)
        || !Object.values(environmentVariables).every((value) => typeof value === 'string')
    )) throw invalid;
    return {
        directory,
        agent: agent as SpawnRequest['agent'],
        environmentVariables: environmentVariables as Record<string, string> | undefined,
        mcpCallerGrantEnvelope,
        createdByAccountId,
    };
}

export function createChannelHostSessions(deps: {
    accountEncryption: Credentials['encryption'];
    /** This machine, for the metadata of a session the daemon creates. */
    machine: {
        machineId: string;
        host: string;
        os: string;
        homeDir: string;
        happyHomeDir: string;
        happyLibDir: string;
        happyToolsDir: string;
        version: string;
    };
    createSession: (input: { tag: string; metadata: Metadata; dataKey: { key: Uint8Array; wrapped: Uint8Array } }) => Promise<Session | null>;
    spawnSession: (options: SpawnSessionOptions) => Promise<SpawnSessionResult>;
    /** Trusted daemon creates a proof-bound session inside its ordinary spawn boundary. Null keeps the existing path. */
    spawnWithSessionKey?: (options: SpawnSessionOptions, dataKey: { key: Uint8Array; wrapped: Uint8Array }) => Promise<SpawnSessionResult | null>;
    chatResume?: {
        state(sessionId: string): ChatProcessState;
        resume(sessionId: string, options: ResumeChatOptions): Promise<ResumeSessionResult>;
    };
}): { handle(method: string, params: unknown): Promise<unknown> } {
    const keys = new Map<string, SessionKeys>();

    const spawnOptions = (request: SpawnRequest): SpawnSessionOptions => ({
        directory: request.directory,
        agent: request.agent,
        environmentVariables: request.environmentVariables,
        mcpCallerGrantEnvelope: request.mcpCallerGrantEnvelope,
        createdByAccountId: request.createdByAccountId,
        sessionSource: CHANNEL_SESSION_SOURCE,
    });

    const startedSessionId = (result: SpawnSessionResult): string => {
        if (result.type !== 'success') throw new ChannelHostRequestError('SPAWN_FAILED');
        return result.sessionId;
    };

    const spawn = async (params: unknown) => {
        const request = readSpawnRequest(params);
        const encryption = deps.accountEncryption;
        if (encryption.type !== 'dataKey') {
            const sessionId = startedSessionId(await deps.spawnSession(spawnOptions(request)));
            const none: SessionKeys = { dataEncryptionKey: null, dek: null };
            keys.set(sessionId, none);
            return { sessionId, ...none };
        }
        if (!RECONNECTING_AGENTS.has(request.agent)) throw new ChannelHostRequestError('AGENT_UNSUPPORTED');

        const key = getRandomBytes(32);
        const wrapped = wrapDataEncryptionKey(key, encryption.publicKey);
        const metadata: Metadata = {
            path: request.directory,
            host: deps.machine.host,
            version: deps.machine.version,
            os: deps.machine.os,
            machineId: deps.machine.machineId,
            homeDir: deps.machine.homeDir,
            happyHomeDir: deps.machine.happyHomeDir,
            happyLibDir: deps.machine.happyLibDir,
            happyToolsDir: deps.machine.happyToolsDir,
            flavor: request.agent,
            startedFromDaemon: true,
            startedBy: 'daemon',
            lifecycleState: 'running',
            lifecycleStateSince: Date.now(),
            ...(request.createdByAccountId ? { createdBy: { accountId: request.createdByAccountId } } : {}),
            source: CHANNEL_SESSION_SOURCE,
        };
        const prepared = await deps.spawnWithSessionKey?.(spawnOptions(request), { key, wrapped });
        if (prepared) {
            const sessionId = startedSessionId(prepared);
            const sessionKeys: SessionKeys = { dataEncryptionKey: encodeBase64(wrapped), dek: encodeBase64(key) };
            keys.set(sessionId, sessionKeys);
            return { sessionId, ...sessionKeys };
        }
        let session: Session | null;
        try {
            session = await deps.createSession({ tag: randomUUID(), metadata, dataKey: { key, wrapped } });
        } catch {
            throw new ChannelHostRequestError('SESSION_CREATE_FAILED');
        }
        if (!session) throw new ChannelHostRequestError('SESSION_CREATE_FAILED');

        const reconnectEnvironment = buildReconnectSessionEnvironment({
            sessionId: session.id,
            encryption: {
                encryptionKey: key,
                encryptionVariant: 'dataKey',
                seq: session.seq,
                metadataVersion: session.metadataVersion,
                agentStateVersion: session.agentStateVersion,
            },
            serverSnapshot: {
                metadata: session.metadata,
                seq: session.seq,
                metadataVersion: session.metadataVersion,
                agentStateVersion: session.agentStateVersion,
            },
            baselineSeq: session.seq,
        });
        const sessionId = startedSessionId(await deps.spawnSession({ ...spawnOptions(request), reconnectEnvironment }));
        // The child reports the session it attached to. Anything else means the key the host would
        // be given does not open the session it would be told about.
        if (sessionId !== session.id) throw new ChannelHostRequestError('SESSION_MISMATCH');

        const sessionKeys: SessionKeys = { dataEncryptionKey: encodeBase64(wrapped), dek: encodeBase64(key) };
        keys.set(sessionId, sessionKeys);
        return { sessionId, ...sessionKeys };
    };

    const dek = async (params: unknown) => {
        const sessionId = (params as { sessionId?: unknown } | null)?.sessionId;
        if (typeof sessionId !== 'string' || sessionId.length === 0) throw new ChannelHostRequestError('INVALID_PARAMS');
        const known = keys.get(sessionId);
        if (!known) throw new ChannelHostRequestError('SESSION_UNKNOWN');
        return { ...known };
    };

    const chatRequest = async (method: string, params: unknown, recovery: NonNullable<typeof deps.chatResume>) => {
        if (typeof params !== 'object' || !params || Array.isArray(params)) throw new ChannelHostRequestError('INVALID_PARAMS');
        const { sessionId, personalChatId, environmentVariables, mcpCallerGrantEnvelope } = params as Record<string, unknown>;
        if (typeof sessionId !== 'string' || !sessionId.trim()) throw new ChannelHostRequestError('INVALID_PARAMS');
        if (method === 'chat-session-state') return recovery.state(sessionId);
        if (typeof personalChatId !== 'string' || !personalChatId.trim() || !optionalString(mcpCallerGrantEnvelope)
            || (environmentVariables !== undefined && (!environmentVariables || typeof environmentVariables !== 'object'
                || Array.isArray(environmentVariables) || Object.values(environmentVariables).some(value => typeof value !== 'string')))) {
            throw new ChannelHostRequestError('INVALID_PARAMS');
        }
        if (recovery.state(sessionId) !== 'missing') throw new ChannelHostRequestError('SESSION_NOT_STOPPED');
        const requestedEnv = stripUnsafeRequestedEnvironment((environmentVariables as Record<string, string> | undefined) ?? {});
        const chatEnv = Object.fromEntries(Object.entries(requestedEnv).filter(([key]) => key.toUpperCase() !== 'HAPPY_PROJECT_SANDBOX_CONFIG'));
        const result = await recovery.resume(sessionId, {
            personalChatId,
            ...(environmentVariables === undefined ? {} : { environmentVariables: chatEnv }),
            mcpCallerGrantEnvelope: mcpCallerGrantEnvelope as string | undefined,
        });
        if (result.type !== 'success' || result.sessionId !== sessionId) throw new ChannelHostRequestError('RESUME_FAILED');
        return result.sessionId;
    };

    return {
        async handle(method, params) {
            if (method === 'spawn') return spawn(params);
            if (method === 'dek') return dek(params);
            if (deps.chatResume && (method === 'chat-session-state' || method === 'resume-chat')) return chatRequest(method, params, deps.chatResume);
            throw new ChannelHostRequestError('METHOD_UNKNOWN');
        },
    };
}

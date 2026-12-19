import { PERSONAL_ENDPOINT_BINDING_ENV, personalEndpointMarker } from '@/daemon/personalLlmEndpoint';
/**
 * Session Metadata Factory
 *
 * Creates session state and metadata objects for all backends (Claude, Codex, Gemini).
 * This follows DRY principles by providing a single implementation for all backends.
 *
 * @module createSessionMetadata
 */

import { SAYCODE_PROMPT_PACK_VERSION } from '@/prompt/saycodePromptPack';
import { RPC_BINDING_CAPABILITY } from '@slopus/happy-wire';
import os from 'node:os';
import { resolve } from 'node:path';

import type { AgentState, Metadata } from '@/api/types';
import { configuration } from '@/configuration';
import { projectPath } from '@/projectPath';
import type { SandboxConfig } from '@/persistence';
import packageJson from '../../package.json';
import type { SessionSource } from '@/utils/sessionSource';
import { readDelegatedFromEnv } from '@/utils/delegatedFrom';
import { ORG_ENDPOINT_BINDING_ENV } from '@/utils/childEnv';
import { orgEndpointMarker } from '@/daemon/orgEndpointSessionMarker';

/**
 * Backend flavor identifier for session metadata.
 */
export type BackendFlavor = 'claude' | 'codex' | 'gemini' | 'opencode' | 'openclaw' | 'grok' | 'acp';

/**
 * Options for creating session metadata.
 */
export interface CreateSessionMetadataOptions {
    /** Backend flavor (claude, codex, gemini) */
    flavor: BackendFlavor;
    /** Machine ID for server identification */
    machineId: string;
    /** How the session was started */
    startedBy?: 'daemon' | 'terminal';
    /** Active sandbox config for the session, or undefined when not used */
    sandbox?: SandboxConfig;
    /** Whether the backend runs with "dangerously skip permissions" behavior */
    dangerouslySkipPermissions?: boolean;
    /** Happy session id this session was forked from. */
    parentSessionId?: string;
    /** Happy message id used as the fork rewind point. */
    forkedFromMessageId?: string;
    /** Account that requested this spawn, if known by the caller. */
    createdBy?: { accountId: string; displayName?: string };
    /** Who started the session (takeSessionSourceFromEnv); a terminal start has none. */
    source?: SessionSource;
    /** The runner wires the unattended approval wait (codexcli-approval-session-binding R15). */
    approvalLifecycle?: boolean;
    /** Permission-grant matching implemented by this runner, not by its parent daemon. */
    permissionGrants?: NonNullable<Metadata['runtimeCapabilities']>['permissionGrants'];
    /** This runner gives its agent the Happy MCP server's linked pull request tools (not under a mandatory sandbox). */
    linkedPullRequestTools?: boolean;
}

/**
 * Result containing both state and metadata for session creation.
 */
export interface SessionMetadataResult {
    /** Agent state for session */
    state: AgentState;
    /** Session metadata */
    metadata: Metadata;
}

/**
 * Creates session state and metadata for backend agents.
 *
 * This utility consolidates the common session metadata creation logic used by
 * Codex and Gemini backends, ensuring consistency across all backend implementations.
 *
 * @param opts - Options specifying flavor, machineId, and startedBy
 * @returns Object containing state and metadata for session creation
 *
 * @example
 * ```typescript
 * const { state, metadata } = createSessionMetadata({
 *     flavor: 'gemini',
 *     machineId: settings.machineId,
 *     startedBy: opts.startedBy
 * });
 *
 * const response = await api.getOrCreateSession({ tag: sessionTag, metadata, state });
 * ```
 */
export function createSessionMetadata(opts: CreateSessionMetadataOptions): SessionMetadataResult {
    const state: AgentState = {
        controlledByUser: false,
    };
    const delegatedFrom = readDelegatedFromEnv(process.env);
    const orgLlmEndpoint = orgEndpointMarker(process.env[ORG_ENDPOINT_BINDING_ENV]);

    const metadata: Metadata = {
        path: process.cwd(),
        host: os.hostname(),
        version: packageJson.version,
        runtimeCapabilities: {
            saycodeSystemPromptPreference: true,
            // Saycode specs/prompt-delivery-restructure R6: only the runners that render the pack announce it.
            ...(opts.flavor === 'claude' || opts.flavor === 'codex' ? { saycodePromptPack: SAYCODE_PROMPT_PACK_VERSION } : {}),
            ...(opts.approvalLifecycle ? { approvalLifecycle: 1 as const } : {}),
            ...(opts.permissionGrants ? { permissionGrants: opts.permissionGrants } : {}),
            ...(opts.linkedPullRequestTools ? { linkedPullRequests: 1 as const } : {}),
        },
        rpcBinding: RPC_BINDING_CAPABILITY,
        os: os.platform(),
        machineId: opts.machineId,
        homeDir: os.homedir(),
        happyHomeDir: configuration.happyHomeDir,
        happyLibDir: projectPath(),
        happyToolsDir: resolve(projectPath(), 'tools', 'unpacked'),
        startedFromDaemon: opts.startedBy === 'daemon',
        hostPid: process.pid,
        startedBy: opts.startedBy || 'terminal',
        lifecycleState: 'running',
        lifecycleStateSince: Date.now(),
        flavor: opts.flavor,
        sandbox: opts.sandbox?.enabled ? opts.sandbox : null,
        dangerouslySkipPermissions: opts.dangerouslySkipPermissions ?? null,
        ...(opts.parentSessionId ? { parentSessionId: opts.parentSessionId } : {}),
        ...(opts.forkedFromMessageId ? { forkedFromMessageId: opts.forkedFromMessageId } : {}),
        ...(opts.createdBy ? { createdBy: opts.createdBy } : {}),
        ...(opts.source ? { source: opts.source } : {}),
        // Read here rather than by each runner: every flavor a delegated spawn can start records it.
        ...(delegatedFrom ? { delegatedFrom } : {}),
        // The daemon wrote the binding into this process's environment; the metadata keeps its non-secret half (r3).
        ...(orgLlmEndpoint ? { orgLlmEndpoint } : {}),
        ...(process.env[PERSONAL_ENDPOINT_BINDING_ENV] ? { personalLlmEndpoint: personalEndpointMarker(process.env[PERSONAL_ENDPOINT_BINDING_ENV]) } : {}),
    };

    return { state, metadata };
}

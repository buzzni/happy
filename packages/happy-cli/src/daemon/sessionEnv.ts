import { parsePersonalEndpointSelection, PERSONAL_ENDPOINT_BINDING_ENV, PERSONAL_ENDPOINT_LEASE_ENV, personalEndpointMarker, type PersonalEndpointSelection } from './personalLlmEndpoint'
import { manualPersonalSelectionSchema, MANUAL_PERSONAL_ENV, type ManualPersonalSelection } from './manualPersonalClaude'
import { MachineSetupTokenBindingV2Schema, parseCanonicalOrgSetupTokenJson, type MachineSetupTokenBindingV2 } from '@slopus/happy-wire'
import { randomBytes } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { z } from 'zod'
/**
 * Session spawn environments: what a daemon-spawned child gets explicitly on
 * top of an inherited environment that `sanitizeChildEnv` (utils/childEnv.ts)
 * has already cleared of other sessions' lineage, identity and credentials.
 */
import { CLAUDE_AUTH_OVERRIDE_ENV_KEYS } from '@/claude/utils/claudeAuthOverrideEnv'
import {
    CHECKPOINT_SPAWN_CONTEXT_ENV_KEY,
    readCheckpointSpawnContext,
} from '@/checkpoint/checkpointSpawnContext'
import {
    HAPPY_AI_AUTH_CONNECTION_VERSION_ENV,
    HAPPY_AI_AUTH_SOURCE_ENV,
    normalizeAiAuthSource,
    resolveAppliedAiAuthSource,
    type AiAuthSource,
} from '@/usage/aiAuthSource'
import { ADDITIONAL_DIRECTORIES_ENV, APPROVED_WRITE_ROOTS_ENV, readAdditionalDirectoriesEnvironment } from '@/utils/additionalDirectoriesEnv'
import { expandEnvironmentVariables } from '@/utils/expandEnvVars'
import { normalizeSessionSource, SESSION_SOURCE_ENV } from '@/utils/sessionSource'
import { DELEGATED_ATTENDANCE_ENV, parseDelegatedAttendance } from '@/api/turnAttendance'
import { ORG_ENDPOINT_BINDING_ENV, ORG_ENDPOINT_UNREPORTED_ENV, ORG_SUBAGENT_LAUNCH_ENV, ORG_SUBAGENT_OPERATION_ENV, sanitizeChildEnv, SETUP_TOKEN_BINDING_ENV } from '@/utils/childEnv'
import { OUTPUT_FORMAT_ENV, parseOutputFormat } from '@/claude/structuredOutput'
import { APP_PROFILE_ENV, parseAppProfile } from '@/claude/appProfile'
import { INPUT_EVIDENCE_ENV, requestedInputEvidenceEnvironment } from '@/utils/inputEvidenceSettings'
import { AGENT_PLAN_DESCRIPTOR_ENV, AGENT_PLAN_SECRET_ENV } from '@/launcher/agentPlanLaunch'
import { AGENT_PLAN_THREADS_DIR_ENV } from '@/launcher/agentPlanThreads'
import { DELEGATED_FROM_MACHINE_ENV, DELEGATED_FROM_SESSION_ENV } from '@/utils/delegatedFrom'

function isValidAppProfileSeed(raw: string): boolean {
    try {
        return parseAppProfile(JSON.parse(raw)) !== undefined
    } catch {
        return false
    }
}

function isValidOutputFormatSeed(raw: string): boolean {
    try {
        return parseOutputFormat(JSON.parse(raw)) !== undefined
    } catch {
        return false
    }
}

export { ORG_ENDPOINT_BINDING_ENV, ORG_ENDPOINT_UNREPORTED_ENV, SETUP_TOKEN_BINDING_ENV }

const SAYCODE_AGENT_ENV_KEYS = [
    'SAYCODE_AGENT_ENV',
    'SAYCODE_AGENT_ROOT',
    // The tree siblings may live in (saycode-cli 0.4.0, Desktop ADR-061). Without it a
    // resumed hub silently shrinks back to its own worktree.
    'SAYCODE_AGENT_SCOPE',
    'SAYCODE_AGENT_DEPTH',
    'SAYCODE_AGENT_MAX_SPAWN',
    'SAYCODE_AGENT_ID',
    // aplus-dev-studio specs/cross-machine-agent-delegation: the linked machine a delegated session was
    // started for. Only narrows (its `happy agent` refuses a second hop), so a forged one costs nothing.
    'SAYCODE_AGENT_DELEGATED_FROM',
] as const

type SaycodeAgentEnvironmentKey = typeof SAYCODE_AGENT_ENV_KEYS[number]
/** Daemon-written provenance/rejection state, never admitted from a request or inherited by another session. */
export const DAEMON_AGENT_GRANT_STATE_ENV = 'HAPPY_DAEMON_AGENT_GRANT_STATE'
const CHECKPOINT_CONTEXT_KEY = CHECKPOINT_SPAWN_CONTEXT_ENV_KEY
/** Set from the spawn option `browserContinuation` only (request environment cannot carry HAPPY_AUTOMATION_*). */
export const BROWSER_CONTINUATION_ENV = 'HAPPY_AUTOMATION_BROWSER_CONTINUATION'
/**
 * aplus specs/org-agent-plan §6.3-4 — a plan session's spawn seeds, kept with the session so every resume
 * re-applies the same descriptor and grant (the server accepts the same session id again). They stay spawn
 * seeds in the child: the runner reads and deletes them and `HAPPY_INITIAL_` never reaches Codex. The record
 * lives in owner-only sessions.json beside the session's data key.
 */
const AGENT_PLAN_SEED_KEYS = [AGENT_PLAN_DESCRIPTOR_ENV, AGENT_PLAN_SECRET_ENV, AGENT_PLAN_THREADS_DIR_ENV] as const
type AgentPlanSeedKey = typeof AGENT_PLAN_SEED_KEYS[number]
type SessionScopedEnvironmentKey = SaycodeAgentEnvironmentKey | typeof OUTPUT_FORMAT_ENV | typeof APP_PROFILE_ENV | typeof CHECKPOINT_CONTEXT_KEY | typeof SETUP_TOKEN_BINDING_ENV | typeof ORG_ENDPOINT_BINDING_ENV | typeof PERSONAL_ENDPOINT_BINDING_ENV | typeof PERSONAL_ENDPOINT_LEASE_ENV | typeof ORG_ENDPOINT_UNREPORTED_ENV | typeof ORG_SUBAGENT_LAUNCH_ENV | typeof ORG_SUBAGENT_OPERATION_ENV | 'HAPPY_WRITE_SCOPE_SESSION' | 'HAPPY_SANDBOX_POLICY_MODE' | 'HAPPY_PROJECT_SANDBOX_CONFIG' | typeof ADDITIONAL_DIRECTORIES_ENV | typeof APPROVED_WRITE_ROOTS_ENV | typeof BROWSER_CONTINUATION_ENV | typeof INPUT_EVIDENCE_ENV | typeof MANUAL_PERSONAL_ENV | AgentPlanSeedKey | 'HAPPY_AI_AUTH_SELECTION'

export type SaycodeAgentEnvironment = Partial<Record<SessionScopedEnvironmentKey | typeof DAEMON_AGENT_GRANT_STATE_ENV, string>>

/**
 * Who asked for one spawn: requester identity (specs/session-created-by) and source
 * (aplus-dev-studio specs/session-source-metadata). Re-supplied on every spawn, never
 * lineage — all three live under the scrubbed HAPPY_CREATED_BY prefix. A malformed
 * source is dropped, never stored.
 */
export function buildSessionRequesterEnv(options: {
    createdByAccountId?: string
    createdByDisplayName?: string
    sessionSource?: unknown
    delegatedFrom?: { machineId: string; sessionId: string }
}): Record<string, string> {
    const env: Record<string, string> = {}
    if (options.createdByAccountId) env.HAPPY_CREATED_BY_ACCOUNT_ID = options.createdByAccountId
    if (options.createdByDisplayName) env.HAPPY_CREATED_BY_DISPLAY_NAME = options.createdByDisplayName
    if (options.delegatedFrom) {
        env[DELEGATED_FROM_MACHINE_ENV] = options.delegatedFrom.machineId
        env[DELEGATED_FROM_SESSION_ENV] = options.delegatedFrom.sessionId
    }
    const source = normalizeSessionSource(options.sessionSource)
    if (source) env[SESSION_SOURCE_ENV] = source
    return env
}

/** Builds one child environment after removing stale inherited lineage. */
export function buildSessionSpawnEnvironment(
    inherited: NodeJS.ProcessEnv,
    explicit: Record<string, string>,
): Record<string, string> {
    return {
        ...sanitizeChildEnv(inherited),
        ...explicit,
    }
}

/**
 * The Saycode agent capability is supplied per spawn, not inherited.
 *
 * A spawn request carries it in two legitimate cases: the client seeds a root
 * (depth 0) session, and `happy agent spawn` seeds a child (depth + 1) through
 * this same daemon RPC. Scrubbing it with the rest of the lineage left every
 * session without the capability while the orchestration prompt still told it
 * to use `happy agent` — 2026-09-13, `not_agent_env` everywhere.
 *
 * Only these keys, with values saycode-cli can actually use, pass through; a
 * grant that fails any check is dropped whole. A partial grant is worse than
 * none: SAYCODE_AGENT_ENV without a usable root fails isAgentEnv anyway, and a
 * rejected scope would silently shrink the tree the session can see.
 */
const DIRECTORY_VALUE = /^(\/|[A-Za-z]:[\\/]|\\\\)/
const COUNT_VALUE = /^\d{1,9}$/
const AGENT_ID_VALUE = /^[A-Za-z0-9_-]{1,64}$/
const MACHINE_ID_VALUE = /^[A-Za-z0-9_.:-]{1,128}$/

function readRequestedSaycodeAgentGrant(
    requested: Record<string, string>,
): SaycodeAgentEnvironment | undefined {
    if (requested.SAYCODE_AGENT_ENV !== '1') return undefined
    const isValid = (key: SaycodeAgentEnvironmentKey, pattern: RegExp): boolean => {
        const value = requested[key]
        return value === undefined || pattern.test(value.trim())
    }
    const root = requested.SAYCODE_AGENT_ROOT?.trim()
    if (!root || !DIRECTORY_VALUE.test(root)) return undefined
    if (!isValid('SAYCODE_AGENT_SCOPE', DIRECTORY_VALUE)) return undefined
    if (!isValid('SAYCODE_AGENT_DEPTH', COUNT_VALUE)) return undefined
    if (!isValid('SAYCODE_AGENT_MAX_SPAWN', COUNT_VALUE)) return undefined
    if (!isValid('SAYCODE_AGENT_ID', AGENT_ID_VALUE)) return undefined
    if (!isValid('SAYCODE_AGENT_DELEGATED_FROM', MACHINE_ID_VALUE)) return undefined
    return Object.fromEntries(
        SAYCODE_AGENT_ENV_KEYS.flatMap((key) => requested[key] === undefined ? [] : [[key, requested[key]]]),
    )
}

/**
 * A client spawn request that carries no agent grant at all gets a root grant at its directory.
 *
 * Every session's prompt tells it to use `happy agent`, but each client had to
 * seed the grant itself, and one spawn path after another forgot (web
 * 2026-09-13, the mobile app and the web handoff path 2026-11-05): those
 * sessions answered not_agent_env. Seeding here covers every client, including
 * ones already installed.
 *
 * This adds no authority: a requester could already send a depth-0 grant
 * itself. A request carrying any SAYCODE_AGENT_* key is left alone, so a child
 * seed or a capped hub keeps its own values and a broken grant is still dropped
 * whole instead of coming back as a fresh depth-0 budget. The scope stays at
 * the directory and MAX_SPAWN is left to the machine-capacity tier.
 * Call only with daemon-owned captured state, or after request validation: the
 * root marker is trusted provenance and must never be copied from request env.
 */
export function withDefaultSaycodeAgentGrant<T extends Partial<Record<string, string>>>(
    requested: T | undefined,
    directory: unknown,
    newAgentId: () => string = () => `ac-${randomBytes(8).toString('hex')}`,
): T | undefined {
    if (requested?.[DAEMON_AGENT_GRANT_STATE_ENV] !== undefined) return requested
    if (requested && Object.entries(requested).some(([key, value]) => key.startsWith('SAYCODE_AGENT_') && value !== undefined)) return requested
    const root = typeof directory === 'string' ? directory.trim() : ''
    if (!DIRECTORY_VALUE.test(root)) return requested
    const base = requested ?? ({} as T)
    return {
        ...base,
        SAYCODE_AGENT_ENV: '1',
        SAYCODE_AGENT_ROOT: root,
        SAYCODE_AGENT_DEPTH: '0',
        SAYCODE_AGENT_ID: newAgentId(),
        [DAEMON_AGENT_GRANT_STATE_ENV]: 'root',
    }
}

/**
 * A spawn, resume or automation request supplies environment for the session, but the Happy process
 * itself runs with it first — before the claude UID switch and the sandbox. Variables that make that
 * process (node, the shells and git it runs) load code, change its paths or trust, or steer Happy's own
 * internals would run the requester's code as the daemon user, who holds the daemon token. Any company
 * member can send such a request, so these never come from one; ordinary project variables still do.
 */
const UNSAFE_REQUEST_ENV_KEYS = new Set([
    'NODE_OPTIONS', 'NODE_PATH', 'NODE_EXTRA_CA_CERTS', 'NODE_TLS_REJECT_UNAUTHORIZED', 'NODE_REPL_EXTERNAL_MODULE',
    'NODE_ICU_DATA', 'NODE_PRESERVE_SYMLINKS', 'NODE_PRESERVE_SYMLINKS_MAIN',
    'PATH', 'HOME', 'SHELL', 'BASH_ENV', 'ENV', 'ZDOTDIR', 'IFS', 'PROMPT_COMMAND', 'TMPDIR',
    'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR',
    // Where the agent sends its requests and under which headers (aplus specs/org-llm-endpoints D1): a project
    // variable would carry the session's credential to any address. The platform sets these itself, never a request.
    'ANTHROPIC_BASE_URL', 'ANTHROPIC_BEDROCK_BASE_URL', 'ANTHROPIC_VERTEX_BASE_URL', 'ANTHROPIC_CUSTOM_HEADERS',
    // The transport itself: a socket path sends every request to a local listener under an unchanged address and token (r3).
    'ANTHROPIC_UNIX_SOCKET',
    'SSL_CERT_FILE', 'SSL_CERT_DIR', 'SSH_ASKPASS', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME',
    // OpenSSL loads config, providers and engines (code) from these; bash runs startup options and traces.
    'OPENSSL_CONF', 'OPENSSL_MODULES', 'OPENSSL_ENGINES', 'SHELLOPTS', 'BASHOPTS', 'PS4',
])
const UNSAFE_REQUEST_ENV_PREFIXES = ['LD_', 'DYLD_', 'GIT_', 'HAPPY_', 'SAYCODE_', 'BASH_FUNC_']
/** Request values under the Happy/Saycode prefixes that are legitimately per-session (validated elsewhere). */
const REQUEST_ENV_ALLOWED_INTERNAL = new Set(['HAPPY_PROJECT_SANDBOX_CONFIG'])

function isUnsafeRequestKey(key: string): boolean {
    // Environment names are case-insensitive on Windows (Path, node_options): compare them upper-cased.
    const name = key.toUpperCase()
    // Commit identity only; every other GIT_* variable can point git at config, hooks or programs.
    if (REQUEST_ENV_ALLOWED_INTERNAL.has(name) || /^GIT_(AUTHOR|COMMITTER)_(NAME|EMAIL|DATE)$/.test(name)) return false
    if (UNSAFE_REQUEST_ENV_KEYS.has(name) || name.endsWith('_PROXY')) return true
    return UNSAFE_REQUEST_ENV_PREFIXES.some((prefix) => name.startsWith(prefix))
}

/** Returns a copy of request-supplied environment without the variables above. */
export function stripUnsafeRequestedEnvironment(requested: Record<string, string>): Record<string, string> {
    return Object.fromEntries(Object.entries(requested).filter(([key]) => !isUnsafeRequestKey(key)))
}

/**
 * The browser PoC harness points a session at its Runtime and grant file through the request. Only an
 * isolated PoC daemon started with HAPPY_BROWSER_POC_REQUEST_ENV=1 (its own environment, never a request;
 * the installer never sets it) admits these two.
 */
const POC_BROWSER_TASK_REQUEST_KEYS = ['HAPPY_BROWSER_TASK_RUNTIME_URL', 'HAPPY_BROWSER_TASK_GRANT_FILE'] as const

/**
 * The delegating parent's attendance (aplus-dev-studio specs/codexcli-approval-session-binding R12)
 * a `happy agent spawn` request carries for the child's first prompt. Only the two values pass;
 * a forged one can only make the child decline sooner or wait, never approve.
 */
function readRequestedDelegatedAttendance(requested: Record<string, string>): Record<string, string> {
    const value = Object.hasOwn(requested, DELEGATED_ATTENDANCE_ENV) ? parseDelegatedAttendance(requested[DELEGATED_ATTENDANCE_ENV]) : null
    return value ? { [DELEGATED_ATTENDANCE_ENV]: value } : {}
}

/** Keeps request-supplied project env from impersonating daemon-owned session state. */
export function buildSpawnRequestEnvironment(
    auth: Record<string, string>,
    requested: Record<string, string> | undefined,
    options: { allowPocBrowserTaskEnv?: boolean; defaultAgentRoot?: string } = {},
): Record<string, string> {
    const grant = readRequestedSaycodeAgentGrant(requested ?? {})
    const hasRequestedGrant = Object.entries(requested ?? {}).some(([key, value]) => key.startsWith('SAYCODE_AGENT_') && value !== undefined)
    const agentEnvironment = grant ?? (hasRequestedGrant
        ? { [DAEMON_AGENT_GRANT_STATE_ENV]: 'rejected' }
        : withDefaultSaycodeAgentGrant<SaycodeAgentEnvironment>(undefined, options.defaultAgentRoot))
    const poc = options.allowPocBrowserTaskEnv
        ? Object.fromEntries(POC_BROWSER_TASK_REQUEST_KEYS.flatMap((key) => requested?.[key] === undefined ? [] : [[key, requested[key]]]))
        : {}
    return {
        ...sanitizeChildEnv(stripUnsafeRequestedEnvironment(requested ?? {})),
        ...poc,
        // The agent grant is re-admitted only after its own validation (paths and counts).
        ...agentEnvironment,
        ...readRequestedDelegatedAttendance(requested ?? {}),
        ...auth,
        ...requestedInputEvidenceEnvironment(requested ?? {}),
    }
}

export function overlayManagedCredentialEnvironment(
    requested: Record<string, string>,
    managed: Record<string, string>,
): Record<string, string> {
    return { ...stripManagedCredentialConflicts(requested, managed), ...managed }
}

const MANAGED_BASE_URL_OWNED_ENV_KEYS = [
    'ANTHROPIC_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL',
    'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'CLAUDE_CODE_MAX_CONTEXT_TOKENS',
] as const

export function stripManagedCredentialConflicts(
    requested: Record<string, string>,
    managed: Record<string, string>,
): Record<string, string> {
    const effectiveRequested = { ...requested }
    for (const key of Object.keys(managed)) delete effectiveRequested[key]
    // A managed environment that names the address owns the whole routing (the Z.AI lease, an organization LLM
    // endpoint): a requested model or context limit was chosen for another backend. An empty value is a cleared
    // key, not an owner.
    if (managed.ANTHROPIC_BASE_URL) {
        // ANTHROPIC_AUTH_TOKEN and ANTHROPIC_BASE_URL are in the shared list but
        // are set by the managed environment itself, so the loop above already removed them.
        for (const key of CLAUDE_AUTH_OVERRIDE_ENV_KEYS) delete effectiveRequested[key]
        for (const key of MANAGED_BASE_URL_OWNED_ENV_KEYS) delete effectiveRequested[key]
    }
    // A bound setup-token session spends only that token; the model choice stays the user's.
    if (managed.CLAUDE_CODE_OAUTH_TOKEN) {
        for (const key of CLAUDE_AUTH_OVERRIDE_ENV_KEYS) delete effectiveRequested[key]
    }
    return effectiveRequested
}

export function buildManagedSessionSpawnEnvironment(
    inherited: NodeJS.ProcessEnv,
    explicit: Record<string, string>,
    managed: Record<string, string>,
): Record<string, string> {
    return overlayManagedCredentialEnvironment(
        buildSessionSpawnEnvironment(inherited, explicit),
        managed,
    )
}

/** Retains only the per-session Saycode capability needed by a later resume. */
export function captureSaycodeAgentEnvironment(
    env: NodeJS.ProcessEnv,
): SaycodeAgentEnvironment | undefined {
    const captured: SaycodeAgentEnvironment = {}
    for (const key of [ORG_SUBAGENT_LAUNCH_ENV, ORG_SUBAGENT_OPERATION_ENV] as const) {
        if (env[key] !== undefined) captured[key] = /^[A-Za-z0-9_-]{1,128}$/.test(env[key]!) ? env[key] : ''
    }
    const grantState = env[DAEMON_AGENT_GRANT_STATE_ENV]
    if (grantState === 'root' || grantState === 'rejected') captured[DAEMON_AGENT_GRANT_STATE_ENV] = grantState
    if (env[MANUAL_PERSONAL_ENV] !== undefined) captured[MANUAL_PERSONAL_ENV] = /^[a-f0-9]{64}$/.test(env[MANUAL_PERSONAL_ENV]!) ? env[MANUAL_PERSONAL_ENV] : ''
    if (env[INPUT_EVIDENCE_ENV] === '0' || env[INPUT_EVIDENCE_ENV] === '1') captured[INPUT_EVIDENCE_ENV] = env[INPUT_EVIDENCE_ENV]
    if (env.SAYCODE_AGENT_ENV === '1' && env.SAYCODE_AGENT_ROOT?.trim()) {
        Object.assign(captured, Object.fromEntries(
            SAYCODE_AGENT_ENV_KEYS.flatMap((key) => env[key] === undefined ? [] : [[key, env[key]]]),
        ))
    }
    // Sandbox policy belongs to every session, including sessions without agent control.
    if (env.HAPPY_PROJECT_SANDBOX_CONFIG !== undefined) {
        captured.HAPPY_PROJECT_SANDBOX_CONFIG = env.HAPPY_WRITE_SCOPE_BASE_CONFIG ?? env.HAPPY_PROJECT_SANDBOX_CONFIG
    }
    if (env.HAPPY_WRITE_SCOPE_SESSION === '1') {
        captured.HAPPY_WRITE_SCOPE_SESSION = '1'; captured.HAPPY_SANDBOX_POLICY_MODE = 'mandatory';
    }
    // Which sandbox roots were user-granted, so a resume can keep or replace exactly those.
    const additionalDirectories = env[ADDITIONAL_DIRECTORIES_ENV]
    if (additionalDirectories !== undefined && isValidAdditionalDirectories(additionalDirectories)) {
        captured[ADDITIONAL_DIRECTORIES_ENV] = additionalDirectories
    }
    // Likewise the folders the machine owner approved, so a resume withdraws a revoked one (aplus specs/approved-folder-roots R11).
    const approvedWriteRoots = env[APPROVED_WRITE_ROOTS_ENV]
    if (approvedWriteRoots !== undefined && isValidApprovedWriteRoots(approvedWriteRoots)) captured[APPROVED_WRITE_ROOTS_ENV] = approvedWriteRoots
    // A structured session keeps its schema across a resume (claude-cli-benchmark-followups R2); the
    // runner consumes the seed again. Only a format that still parses is kept.
    const outputFormat = env[OUTPUT_FORMAT_ENV]
    if (outputFormat !== undefined && isValidOutputFormatSeed(outputFormat)) captured[OUTPUT_FORMAT_ENV] = outputFormat
    // An agent app session keeps its profile across a resume (aplus agent-app-api T5): without it the session would run with
    // every tool and setting of the machine. A record that no longer parses stays as an empty marker the runner refuses.
    const appProfile = env[APP_PROFILE_ENV]
    if (appProfile !== undefined) captured[APP_PROFILE_ENV] = isValidAppProfileSeed(appProfile) ? appProfile : ''
    // A Studio Chat(beta) session keeps being parked across the resumes an Agent Browser attention causes.
    if (env[BROWSER_CONTINUATION_ENV] === '1') captured[BROWSER_CONTINUATION_ENV] = '1'
    // A resumed personal session must be proven again, never fall to the default credential: keep only the selection.
    // A manual personal selection (MANUAL_PERSONAL_ENV) keeps its own setup-token resume record instead.
    if (env[HAPPY_AI_AUTH_SOURCE_ENV] === 'personal-subscription' && env.CLAUDE_CODE_OAUTH_TOKEN && env[MANUAL_PERSONAL_ENV] === undefined) captured[PERSONAL_SELECTION_ENV] = 'machine-personal'
    const binding = env[SETUP_TOKEN_BINDING_ENV]
    // A malformed record must stay bound-but-invalid through every capture/persistence
    // path. Keep no corrupt bytes; the resume guard rejects this bounded marker.
    if (binding !== undefined) captured[SETUP_TOKEN_BINDING_ENV] = parseSetupTokenBinding(binding) ? binding : ''
    // Same sentinel rule as the setup-token binding: a corrupt record stays bound-but-invalid and the resume refuses it.
    if (env[PERSONAL_ENDPOINT_LEASE_ENV] && /^[\w-]{1,128}$/.test(env[PERSONAL_ENDPOINT_LEASE_ENV]!)) captured[PERSONAL_ENDPOINT_LEASE_ENV] = env[PERSONAL_ENDPOINT_LEASE_ENV]
    const personalBinding = env[PERSONAL_ENDPOINT_BINDING_ENV]
    if (personalBinding !== undefined) {
        try { captured[PERSONAL_ENDPOINT_BINDING_ENV] = personalEndpointMarker(personalBinding) ? personalBinding : '' }
        catch { captured[PERSONAL_ENDPOINT_BINDING_ENV] = '' } // Preserve the invalid binding so resume refuses it.
    }
    const orgEndpointBinding = env[ORG_ENDPOINT_BINDING_ENV]
    if (orgEndpointBinding !== undefined) captured[ORG_ENDPOINT_BINDING_ENV] = parseOrgEndpointBinding(orgEndpointBinding) ? orgEndpointBinding : ''
    // An undelivered start report travels with the record until Studio has it (r3); any other value is dropped.
    if (env[ORG_ENDPOINT_UNREPORTED_ENV] === '1') captured[ORG_ENDPOINT_UNREPORTED_ENV] = '1'
    if (env[AGENT_PLAN_DESCRIPTOR_ENV] && env[AGENT_PLAN_SECRET_ENV]) {
        for (const key of AGENT_PLAN_SEED_KEYS) if (env[key]) captured[key] = env[key]
    }
    const encodedCheckpointContext = env[CHECKPOINT_CONTEXT_KEY]
    if (encodedCheckpointContext && readCheckpointSpawnContext(env)) {
        captured[CHECKPOINT_CONTEXT_KEY] = encodedCheckpointContext
    }
    return Object.keys(captured).length > 0 ? captured : undefined
}

const MANAGED_ACCOUNT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

const GROUP_SCOPE = /^[A-Za-z0-9_-]{1,128}$/
const BINDING_KEYS = ['version', 'managedAccountId', 'credentialGeneration', 'groupScope', 'companyId', 'userId', 'machineId', 'keyId', 'nonce', 'issuedAt'] as const

/**
 * The immutable, signed facts a bound session keeps: who the server said may bind
 * which managed account at which generation. No token and no grant envelope.
 */
export type UserSetupTokenBinding = {
    principalType?: 'user'
    managedAccountId: string; credentialGeneration: number; groupScope: string; companyId: string
    userId: string; machineId: string; keyId: string; nonce: string; issuedAt: number
    tokenProof?: string
}

const executionSchema = z.object({ sessionId: z.string().min(1).max(128), initialNonce: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    issueOperationId: z.string().min(1).max(128), sessionOwnerAccountId: z.string().min(1).max(128), machineOwnerAccountId: z.string().min(1).max(128) }).strict()
export type MachineSetupTokenBindingRecord = MachineSetupTokenBindingV2 & { execution: z.infer<typeof executionSchema> }
export type SetupTokenBinding = UserSetupTokenBinding | MachineSetupTokenBindingRecord
export const isMachineSetupTokenBinding = (binding: SetupTokenBinding): binding is MachineSetupTokenBindingRecord => binding.principalType === 'machine'

export function formatSetupTokenBinding(binding: SetupTokenBinding): string {
    if (isMachineSetupTokenBinding(binding)) return JSON.stringify(binding)
    return JSON.stringify({ ...Object.fromEntries(BINDING_KEYS.map((key) => [key, key === 'version' ? 1 : binding[key]])), ...(binding.tokenProof ? { tokenProof: binding.tokenProof } : {}) })
}

/**
 * The managed account an unbound shared-PC launch spends (Saycode specs/shared-pc-session-account-continuation).
 * Daemon-written like the binding: no Studio binding exists, so the daemon moves such a session within the
 * accounts assigned to this PC.
 */
export const SETUP_TOKEN_SHARED_ACCOUNT_ENV = 'HAPPY_AI_AUTH_SETUP_TOKEN_SHARED_ACCOUNT'
const SHARED_MACHINE_AUTHORITY = 'shared-machine:'

/** The managed account an unbound shared-PC environment spends; undefined for any other environment. */
export function sharedMachineSetupTokenAccount(env: Record<string, string | undefined>): string | undefined {
    const managedAccountId = env[SETUP_TOKEN_SHARED_ACCOUNT_ENV]
    return env.HAPPY_AI_AUTH_SETUP_TOKEN_LEGACY_SHARED === '1' && !env[SETUP_TOKEN_BINDING_ENV] && managedAccountId && MANAGED_ACCOUNT_ID.test(managedAccountId)
        ? managedAccountId : undefined
}

/** What a shared-PC session reports and switches against, in place of a binding record. */
export function sharedMachineSetupTokenAuthority(env: Record<string, string | undefined>): string | undefined {
    const managedAccountId = sharedMachineSetupTokenAccount(env)
    return managedAccountId ? `${SHARED_MACHINE_AUTHORITY}${managedAccountId}` : undefined
}

/** The managed account a shared-PC authority names; undefined for a binding record or anything else. */
export function parseSharedMachineSetupTokenAuthority(value: string): string | undefined {
    const managedAccountId = value.startsWith(SHARED_MACHINE_AUTHORITY) ? value.slice(SHARED_MACHINE_AUTHORITY.length) : ''
    return MANAGED_ACCOUNT_ID.test(managedAccountId) ? managedAccountId : undefined
}

function parseSetupTokenBinding(value: string): SetupTokenBinding | null {
    try {
        if (value.length > 8192) return null
        const parsed = parseCanonicalOrgSetupTokenJson(value) as Record<string, unknown>
        if (parsed?.version === 2) {
            const { execution, ...body } = parsed
            return { ...MachineSetupTokenBindingV2Schema.parse(body), execution: executionSchema.parse(execution) }
        }
        if (parsed?.version !== 1 || BINDING_KEYS.some(key => !(key in parsed))
            || Object.keys(parsed).some(key => !(BINDING_KEYS as readonly string[]).includes(key) && key !== 'tokenProof')
            || ('tokenProof' in parsed && (typeof parsed.tokenProof !== 'string' || !/^[a-f0-9]{64}$/.test(parsed.tokenProof)))
            || typeof parsed.managedAccountId !== 'string' || !MANAGED_ACCOUNT_ID.test(parsed.managedAccountId)
            || typeof parsed.nonce !== 'string' || !MANAGED_ACCOUNT_ID.test(parsed.nonce)
            || ![parsed.groupScope, parsed.companyId, parsed.userId, parsed.machineId].every((id) => typeof id === 'string' && GROUP_SCOPE.test(id))
            || typeof parsed.keyId !== 'string' || !/^[a-f0-9]{64}$/.test(parsed.keyId)
            || ![parsed.credentialGeneration, parsed.issuedAt].every((n) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 1)) return null
        const { version: _version, ...binding } = parsed
        return binding as SetupTokenBinding
    } catch { return null }
}

/**
 * What a resume must bind: exactly the recorded account, generation and owner. No
 * new grant is needed (the original one was verified and consumed); the journal and
 * storage are re-checked instead. A corrupt record refuses the resume.
 */
/** Set by the daemon on a resumed session it moved onto another organization account (Saycode specs/managed-account-session-continuation). */
export const SETUP_TOKEN_RESUME_REBOUND_ENV = 'HAPPY_SETUP_TOKEN_RESUME_REBOUND'

const PERSONAL_SELECTION_ENV = 'HAPPY_AI_AUTH_SELECTION'
/** The recorded explicit personal selection of a session being resumed; anything else recorded there is refused. */
export function readPersonalResumeSelection(agentEnvironment: SaycodeAgentEnvironment | undefined): { kind: 'machine-personal' } | undefined {
    const raw = agentEnvironment?.[PERSONAL_SELECTION_ENV]
    if (raw === undefined) return undefined
    if (raw !== 'machine-personal') throw new Error('Recorded personal selection is invalid; the session is not resumed with another credential')
    return { kind: 'machine-personal' }
}

export function readSetupTokenResumeSelection(agentEnvironment: SaycodeAgentEnvironment | undefined):
    { selection: AiAuthSelection; binding: SetupTokenBinding } | undefined {
    const raw = agentEnvironment?.[SETUP_TOKEN_BINDING_ENV]
    if (raw === undefined) return undefined
    const binding = parseSetupTokenBinding(raw)
    if (!binding) throw new Error('Recorded setup-token binding is invalid; the session is not resumed with another credential')
    const { managedAccountId, credentialGeneration, groupScope } = binding
    return { selection: { kind: 'claude-setup-token', managedAccountId, groupScope, credentialGeneration,
        ...(!isMachineSetupTokenBinding(binding) && binding.tokenProof ? { credentialProofVersion: 1 as const } : {}) }, binding }
}

function isValidApprovedWriteRoots(value: string): boolean {
    try {
        const parsed = JSON.parse(value) as unknown
        const paths = (field: unknown) => Array.isArray(field) && field.length <= 64 && field.every((path) => typeof path === 'string' && isAbsolute(path))
        return !!parsed && typeof parsed === 'object' && paths((parsed as { write?: unknown }).write) && paths((parsed as { deny?: unknown }).deny)
    } catch {
        return false
    }
}

function isValidAdditionalDirectories(value: string): boolean {
    try {
        readAdditionalDirectoriesEnvironment({ [ADDITIONAL_DIRECTORIES_ENV]: value })
        return true
    } catch {
        return false
    }
}

/** Restores one tracked session's capability without inheriting the caller's. */
export function buildResumedSessionSpawnEnvironment(input: {
    inherited: NodeJS.ProcessEnv
    explicit: Record<string, string>
    runtime?: Record<string, string>
    automation?: Record<string, string>
    agentEnvironment?: SaycodeAgentEnvironment
    sessionId: string
    /** Launch cwd that becomes the agent root when the captured environment carries no grant; omit for none. */
    defaultAgentRoot?: string
}): Record<string, string> {
    const policyKey = 'HAPPY_PROJECT_SANDBOX_CONFIG'
    const agentEnvironment = input.defaultAgentRoot === undefined
        ? input.agentEnvironment
        : withDefaultSaycodeAgentGrant(input.agentEnvironment ?? {}, input.defaultAgentRoot)
    // A session keeps its own policy; explicit updates still take precedence.
    const policy = input.explicit[policyKey] ?? input.automation?.[policyKey]
        ?? input.runtime?.[policyKey] ?? agentEnvironment?.[policyKey]
    const runtime = expandEnvironmentVariables(
        sanitizeChildEnv(stripUnsafeRequestedEnvironment(input.runtime ?? {})),
    )
    const automation = expandEnvironmentVariables(
        sanitizeChildEnv(stripUnsafeRequestedEnvironment(input.automation ?? {})),
    )
    const evidence = {
        ...requestedInputEvidenceEnvironment(agentEnvironment ?? {}),
        ...requestedInputEvidenceEnvironment(input.runtime ?? {}),
        ...requestedInputEvidenceEnvironment(input.automation ?? {}),
        ...requestedInputEvidenceEnvironment(input.explicit),
    }
    return buildSessionSpawnEnvironment({ ...input.inherited, [policyKey]: undefined }, {
        // runtime (the resume request) and automation environments are request-supplied too.
        ...runtime,
        ...automation,
        ...input.explicit,
        ...(agentEnvironment ?? {}),
        ...evidence,
        ...(policy !== undefined ? { [policyKey]: policy } : {}),
        APLUS_SESSION_ID: input.sessionId,
    })
}

/**
 * Writes down which credential a **final** child environment actually spends.
 *
 * Applied to the finished environment on purpose. The managed credential is
 * overlaid last (`overlayManagedCredentialEnvironment`), so a decision taken
 * any earlier would record the credential the child never got to use.
 *
 * The value is the daemon's to decide because the child cannot: a managed
 * lease and a person's own key reach it as the same variables. What the daemon
 * cannot name is left `unknown` — never guessed. Writing an unestablished
 * source down as a personal subscription meters the run against somebody's own
 * plan.
 */
export function applyAppliedAiAuthSourceEnv(
    env: Record<string, string>,
    /**
     * The daemon applied the platform's leased GLM credential to this spawn —
     * `resolveManagedAiCredentialEnvironment` returned something. Only the
     * daemon can say this: a person's own GLM key reaches the child through the
     * same Z.AI variables, so the environment alone never proves ownership.
     */
    platformLeaseApplied = false,
): Record<string, string> {
    /*
     * The version is **written empty, not omitted**.
     *
     * tmux only applies the keys it is handed (`-e KEY=VALUE`); a key left out
     * stays in the tmux server environment and is inherited by the next child.
     * Deleting it from this object therefore clears it on a plain spawn and
     * leaves it standing on the tmux path, where an earlier session's version
     * would pair with this session's freshly written source. Writing it empty
     * overwrites on both paths, and `readAiAuthConnectionVersion` reads an
     * empty string as "no version" — only a managed run writes a real one
     * (`applyManagedAiAuthReporting`).
     */
    return {
        ...env,
        [HAPPY_AI_AUTH_SOURCE_ENV]: resolveAppliedAiAuthSource({ env, platformLeaseApplied }),
        [HAPPY_AI_AUTH_CONNECTION_VERSION_ENV]: '',
    }
}

/**
 * Sets or removes the confirmed-delivery switch on a **final** child
 * environment.
 *
 * Applied after the merge because the daemon's own environment is inherited
 * wholesale on the default path: deleting the key from the caller's extras is
 * not enough, since a value already present in `process.env` would survive the
 * merge and turn the switch on for a launch that never asked for it.
 *
 * The switch changes delivery behaviour only. It is not an identity and grants
 * no permission.
 */
export function applyConfirmedPromptDeliveryFlag(
    env: Record<string, string>,
    required: boolean,
): Record<string, string> {
    if (required) return { ...env, HAPPY_MANAGED_REQUIRE_PROMPT_ACK: '1' }
    const { HAPPY_MANAGED_REQUIRE_PROMPT_ACK: _removed, ...rest } = env
    return rest
}

/**
 * Which credential the requester explicitly chose for **one** BYOS spawn.
 *
 * Two kinds only, and the set is closed. A value outside it is rejected rather
 * than ignored: a silently dropped selection runs the session on whatever the
 * machine would have used anyway, which is the outcome the person was trying
 * to avoid by choosing.
 */
export const AI_AUTH_SELECTION_KINDS = ['machine-personal', 'org-bundle', 'claude-setup-token', 'org-endpoint', 'personal-endpoint'] as const

export type AiAuthSelectionKind = (typeof AI_AUTH_SELECTION_KINDS)[number]

/**
 * `claude-setup-token` pins one new Claude session to an organisation-managed
 * setup-token slot. Older daemons reject the kind, so a client gates it on
 * `ai-credential:capabilities.newSessionProfileBinding`.
 */
export type AiAuthSelection =
    | { kind: 'machine-personal' | 'org-bundle' }
    /** `bindingGrant` is required on a new spawn; a resume rebuilds the selection from the recorded binding. */
    | { kind: 'claude-setup-token'; managedAccountId: string; groupScope: string; credentialGeneration: number; bindingGrant?: string; credentialProofVersion?: 1; personalSelection?: ManualPersonalSelection }
    /**
     * An organization LLM endpoint (aplus specs/org-llm-endpoints C5): the daemon tries `candidates` (target ids,
     * the server's order) against its locally stored entry. `resume` is daemon-internal — set only when a resume
     * rebuilds the recorded target — and never read from a request.
     */
    | PersonalEndpointSelection
    | { kind: 'org-endpoint'; bindingId: string; endpointId: string; generation: number; candidates: string[]; snapshotId?: string; resume?: true }

/**
 * Advertised in `MachineMetadataSchema` so a client can tell this daemon
 * understands the selection *before* sending one. `spawn-happy-session`
 * destructures its parameters, so an older daemon drops an unknown field
 * without a word — the version says which kinds the daemon knows, which the
 * mere presence of a field cannot.
 */
export const AI_AUTH_SELECTION_CAPABILITY = { version: 1 as const }

/** Rejects anything outside the closed set, following the spawn-parameter convention. */
export function parseAiAuthSelection(value: unknown): AiAuthSelection | undefined {
    if (value === undefined) return undefined
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('AI auth selection must be an object')
    }
    const kind = (value as { kind?: unknown }).kind
    if (typeof kind !== 'string' || !(AI_AUTH_SELECTION_KINDS as readonly string[]).includes(kind)) {
        throw new Error(
            `AI auth selection kind must be one of: ${AI_AUTH_SELECTION_KINDS.join(', ')}`,
        )
    }
    if (kind === 'personal-endpoint') return parsePersonalEndpointSelection(value)
    if (kind === 'claude-setup-token') {
        const managedAccountId = (value as { managedAccountId?: unknown }).managedAccountId
        if (typeof managedAccountId !== 'string'
            || !MANAGED_ACCOUNT_ID.test(managedAccountId)) {
            throw new Error('AI auth selection claude-setup-token requires a managedAccountId')
        }
        // The group-sync scope (company) whose daemon journal must own the slot.
        const groupScope = (value as { groupScope?: unknown }).groupScope
        if (typeof groupScope !== 'string' || !GROUP_SCOPE.test(groupScope)) {
            throw new Error('AI auth selection claude-setup-token requires a groupScope')
        }
        const credentialGeneration = (value as { credentialGeneration?: unknown }).credentialGeneration
        if (!Number.isSafeInteger(credentialGeneration) || Number(credentialGeneration) < 1) {
            throw new Error('AI auth selection credentialGeneration must be a positive integer')
        }
        // The server-signed proof; verified, matched and consumed by the daemon, never persisted.
        const bindingGrant = (value as { bindingGrant?: unknown }).bindingGrant
        if (typeof bindingGrant !== 'string' || bindingGrant.length > 4096 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(bindingGrant)) {
            throw new Error('AI auth selection claude-setup-token requires a bindingGrant')
        }
        const credentialProofVersion = (value as { credentialProofVersion?: unknown }).credentialProofVersion
        if (credentialProofVersion !== undefined && credentialProofVersion !== 1) throw new Error('Unsupported setup-token credential proof version')
        const rawPersonal = (value as { personalSelection?: unknown }).personalSelection
        const personalSelection = rawPersonal === undefined ? undefined : manualPersonalSelectionSchema.parse(rawPersonal)
        return { ...(personalSelection ? { personalSelection } : {}), kind, managedAccountId, groupScope, credentialGeneration: Number(credentialGeneration), bindingGrant,
            ...(credentialProofVersion === 1 ? { credentialProofVersion } : {}) }
    }
    if (kind === 'org-endpoint') {
        const { bindingId, endpointId, generation, candidates } = value as Record<string, unknown>
        if (!isOrgEndpointId(bindingId)) throw new Error('AI auth selection org-endpoint requires a bindingId')
        if (!isOrgEndpointId(endpointId)) throw new Error('AI auth selection org-endpoint requires an endpointId')
        if (!Number.isSafeInteger(generation) || Number(generation) < 1) {
            throw new Error('AI auth selection org-endpoint generation must be a positive integer')
        }
        if (!Array.isArray(candidates) || candidates.length < 1 || candidates.length > ORG_ENDPOINT_MAX_TARGETS
            || !candidates.every(isOrgEndpointId) || new Set(candidates).size !== candidates.length) {
            throw new Error(`AI auth selection org-endpoint requires 1..${ORG_ENDPOINT_MAX_TARGETS} distinct candidates`)
        }
        const snapshotId=(value as Record<string,unknown>).snapshotId
        if(snapshotId!==undefined && !isOrgEndpointId(snapshotId)) throw new Error('Invalid org endpoint snapshot')
        return { kind, bindingId, endpointId, generation: Number(generation), candidates: [...candidates], ...(snapshotId ? {snapshotId:snapshotId as string} : {}) }
    }
    return { kind: kind as 'machine-personal' | 'org-bundle' }
}

/**
 * Ids the server hands out (binding, endpoint, target). They join into the binding record with ':', so a
 * separator can never be part of one.
 */
const ORG_ENDPOINT_ID = /^[A-Za-z0-9_-]{1,128}$/
export const ORG_ENDPOINT_MAX_TARGETS = 16
export const isOrgEndpointId = (value: unknown): value is string => typeof value === 'string' && ORG_ENDPOINT_ID.test(value)

export type OrgEndpointBinding = { bindingId: string; endpointId: string; targetId: string; generation: number; snapshotId?: string; selectedModel?: string }

export function formatOrgEndpointBinding(binding: OrgEndpointBinding): string {
    return `${binding.bindingId}:${binding.endpointId}:${binding.targetId}:${binding.generation}${binding.snapshotId ? `:${binding.snapshotId}:${Buffer.from(binding.selectedModel ?? '').toString('base64url')}` : ''}`
}

export function parseOrgEndpointBinding(value: string): OrgEndpointBinding | null {
    const parts = value.split(':')
    if ((parts.length !== 4 && parts.length !== 6) || !parts.slice(0, 3).every(isOrgEndpointId) || !/^[1-9]\d{0,14}$/.test(parts[3]!)) return null
    if(parts.length===6 && (!isOrgEndpointId(parts[4]) || !/^[A-Za-z0-9_-]{1,300}$/.test(parts[5]!))) return null
    const selectedModel=parts.length===6 ? Buffer.from(parts[5]!,'base64url').toString('utf8') : undefined
    if(selectedModel!==undefined && (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,190}$/.test(selectedModel) || Buffer.from(selectedModel).toString('base64url')!==parts[5])) return null
    return { bindingId: parts[0]!, endpointId: parts[1]!, targetId: parts[2]!, generation: Number(parts[3]), ...(parts.length===6 ? {snapshotId:parts[4]!,selectedModel} : {}) }
}

/** Which binding and target the daemon applied to a finished managed environment; what the spawn result reports. */
export function readAppliedOrgLlmEndpoint(env: Record<string, string | undefined>): { bindingId: string; targetId: string } | undefined {
    const binding = parseOrgEndpointBinding(env[ORG_ENDPOINT_BINDING_ENV] ?? '')
    return binding ? { bindingId: binding.bindingId, targetId: binding.targetId } : undefined
}

/**
 * What a resume must rebuild: the recorded target of the recorded generation, nothing else. No other target
 * is a candidate, so a resume can never move to another URL. A corrupt record refuses the resume.
 */
export function readOrgEndpointResumeSelection(agentEnvironment: SaycodeAgentEnvironment | undefined):
    Extract<AiAuthSelection, { kind: 'org-endpoint' }> | undefined {
    const raw = agentEnvironment?.[ORG_ENDPOINT_BINDING_ENV]
    if (raw === undefined) return undefined
    const binding = parseOrgEndpointBinding(raw)
    if (!binding) throw new Error('Recorded org endpoint binding is invalid; the session is not resumed with another endpoint')
    return { kind: 'org-endpoint', bindingId: binding.bindingId, endpointId: binding.endpointId, generation: binding.generation,
        candidates: [binding.targetId], ...(binding.snapshotId ? {snapshotId:binding.snapshotId} : {}), resume: true }
}

/**
 * Whether the daemon still overlays its own managed credential on this spawn.
 *
 * `machine-personal` means "this machine's own login", so the daemon must not
 * put its managed credential on top — `overlayManagedCredentialEnvironment`
 * applies last and would otherwise always win. Without a selection nothing
 * changes.
 */
/*
 * Not the unbound-default guard: an explicit `machine-personal` selection is a deliberate escape
 * from managed credentials (and is then held to the applied-source proof). The setup-token guard
 * in the AI credential runtime only applies to launches that name no selection.
 */
export function honorsManagedAiCredentials(selection: AiAuthSelection | undefined, platformPlan = false): boolean {
    if (platformPlan) return false
    return selection?.kind !== 'machine-personal'
}

/** A source the daemon applied itself — never the machine's own login. */
const DAEMON_APPLIED_AI_AUTH_SOURCES: readonly AiAuthSource[] = [
    'org-bundle',
    'platform-glm',
    'platform-gateway',
    'org-endpoint',
    'personal-endpoint',
]

export type AiAuthSelectionVerdict = {
    /** What the finished environment says this spawn actually spends. */
    appliedSource: AiAuthSource
    /** Set when the spawn must not run; the text is shown to the requester. */
    rejection?: string
}

/**
 * Compares an explicit selection against what the daemon can **prove** about
 * the credential this spawn will spend.
 *
 * An earlier revision accepted `machine-personal` on a negative confirmation —
 * "the daemon overlaid nothing of its own". That reasoning was wrong, and
 * three things it cannot see prove it:
 *
 *  - an `ANTHROPIC_API_KEY` inherited from the daemon's own environment, or
 *    injected by the project, is somebody's credential and leaves the check
 *    untouched;
 *  - an organisation Claude bundle is installed by `cswap` into machine-global
 *    files and reaches no environment variable at all — worse, `cswap import`
 *    **removes every account not in the bundle**, so on such a machine the
 *    personal login the selection names does not exist any more;
 *  - a gateway token and base URL left by any earlier layer look the same.
 *
 * All three ran green against the old rule. "I added nothing" is not "the run
 * spends your own login": it is the absence of one kind of evidence, not the
 * presence of another. Passing it silently is the failure this feature exists
 * to prevent — a selected session metered against a credential the user did
 * not choose.
 *
 * So both kinds now require a **positive** statement that the daemon applied
 * the named credential. Today no code path produces one for either kind, so
 * every explicit selection is refused. That is the state of the evidence, not
 * a special case: when a path does write `HAPPY_AI_AUTH_SOURCE` from a proven
 * application, the same comparison starts passing with no change here.
 */
export function verifyAiAuthSelection(
    selection: AiAuthSelection | undefined,
    env: Record<string, string>,
): AiAuthSelectionVerdict {
    const appliedSource = normalizeAiAuthSource(env[HAPPY_AI_AUTH_SOURCE_ENV])
    if (selection === undefined) return { appliedSource }
    if (selection.kind === 'claude-setup-token' && selection.personalSelection) return appliedSource === 'personal-subscription' && env[MANUAL_PERSONAL_ENV] === selection.personalSelection.accountRef ? { appliedSource } : { appliedSource, rejection: 'CLAUDE_PERSONAL_SELECTION_NOT_APPLIED' }
    // A personal source pins the proven token only when nothing else can authenticate or reroute the child.
    const pinnedPersonal = selection.kind !== 'machine-personal' || (!!env.CLAUDE_CODE_OAUTH_TOKEN?.trim()
        && ![...CLAUDE_AUTH_OVERRIDE_ENV_KEYS, ...PERSONAL_ROUTE_KEYS].some(key => key !== 'CLAUDE_CODE_OAUTH_TOKEN' && env[key]?.trim()))
    if (appliedSource === selectionAppliedSource(selection.kind) && pinnedPersonal) return { appliedSource }
    return {
        appliedSource,
        // A stable code lets clients explain the personal-login case; the remaining text is unchanged.
        rejection: (selection.kind === 'machine-personal' ? 'CLAUDE_PERSONAL_LOGIN_UNPROVEN: ' : '') + `AI auth selection '${selection.kind}' was requested but this daemon could not`
            + ` confirm that credential for the spawn (applied source: '${appliedSource}').`
            + ` The session is not started with a substitute credential.`,
    }
}

/**
 * A mandatory session authenticates as the sandbox user, and Happy never seeds it from the agent user's own login
 * (sandbox/DEPLOYMENT.md S6). A spawn that would pin the agent's personal token into the launcher env is refused.
 */
export function personalSandboxSeedRefusal(selection: AiAuthSelection | undefined, policyMode: 'mandatory' | 'owner-choice'): string | undefined {
    return selection?.kind === 'machine-personal' && policyMode === 'mandatory'
        ? 'CLAUDE_PERSONAL_LOGIN_SANDBOX_REFUSED: A personal Claude login is not handed to the mandatory sandbox user on this machine. The session is not started with a substitute credential.'
        : undefined
}

/**
 * A protected launch that names no credential may spend this machine's own login only when the default resolver
 * produced a credential-free environment and nothing inherited or requested would authenticate or reroute the child.
 * Ordinary (unprotected) defaults are never changed.
 */
export function protectedDefaultPersonalEligible(input: { protectedLaunch: boolean; selection: AiAuthSelection | undefined; agent: string | undefined;
    managed: Record<string, string>; env: Record<string, string | undefined> }): boolean {
    return input.protectedLaunch && input.selection === undefined && (input.agent === undefined || input.agent === 'claude')
        && !Object.keys(input.managed).length && ![...CLAUDE_AUTH_OVERRIDE_ENV_KEYS, ...PERSONAL_ROUTE_KEYS].some(key => input.env[key]?.trim())
}

/** The proven login pinned for the trusted wrapper, in the same shape as an explicit personal selection. */
export function pinProvenPersonal(env: Record<string, string>, proof: { accessToken: string; expiresAt: number }): Record<string, string> {
    return { ...env, CLAUDE_CODE_OAUTH_TOKEN: proof.accessToken, [HAPPY_AI_AUTH_SOURCE_ENV]: 'personal-subscription', HAPPY_AI_AUTH_PERSONAL_EXPIRES_AT: String(proof.expiresAt) }
}

const PERSONAL_ROUTE_KEYS = ['ANTHROPIC_PROFILE', 'CLAUDE_CODE_USE_ANTHROPIC_AWS', 'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD', 'CLAUDE_CODE_USE_MANTLE']

/** The applied source that would prove a selection was honoured. */
function selectionAppliedSource(kind: AiAuthSelectionKind): AiAuthSource {
    if (kind === 'personal-endpoint') return 'personal-endpoint'
    if (kind === 'org-endpoint') return 'org-endpoint'
    return kind === 'org-bundle' || kind === 'claude-setup-token' ? 'org-bundle' : 'personal-subscription'
}

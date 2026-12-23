import type { TurnAttendanceState } from '@/api/turnAttendance';
import type { ScopeClaudeSandbox } from '@/daemon/sessionWriteScopeClaude';
import type { ClaudeStandaloneDrain } from './claudeStandaloneDrain';
import type { LessonProposalTurn } from '@/utils/lessonProposalTurn';
import type { TurnCardSwitch } from './utils/turnCardTools';
import { ApiSessionClient } from "@/api/apiSession"
import { MessageQueue2 } from "@/utils/MessageQueue2"
import { logger } from "@/ui/logger"
import { Session } from "./session"
import type { LessonSessionHost } from '@/memory/lessonSessionHost'
import { claudeLocalLauncher, LauncherResult } from "./claudeLocalLauncher"
import { claudeRemoteLauncher } from "./claudeRemoteLauncher"
import { ApiClient } from "@/lib"
import type { JsRuntime } from "./runClaude"
import type { SandboxConfig } from "@/persistence"
import type { SandboxPolicyMode } from "@/sandbox/sandboxPolicy"
import type { McpConfigSource } from './mcpConfigSynchronizer'
import type { SaycodePromptBlockOverrides } from '@/prompt/promptProvenance'
import type { CheckpointSessionComposition } from '@/checkpoint/checkpointSessionComposition'

// Re-export permission mode type from api/types
// Single unified type with 7 modes - Codex modes mapped at SDK boundary
export type { PermissionMode } from "@/api/types"
import type { PermissionMode } from "@/api/types"
import type { ClaudeTitleBridge } from './claudeOffTurnTitle'
import type { ClaudeOutputFormat } from './structuredOutput'
import type { ClaudeAppProfile } from './appProfile'
import type { ClaudeAppWarmStart } from './appWarm'
import type { ClaudeOrgRequirements, OrgModelRequest } from './claudeOrgRequirements'
import { assertRemoteOnlyForOrgEndpoint } from './utils/orgEndpointLocalMode'

export type ClaudeEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface EnhancedMode {
    setupTokenCapacityActor?: import('./setupTokenUserCapacity').SetupTokenCapacityActor;
    setupTokenCapacityRetry?: true;
    /**
     * Whether this PC's own Claude login may run this message once the organization's account is gone (MessageMeta.personalClaudeBlocked).
     * Only on a message the member sent: a messenger request, an automation or another agent cannot decide that. Not part of the mode hash.
     */
    personalClaude?: 'allowed' | 'blocked';
    permissionMode: PermissionMode;
    model?: string;
    fallbackModel?: string;
    customSystemPrompt?: string;
    appendSystemPrompt?: string;
    /** An isolated rejected input. Consume in order without dispatching to the provider. */
    promptError?: string;
    sessionPromptHash?: string;
    /** Tokens of the client-turn blocks in `appendSystemPrompt` that belong to this turn only; not part of the mode hash. */
    turnOnlyPromptTokens?: string[];
    /** Tokens of the client-turn blocks a completed turn need not resend while unchanged (carryOverPromptBlocks.ts); not part of the mode hash. */
    carryOverPromptTokens?: string[];
    saycodeSystemPromptEnabled?: boolean;
    /** Per-block overrides; default-on blocks stay enabled, while other missing blocks inherit the master. */
    saycodePromptBlocks?: SaycodePromptBlockOverrides;
    allowedTools?: string[];
    disallowedTools?: string[];
    /** Effort level passed through to the Claude Agent SDK as the `effort` option. */
    effort?: ClaudeEffort;
    /**
     * The model this batch asked for before runtime substitution, for the organization gate
     * (codexcli-org-requirements R10.2). Batched only while an organization restricts models.
     */
    orgModel?: OrgModelRequest;
}

interface LoopOptions {
    scopeProcessSandbox?: ScopeClaudeSandbox
    path: string
    model?: string
    permissionMode?: PermissionMode
    startingMode?: 'local' | 'remote'
    onModeChange: (mode: 'local' | 'remote') => void
    mcpServers: Record<string, any>
    mcpConfig?: McpConfigSource
    session: ApiSessionClient
    api: ApiClient,
    claudeEnvVars?: Record<string, string>
    claudeArgs?: string[]
    /**
     * A managed Cloud run loads no filesystem settings.
     *
     * A settings file's `env` block is applied to the agent and wins over the
     * environment this startup produced, so `~/.claude/settings.json` on the
     * runtime image could redirect the gateway or substitute a key after the
     * approval was made. Managed runs load none of those sources.
     */
    managedSettingsLockdown?: boolean
    /** A managed Cloud run: steering and goal-setting are refused. */
    managedRun?: boolean
    /** A Windows standalone launch the daemon can drain (W0-5c). */
    standaloneDrain?: ClaudeStandaloneDrain
    /** Built by the runner; see `Session.lessons`. */
    lessons?: LessonSessionHost
    lessonProposalTurn?: LessonProposalTurn
    /** specs/desktop-next-steps-card — see `Session.turnCards`. */
    turnCards?: TurnCardSwitch
    messageQueue: MessageQueue2<EnhancedMode>
    allowedTools?: string[]
    sandboxConfig?: SandboxConfig
    sandboxPolicyMode?: SandboxPolicyMode
    checkpointComposition?: CheckpointSessionComposition
    onSessionReady?: (session: Session) => void
    onAbort?: () => void
    /** Called after /clear actually resets the provider context. */
    onSessionReset?: () => void
    onActiveUserInputAccepted?: (text: string) => void
    /** Called when a queued batch is handed to the provider, with the text of each input it joins. */
    onUserInputDelivered?: (texts: string[]) => void
    /**
     * Called when a collected batch's mode becomes the settings of an engine
     * query — the engine-applied boundary. Carries every client request the
     * batch merged, so a consumer can commit per-execution state exactly once.
     */
    onModeResolved?: (requestIds: string[] | undefined) => { model: string; effort: string | null } | null
    onModeApplied?: (requestIds: string[] | undefined, executionId: string) => { model: string; effort: string | null } | null
    /** Path to temporary settings file with SessionStart hook (required for session tracking) */
    hookSettingsPath: string
    /** Off-turn title bridge; claudeRemote provides its launch options to it. */
    offTurnTitle?: ClaudeTitleBridge
    /** JavaScript runtime to use for spawning Claude Code (default: 'node') */
    jsRuntime?: JsRuntime
    exitAfterFirstTurn?: boolean
    terminalAttach?: import('./terminalAttach/ptyHost').ClaudePtyHost
    /** Session-scoped structured output from the spawn seed (specs/claude-cli-benchmark-followups R2). */
    outputFormat?: ClaudeOutputFormat
    /** aplus-dev-studio specs/agent-app-api T5 — the app profile from the spawn seed, fixed for the process. */
    appProfile?: ClaudeAppProfile
    /** aplus-dev-studio specs/agent-app-session-prewarm — a warm app session's start; only with `appProfile`. */
    appWarm?: ClaudeAppWarmStart
    getSaycodeSystemPromptEnabled: () => boolean | undefined
    getSaycodePromptBlocks: () => SaycodePromptBlockOverrides | undefined
    /** codexcli-approval-session-binding R10a — the run's turn attendance. */
    turnAttendance?: TurnAttendanceState
    /** codexcli-org-requirements — absent outside any organization and with HAPPY_ORG_REQUIREMENTS=off. */
    orgRequirements?: ClaudeOrgRequirements
}

export async function loop(opts: LoopOptions): Promise<number> {

    // Get log path for debug display
    const logPath = logger.logFilePath;
    let session = new Session({
        api: opts.api,
        client: opts.session,
        path: opts.path,
        sessionId: null,
        claudeEnvVars: opts.claudeEnvVars,
        claudeArgs: opts.claudeArgs,
        managedSettingsLockdown: opts.managedSettingsLockdown,
        managedRun: opts.managedRun,
        standaloneDrain: opts.standaloneDrain,
        scopeProcessSandbox: opts.scopeProcessSandbox,
        mcpServers: opts.mcpServers,
        mcpConfig: opts.mcpConfig,
        logPath: logPath,
        messageQueue: opts.messageQueue,
        allowedTools: opts.allowedTools,
        sandboxConfig: opts.sandboxConfig,
        sandboxPolicyMode: opts.sandboxPolicyMode,
        checkpointComposition: opts.checkpointComposition,
        onModeChange: opts.onModeChange,
        onAbort: opts.onAbort,
        onActiveUserInputAccepted: opts.onActiveUserInputAccepted,
        onUserInputDelivered: opts.onUserInputDelivered,
        onModeResolved: opts.onModeResolved,
        onModeApplied: opts.onModeApplied,
        onSessionReset: opts.onSessionReset,
        hookSettingsPath: opts.hookSettingsPath,
        offTurnTitle: opts.offTurnTitle,
        jsRuntime: opts.jsRuntime,
        startingMode: opts.startingMode,
        exitAfterFirstTurn: opts.exitAfterFirstTurn,
        terminalAttach: opts.terminalAttach,
        outputFormat: opts.outputFormat,
        appProfile: opts.appProfile,
        appWarm: opts.appWarm,
        turnAttendance: opts.turnAttendance,
        orgRequirements: opts.orgRequirements,
        lessons: opts.lessons,
        lessonProposalTurn: opts.lessonProposalTurn,
        turnCards: opts.turnCards,
    });

    opts.onSessionReady?.(session)

    let mode: 'local' | 'remote' = opts.startingMode ?? 'local';
    while (true) {
        logger.debug(`[loop] Iteration with mode: ${mode}`);
        // A local (terminal) session has no observable turn boundary to record at.
        if ((opts.checkpointComposition?.beforeTurn || opts.checkpointComposition?.localHistory) && mode !== 'remote') {
            throw new Error('checkpoint protection supports Claude remote mode only');
        }

        if (opts.scopeProcessSandbox && mode !== 'remote') throw new Error('Scope approval supports Claude remote mode only');
        // Backstop behind the switch refusal and the start check: an endpoint session never runs the terminal's Claude.
        assertRemoteOnlyForOrgEndpoint(process.env, mode);
        switch (mode) {
            case 'local': {
                // The terminal draws no card and archives nothing.
                opts.turnCards?.set(false);
                opts.turnCards?.setArchives(false);
                const result = await claudeLocalLauncher(session, {
                    saycodeSystemPromptEnabled: opts.getSaycodeSystemPromptEnabled(),
                    saycodePromptBlocks: opts.getSaycodePromptBlocks(),
                });
                switch (result.type ) {
                    case 'switch':
                        mode = 'remote';
                        session.onModeChange(mode);
                        break;
                    case 'exit':
                        return result.code;
                    default:
                        const _: never = result satisfies never;
                }
                break;
            }

            case 'remote': {
                const reason = await claudeRemoteLauncher(session);
                switch (reason) {
                    case 'exit':
                        return 0;
                    case 'switch':
                        mode = 'local';
                        session.onModeChange(mode);
                        break;
                    default:
                        const _: never = reason satisfies never;
                }
                break;
            }

            default: {
                const _: never = mode satisfies never;
            }
        }
    }
}

/**
 * Type definitions for Claude Code SDK integration
 * Re-exports from official @anthropic-ai/claude-agent-sdk with adapter types
 */

// Re-export message types from official SDK
export type {
    SDKMessage,
    SDKUserMessage,
    SDKAssistantMessage,
    SDKSystemMessage,
    SDKResultMessage,
    PermissionResult,
    CanUseTool,
    AgentDefinition,
    SettingSource,
} from '@anthropic-ai/claude-agent-sdk'

import type { AgentDefinition, Options, SandboxSettings, SettingSource } from '@anthropic-ai/claude-agent-sdk'

// Re-export AbortError class
export { AbortError } from '@anthropic-ai/claude-agent-sdk'

// Alias for backward compatibility
import type { CanUseTool } from '@anthropic-ai/claude-agent-sdk'
import type { ClaudeOutputFormat } from '@/claude/structuredOutput'
export type CanCallToolCallback = CanUseTool

/**
 * Adapter type for query options.
 * Maps to official SDK's Options type but preserves existing field names
 * used throughout the codebase. The query() wrapper handles the translation.
 */
export interface QueryOptions {
    /** Internal run policy, derived from the authenticated Happy execution identity. */
    isolatedAutomationContext?: boolean
    /** Process-local selected personal credential, delivered only over SDK stdin control. */
    personalClaudeAuth?: { oauthToken: string }
    abort?: AbortSignal
    allowedTools?: string[]
    appendSystemPrompt?: string
    /**
     * A line to add next to a tool result (an in-process PostToolUse hook), or undefined for none. Never a
     * decision: whatever it returns or throws, the tool result itself reaches Claude unchanged.
     */
    postToolUseContext?: (toolResponse: unknown) => string | undefined
    customSystemPrompt?: string
    cwd?: string
    additionalDirectories?: string[]
    disallowedTools?: string[]
    maxTurns?: number
    /** Emit Claude's predicted next user prompt after completed turns. */
    promptSuggestions?: boolean
    /**
     * 내장 도구 허용 목록. 빈 배열은 **전부 끈다**(`sdk.d.ts`: "Disable all
     * built-in tools"). 이 자리가 없으면 관리 실행의 도구 경계가 SDK 까지
     * 도달하지 못한다.
     */
    tools?: string[]
    mcpServers?: Record<string, unknown>
    /** Local plugin directories to load, e.g. the session's `--plugin-dir` arguments (claude/utils/pluginsFromArgs.ts). */
    plugins?: Options['plugins']
    /** Plugin ids (`plugin@marketplace`) turned off for this query through the inline settings (`enabledPlugins: false`). */
    disabledPlugins?: string[]
    /** User-configured MCP server names turned off for this query through the inline settings (`deniedMcpServers`). */
    deniedMcpServers?: string[]
    permissionMode?: 'default' | 'acceptEdits' | 'bypassPermissions' | 'plan'
    /** Added to the Claude Code child's environment only, e.g. the root sandbox switch (claude/utils/rootClaudeMode.ts). */
    claudeCodeEnv?: Record<string, string>
    continue?: boolean
    resume?: string
    model?: string
    fallbackModel?: string
    /**
     * Session-scoped structured output (Saycode specs/claude-cli-benchmark-followups R2). Applies
     * to every turn of the query; see `src/claude/structuredOutput.ts`.
     */
    outputFormat?: ClaudeOutputFormat
    strictMcpConfig?: boolean
    canCallTool?: CanCallToolCallback
    /** Path to a settings JSON file to pass to Claude via --settings */
    settingsPath?: string
    /**
     * Effort level passed straight through to the Claude Agent SDK option
     * of the same name — controls how much thinking/reasoning Claude
     * applies on each turn ('low' | 'medium' | 'high' | 'xhigh' | 'max').
     * 'xhigh' is supported on the newest Opus generation (e.g. Opus 4.8);
     * the SDK silently downgrades it to 'high' on models without it.
     */
    effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max'
    /**
     * Programmatically-defined custom subagents, keyed by name, forwarded to the
     * SDK's `agents` option. Used for per-session orchestrator/worker delegation:
     * a cheaper `worker` agent the (expensive) main model delegates mechanical
     * work to. See orchestrator/workerAgents.ts.
     */
    agents?: Record<string, AgentDefinition>
    /**
     * Which filesystem settings sources to load ('user' | 'project' | 'local').
     * Omit to keep the SDK default (all sources). See orchestrator/skillGovernance.ts
     * for the env-driven per-session/machine control that populates this.
     */
    settingSources?: SettingSource[]
    /**
     * Explicit skill allowlist for the main session ('all' or a name list).
     * Omit to keep the SDK default (CLI's own defaults, i.e. not restricted).
     * See orchestrator/skillGovernance.ts.
     */
    skills?: string[] | 'all'
    sandbox?: SandboxSettings
    /**
     * CLI 권한 규칙의 deny 목록. sandbox 가 Bash 실행 경계를 담당하는 동안
     * Read/Edit 같은 도구 경로를 막는 층이다 (sandbox/claudeSdkSandbox.ts).
     */
    permissionsDeny?: string[]
    spawnClaudeCodeProcess?: Options['spawnClaudeCodeProcess']
    /** False keeps a side query (e.g. off-turn titling) out of the session files and `--resume` list. */
    persistSession?: boolean
    /**
     * Have the CLI report `session_state_changed`, whose `idle` is its own
     * signal that no turn is running or owed to queued background reports.
     */
    emitSessionStateEvents?: boolean
}

/**
 * Query prompt types
 */
import type { SDKMessage as _SDKMessage } from '@anthropic-ai/claude-agent-sdk'
export type QueryPrompt = string | AsyncIterable<_SDKMessage>

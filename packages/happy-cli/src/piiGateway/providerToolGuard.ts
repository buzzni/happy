import type { HookCallback } from '@anthropic-ai/claude-agent-sdk';
import type { PiiToolAuthorize } from './toolBroker';

/** SDK hook applies to parent and child tool calls. All side-effecting tools use
 * the broker; native orchestration alone may use the host's ordinary authorizer. */
export function createProviderToolGuard(input: { brokerNames: readonly string[]; nativeNames: readonly string[]; authorize: PiiToolAuthorize; isClosed(): boolean }): HookCallback {
    const broker = new Set(input.brokerNames), native = new Set(input.nativeNames);
    const deny = () => ({ hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: 'deny' as const, permissionDecisionReason: 'pii-tool-not-authorized' } });
    return async (event, toolUseId, { signal }) => {
        if (event.hook_event_name !== 'PreToolUse' || input.isClosed() || signal.aborted) return deny();
        if (broker.has(event.tool_name)) return {}; // Broker performs the actual policy/approval decision.
        if (!native.has(event.tool_name) || !toolUseId || !/^[A-Za-z0-9_-]{1,256}$/.test(toolUseId)
            || !event.tool_input || typeof event.tool_input !== 'object' || Array.isArray(event.tool_input)) return deny();
        try {
            const args = structuredClone(event.tool_input as Record<string, unknown>);
            const decision = await input.authorize({ id: toolUseId, name: event.tool_name, arguments: args }, signal);
            if (input.isClosed() || signal.aborted || !decision || (typeof decision !== 'boolean' && (!decision.allowed || !decision.recheck()))) return deny();
            return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: typeof decision === 'boolean' ? args : structuredClone(decision.arguments) } };
        } catch { return deny(); }
    };
}

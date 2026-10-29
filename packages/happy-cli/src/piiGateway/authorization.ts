import type { ToolPolicyGate } from '../toolPolicy/policyGate';
import type { PermissionHandler } from '../claude/utils/permissionHandler';
import type { EnhancedMode } from '../claude/loop';
import type { PiiToolAuthorize } from './toolBroker';

/** Uses the existing permission cards; no new approval UI or implicit fallback. */
export function createPiiToolAuthorizer(options: {
    policy: Pick<ToolPolicyGate, 'decide'>;
    permissions: Pick<PermissionHandler, 'handleToolCall'>;
    mode(): EnhancedMode;
    /** Immutable generation changes whenever session authority or machine policy changes. */
    generation(): unknown;
}): PiiToolAuthorize {
    return async (call, signal) => {
        const generation = options.generation(), mode = options.mode();
        const permissionMode = mode.permissionMode;
        const current = () => !signal.aborted && options.generation() === generation && options.mode().permissionMode === permissionMode;
        if (!current()) return false;
        const decide = (args: Record<string, unknown>) => options.policy.decide({
            toolName: call.name, toolInput: structuredClone(args), toolUseId: call.id,
            origin: 'bridge', annotations: call.annotations, permissionMode,
        }, signal);
        try {
            const input = structuredClone(call.arguments);
            const policy = await decide(input);
            if (!current() || (policy.kind !== 'allow' && policy.kind !== 'pass')) return false;
            if (policy.kind === 'allow') return { allowed: true, arguments: input, recheck: current };
            const answer = await options.permissions.handleToolCall(call.name, structuredClone(input), mode, { signal, toolUseID: call.id });
            if (!current() || answer.behavior !== 'allow') return false;
            const updated = structuredClone(answer.updatedInput ?? input);
            if (JSON.stringify(input) !== JSON.stringify(updated)) {
                // An edited target must not retain approval for a different machine-policy target.
                const changed = await decide(updated);
                if (!current() || (changed.kind !== 'allow' && changed.kind !== 'pass')) return false;
            }
            return { allowed: true, arguments: updated, recheck: current };
        } catch { return false; }
    };
}

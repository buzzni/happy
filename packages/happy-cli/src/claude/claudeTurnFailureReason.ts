/**
 * Why a failed Claude turn failed, as the session protocol's closed code (Saycode
 * specs/channel-turn-failure-reasons — R2·R8).
 *
 * Read only from structured signals the SDK already hands the launcher: the assistant message's
 * `error` class, a rejected `rate_limit_event` (with its reset time), and the API status on the
 * result. Provider text is never classified beyond the existing sign-in check, so a failure with no
 * such signal carries no reason and a messenger falls back to its plain "that run failed".
 */
import type { SDKMessage } from '@/claude/sdk';
import type { SessionTurnFailure, SessionTurnFailureReason } from '@slopus/happy-wire';
import { classifyClaudeTurnFailure } from '@/claude/claudeTransientRetry';
import { isClaudeAuthenticationFailure } from '@/claude/utils/launchFailureMessage';

/** Assistant error classes that name a cause outright. */
const ASSISTANT_ERROR_REASONS = new Map<unknown, SessionTurnFailureReason>([
    ['authentication_failed', 'auth_required'],
    ['oauth_org_not_allowed', 'auth_required'],
    ['verification_required', 'auth_required'],
    ['cloud_credential_error', 'auth_required'],
    ['billing_error', 'billing'],
    ['rate_limit', 'usage_limit'],
    ['model_not_found', 'model_unavailable'],
    ['overloaded', 'provider_unavailable'],
    ['server_error', 'provider_unavailable'],
]);
/** A sign-in failure outranks the rest: an expired account's refusal can also read as a limit or a bill. */
const PRIORITY: readonly SessionTurnFailureReason[] = ['auth_required', 'billing', 'usage_limit', 'model_unavailable', 'provider_unavailable'];

/**
 * One session's signals for the turn in flight. `settle` reads them at the turn's result; `turnStarted` drops what a
 * turn that ended without one (a crash, a stop) left behind, so it cannot name the next turn's failure.
 */
export function createClaudeTurnFailureReasons() {
    const seen = new Set<SessionTurnFailureReason>();
    let resetsAt: number | undefined;
    const forget = () => { seen.clear(); resetsAt = undefined; };
    return {
        turnStarted: forget,
        observe(message: SDKMessage): void {
            const m = message as { type?: unknown; error?: unknown; parent_tool_use_id?: unknown; rate_limit_info?: { status?: unknown; resetsAt?: unknown } | null };
            // A subagent's own error is its business; the main turn may still go on, or fail for another reason.
            const main = m.parent_tool_use_id === undefined || m.parent_tool_use_id === null;
            const reason = m.type === 'assistant' && main ? ASSISTANT_ERROR_REASONS.get(m.error) : undefined;
            if (reason) seen.add(reason);
            if (m.type === 'rate_limit_event' && m.rate_limit_info?.status === 'rejected') {
                seen.add('usage_limit');
                const reset = m.rate_limit_info.resetsAt;
                if (typeof reset === 'number' && Number.isSafeInteger(reset) && reset > 0) resetsAt = reset;
            }
        },
        /** The reason for the turn this result ends, or undefined when it succeeded or nothing structured said why. */
        settle(result: SDKMessage): SessionTurnFailure | undefined {
            const r = result as { subtype?: unknown; is_error?: unknown };
            const failed = !(r.subtype === 'success' && r.is_error !== true);
            if (failed && isClaudeAuthenticationFailure(result as Parameters<typeof isClaudeAuthenticationFailure>[0])) seen.add('auth_required');
            if (failed && classifyClaudeTurnFailure(result)) seen.add('provider_unavailable');
            const failureReason = failed ? PRIORITY.find(reason => seen.has(reason)) : undefined;
            const reset = resetsAt;
            forget();
            if (!failureReason) return undefined;
            return failureReason === 'usage_limit' && reset !== undefined ? { failureReason, resetsAt: reset } : { failureReason };
        },
    };
}

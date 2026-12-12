import { describe, expect, it } from 'vitest';
import type { SDKMessage } from '@/claude/sdk';
import { createClaudeTurnFailureReasons } from './claudeTurnFailureReason';

const message = (value: Record<string, unknown>) => value as unknown as SDKMessage;
const failedResult = (fields: Record<string, unknown> = {}) => message({ type: 'result', subtype: 'success', is_error: true, ...fields });
const assistantError = (error: string) => message({ type: 'assistant', error, message: { role: 'assistant', content: [{ type: 'text', text: 'private provider text' }] } });

describe('createClaudeTurnFailureReasons', () => {
    // Saycode specs/channel-turn-failure-reasons — R2·R8: only structured signals name a cause.
    it('names a usage limit from a rejected rate-limit event, with its reset time', () => {
        const reasons = createClaudeTurnFailureReasons();
        reasons.observe(message({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: 1765000000 } }));
        reasons.observe(assistantError('rate_limit'));
        expect(reasons.settle(failedResult())).toEqual({ failureReason: 'usage_limit', resetsAt: 1765000000 });
    });

    it('names a usage limit without a reset time when only the assistant error says so', () => {
        const reasons = createClaudeTurnFailureReasons();
        reasons.observe(assistantError('rate_limit'));
        expect(reasons.settle(failedResult())).toEqual({ failureReason: 'usage_limit' });
    });

    it('names sign-in, billing and an unavailable model from the assistant error class', () => {
        for (const [error, failureReason] of [
            ['authentication_failed', 'auth_required'],
            ['billing_error', 'billing'],
            ['model_not_found', 'model_unavailable'],
        ] as const) {
            const reasons = createClaudeTurnFailureReasons();
            reasons.observe(assistantError(error));
            expect(reasons.settle(failedResult())).toEqual({ failureReason });
        }
    });

    it('lets a sign-in failure outrank a usage limit, since an expired account also reads as refused', () => {
        const reasons = createClaudeTurnFailureReasons();
        reasons.observe(message({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1765000000 } }));
        reasons.observe(assistantError('authentication_failed'));
        expect(reasons.settle(failedResult())).toEqual({ failureReason: 'auth_required' });
    });

    it('names sign-in from the result Claude Code ends a not-logged-in turn with', () => {
        const reasons = createClaudeTurnFailureReasons();
        expect(reasons.settle(failedResult({ result: 'Not logged in · Please run /login' }))).toEqual({ failureReason: 'auth_required' });
    });

    it('names a provider outage from the API status on the result', () => {
        for (const status of [500, 529, 408]) {
            const reasons = createClaudeTurnFailureReasons();
            expect(reasons.settle(failedResult({ terminal_reason: 'api_error', api_error_status: status }))).toEqual({ failureReason: 'provider_unavailable' });
        }
    });

    it('names nothing for a failure without a structured signal, or for a turn that succeeded', () => {
        const reasons = createClaudeTurnFailureReasons();
        expect(reasons.settle(failedResult({ result: 'something went wrong' }))).toBeUndefined();
        reasons.observe(assistantError('rate_limit'));
        expect(reasons.settle(message({ type: 'result', subtype: 'success', is_error: false, result: 'done' }))).toBeUndefined();
    });

    it('forgets a turn’s signals once it settles, so the next turn starts clean', () => {
        const reasons = createClaudeTurnFailureReasons();
        reasons.observe(message({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1765000000 } }));
        reasons.settle(failedResult());
        expect(reasons.settle(failedResult())).toBeUndefined();
    });

    it('starts each turn clean, so a turn that ended without a result leaves nothing for the next', () => {
        const reasons = createClaudeTurnFailureReasons();
        reasons.observe(message({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1765000000 } }));
        reasons.turnStarted();
        expect(reasons.settle(failedResult())).toBeUndefined();
    });

    it('does not let a subagent’s own error name the main turn’s failure', () => {
        const reasons = createClaudeTurnFailureReasons();
        reasons.observe(message({ type: 'assistant', error: 'model_not_found', parent_tool_use_id: 'toolu_1', message: { role: 'assistant', content: [] } }));
        expect(reasons.settle(failedResult({ terminal_reason: 'api_error', api_error_status: 503 }))).toEqual({ failureReason: 'provider_unavailable' });
    });

    it('reads the other error classes that name a cause', () => {
        for (const [error, failureReason] of [
            ['overloaded', 'provider_unavailable'],
            ['server_error', 'provider_unavailable'],
            ['oauth_org_not_allowed', 'auth_required'],
            ['verification_required', 'auth_required'],
            ['cloud_credential_error', 'auth_required'],
        ] as const) {
            const reasons = createClaudeTurnFailureReasons();
            reasons.observe(assistantError(error));
            expect(reasons.settle(failedResult({ api_error: { type: 'overloaded_error' } })), error).toEqual({ failureReason });
        }
    });

    it('ignores a rate-limit event that only reports usage, and a reset time that is not a whole second', () => {
        const reasons = createClaudeTurnFailureReasons();
        reasons.observe(message({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning', resetsAt: 1765000000 } }));
        expect(reasons.settle(failedResult())).toBeUndefined();
        reasons.observe(message({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1.5 } }));
        expect(reasons.settle(failedResult())).toEqual({ failureReason: 'usage_limit' });
    });
});

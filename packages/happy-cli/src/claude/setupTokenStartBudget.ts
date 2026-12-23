import { timeAdmission, timeAdmissionPause } from './setupTokenAdmissionTiming'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
export type StartDecision = { state: 'allowed'; validForMs: number } | { state: 'wait'; retryAfterMs: number; preferredAccountIds: string[] }
/** No answer reached this turn: Studio replays a permit it already issued for the same request, so asking again spends no second start. */
const UNANSWERED_START = new Set(['SETUP_TOKEN_START_DAEMON_UNREACHABLE', 'SETUP_TOKEN_START_STUDIO_TIMEOUT', 'SETUP_TOKEN_START_STUDIO_UNREACHABLE', 'SETUP_TOKEN_START_STUDIO_FAILED', 'SETUP_TOKEN_START_EXPIRED'])
/** Studio replays an issued permit for only 15 s: a later ask answers REPLAY_EXPIRED, which ends the asks with the unanswered error. */
const UNANSWERED_START_ATTEMPTS = 3
const UNANSWERED_START_PAUSE_MS = 500
/** A turn retains its request identity through polling/response loss. Cancellation never authorizes execution. */
export async function waitForSetupTokenStart(deps: {
    requestId?: string;
    request(requestId: string, signal: AbortSignal): Promise<StartDecision>;
    notify(reason: 'start-budget' | 'account'): void;
    /** Another account has start budget left: true when the session moved there, so this account's wait ends unadmitted. */
    moveToPreferred?(): Promise<boolean>;
    moveFromExhausted?(): Promise<boolean>;
    /** No other account can take this start: true when none is assigned any more and the session moved off the organization (Saycode specs/org-revoked-personal-continuation). */
    moveFromRevoked?(): Promise<boolean>;
    signal: AbortSignal;
}): Promise<boolean> {
    const requestId = deps.requestId ?? randomUUID();
    let notified: 'start-budget' | 'account' | undefined;
    let waits = 0;
    let unanswered = 0;
    let lastUnanswered: Error | undefined;
    try {
        while (!deps.signal.aborted) {
            const sentAt = performance.now();
            let decision: StartDecision;
            try {
                decision = await timeAdmission('start', () => deps.request(requestId, deps.signal));
                if (decision.state === 'allowed' && (!Number.isFinite(decision.validForMs) || decision.validForMs <= performance.now() - sentAt)) throw new Error('SETUP_TOKEN_START_EXPIRED');
            }
            catch (error) {
                if (deps.signal.aborted) return false;
                if (error instanceof Error && error.message === 'SETUP_TOKEN_START_ACCOUNT_EXHAUSTED'
                    && deps.moveFromExhausted && await deps.moveFromExhausted()) return false;
                // Asking again cannot bring the permit back; what failed this turn is the earlier unanswered ask.
                if (error instanceof Error && error.message === 'SETUP_TOKEN_START_REPLAY_EXPIRED') throw lastUnanswered ?? new Error('SETUP_TOKEN_START_EXPIRED');
                if (error instanceof Error && UNANSWERED_START.has(error.message)) {
                    lastUnanswered = error;
                    if (++unanswered < UNANSWERED_START_ATTEMPTS) {
                        await timeAdmissionPause('start-retry', UNANSWERED_START_PAUSE_MS, () => delay(UNANSWERED_START_PAUSE_MS, undefined, { signal: deps.signal }));
                        continue;
                    }
                }
                throw error;
            }
            if (deps.signal.aborted) return false;
            if (decision.state === 'allowed') return true;
            if (await (decision.preferredAccountIds.length ? deps.moveToPreferred : deps.moveFromRevoked)?.()) return false;
            if (deps.signal.aborted) return false;
            if (!Number.isFinite(decision.retryAfterMs) || decision.retryAfterMs <= 0) throw new Error('SETUP_TOKEN_START_INVALID_WAIT');
            // An unavailable account can also produce a fixed 30s wait. Only the
            // rolling start window produces a non-default delay without alternatives.
            const reason = decision.retryAfterMs === 30_000 || decision.preferredAccountIds.length ? 'account' : 'start-budget';
            if (notified !== reason) { notified = reason; deps.notify(reason); }
            if (deps.signal.aborted) return false;
            // Bound unattended recovery to 60 polls (normally 30 minutes); never dispatch without a permit.
            if (++waits >= 60) throw new Error('SETUP_TOKEN_START_WAIT_EXHAUSTED');
            // Recheck eligibility/capacity at most once per 30 seconds while waiting.
            const ms = Math.min(30_000, decision.retryAfterMs);
            await timeAdmissionPause(reason, ms, () => delay(ms, undefined, { signal: deps.signal }));
        }
        return false;
    } catch (error) {
        if (deps.signal.aborted) return false;
        throw error;
    }
}
/** A missing decision cannot prove the four-person policy is off, including on legacy shared PCs. */
export async function waitForSharedSetupTokenStart(deps: Parameters<typeof waitForSetupTokenStart>[0]): Promise<boolean> {
    return waitForSetupTokenStart(deps);
}

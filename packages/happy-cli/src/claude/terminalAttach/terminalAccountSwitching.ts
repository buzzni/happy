/**
 * Account changes for a native Claude Code screen lent to `scode` (Saycode Desktop specs/terminal-native-agent R16,
 * invariant S5).
 *
 * The app conversation (remote mode) moves off a spent or failing organization account at a turn boundary, and the
 * member can pick another account for it. The native screen holds its token for as long as it runs, so here a change
 * restarts it on the same conversation (`--resume`) under the account now bound. The switcher is the app
 * conversation's own (`createSetupTokenAccountSwitching`): the same daemon checks, usage reports and notices in the app.
 *
 * What differs is the evidence. The native screen sends no `rate_limit_event`; the refused request it leaves in the
 * transcript is read instead, so the move comes one refused request later than remote mode's early switch. Personal
 * accounts stay with the app conversation: their per-turn checks cannot hold a screen the member types into directly.
 */
import { createSetupTokenAccountSwitching } from '../setupTokenAccountSwitching'
import { isSetupTokenAccountRefusal } from '../setupTokenUsageTracker'
import { isClaudeAuthenticationFailure, isClaudeRevokedTokenFailure } from '../utils/launchFailureMessage'
import type { Session } from '../session'
import { isMachineSetupTokenBinding, readSetupTokenResumeSelection, SETUP_TOKEN_BINDING_ENV, sharedMachineSetupTokenAuthority } from '@/daemon/sessionEnv'
import { reportSetupTokenUsage, requestSetupTokenRebind } from '@/daemon/controlClient'
import { logger } from '@/ui/logger'

export type TerminalAccountRefusal = { kind: 'rate-limit'; info: unknown } | { kind: 'authentication-failed'; revoked: boolean }

/**
 * A request the native screen recorded as refused for its account: the synthetic assistant entry Claude Code writes,
 * `isApiErrorMessage` with a structured `error` and, from 2.1.308, the provider's `rate_limit_info`.
 */
export function accountRefusalOf(entry: unknown): TerminalAccountRefusal | null {
    if (!entry || typeof entry !== 'object') return null
    const record = entry as { type?: unknown; isApiErrorMessage?: unknown; error?: unknown; apiErrorParams?: { rate_limit_info?: unknown } }
    if (record.type !== 'assistant' || record.isApiErrorMessage !== true) return null
    if (isClaudeAuthenticationFailure(record)) return { kind: 'authentication-failed', revoked: isClaudeRevokedTokenFailure(record) }
    if (record.error !== 'rate_limit') return null
    const info = record.apiErrorParams?.rate_limit_info ?? { status: 'rejected' }
    // A limit of one model (seven_day_opus, …) leaves the account usable: remote mode does not move for it either.
    return isSetupTokenAccountRefusal(info as Parameters<typeof isSetupTokenAccountRefusal>[0]) ? { kind: 'rate-limit', info } : null
}

export type TerminalAccountSwitcher = Pick<ReturnType<typeof createSetupTokenAccountSwitching>,
    'onRateLimitEvent' | 'onAuthenticationFailure' | 'switchIfWanted' | 'backgroundSignal' | 'switchNow' | 'switchTo' | 'canSwitch' | 'lastFailureMayPass' | 'dispose'>

/** Said in the lent terminal, one line in both languages (the runner has no locale of its own). */
export const TERMINAL_ACCOUNT_SWITCHED_NOTICE = '[Saycode] 다른 조직 Claude 계정으로 바꿔 같은 대화를 다시 열었어요. 이어서 입력하세요. · Moved to another organization Claude account and reopened this conversation.'
export const TERMINAL_ACCOUNT_CHOSEN_NOTICE = '[Saycode] 앱에서 고른 조직 Claude 계정으로 같은 대화를 다시 열었어요. · Reopened this conversation on the organization Claude account chosen in the app.'

const POLL_MS = 5_000
const ACCOUNT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const PERSONAL_ACTIONS = new Set(['prepare-manual', 'accept', 'restore-organization', 'retry'])

export function createTerminalAccountSwitching(deps: {
    switching: TerminalAccountSwitcher
    /** The member's app may pick an account: what the app conversation requires (the member's own organization binding). */
    selectable: boolean
    /** Restarts the native screen on the account now bound, the same conversation; `notice` is said in the terminal. */
    relaunch(notice: string): void
    pollMs?: number
}) {
    const seen = new Set<string>()
    const closed = new AbortController()
    let authenticationFailed = false
    let following: Promise<void> | null = null
    const moved = (notice: string) => {
        authenticationFailed = false
        if (!closed.signal.aborted) deps.relaunch(notice)
    }
    const settled = (signal: AbortSignal) => new Promise<void>((resolve) => {
        const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); closed.signal.removeEventListener('abort', done); resolve() }
        const timer = setTimeout(done, deps.pollMs ?? POLL_MS)
        signal.addEventListener('abort', done, { once: true })
        closed.signal.addEventListener('abort', done, { once: true })
    })

    async function follow(): Promise<void> {
        if ((await deps.switching.switchIfWanted()).switched) return moved(TERMINAL_ACCOUNT_SWITCHED_NOTICE)
        // No account yet (one being applied to this PC, the service busy): the switcher keeps asking in the background.
        // Its wake fires once it has bound one; an expired window just ends the wait, so the wait is polled too.
        for (let wake = deps.switching.backgroundSignal(); wake && !closed.signal.aborted; wake = deps.switching.backgroundSignal()) {
            await settled(wake)
            if (wake.aborted && !closed.signal.aborted) {
                if ((await deps.switching.switchIfWanted()).switched) return moved(TERMINAL_ACCOUNT_SWITCHED_NOTICE)
            }
        }
    }

    return {
        /** A transcript entry of the native screen. */
        observe(entry: unknown): void {
            const refusal = accountRefusalOf(entry)
            if (!refusal || closed.signal.aborted) return
            const uuid = (entry as { uuid?: unknown }).uuid
            if (typeof uuid !== 'string' || seen.has(uuid)) return
            seen.add(uuid)
            if (refusal.kind === 'rate-limit') deps.switching.onRateLimitEvent(refusal.info)
            else { authenticationFailed = true; deps.switching.onAuthenticationFailure(refusal.revoked) }
            following ??= follow()
                .catch((error) => logger.debug('[terminal-account] switch failed', error))
                .finally(() => { following = null })
        },
        /** `personal-claude-fallback` while the native screen has the conversation: the organization half of the app's. */
        async rpc(params: { action?: unknown; managedAccountId?: unknown; excludeManagedAccountIds?: unknown }): Promise<Record<string, unknown>> {
            if (!deps.selectable || (typeof params.action === 'string' && PERSONAL_ACTIONS.has(params.action))) return { version: 1, supported: false }
            const offered = () => authenticationFailed && deps.switching.canSwitch() && deps.switching.lastFailureMayPass()
            if (params.action === 'status') return { version: 1, supported: true, offer: offered() ? { state: 'organization-offer' } : null }
            if (params.action === 'switch-organization') {
                if (!offered()) return { version: 1, supported: true, switched: false, reason: 'UNAVAILABLE' }
                const result = await deps.switching.switchNow()
                if (!result.switched) return { version: 1, supported: true, switched: false, reason: result.reason }
                moved(TERMINAL_ACCOUNT_SWITCHED_NOTICE)
                return { version: 1, supported: true, switched: true }
            }
            if (params.action === 'select-organization') {
                const exclude = params.excludeManagedAccountIds ?? []
                const accountId = (value: unknown): value is string => typeof value === 'string' && ACCOUNT_ID.test(value)
                if (!accountId(params.managedAccountId) || !Array.isArray(exclude) || exclude.length > 50 || !exclude.every(accountId)) throw new Error('CLAUDE_ORGANIZATION_SELECTION_INVALID')
                const result = await deps.switching.switchTo(params.managedAccountId, exclude)
                if (!result.switched) return { version: 1, supported: true, switched: false, reason: result.reason }
                moved(TERMINAL_ACCOUNT_CHOSEN_NOTICE)
                return { version: 1, supported: true, switched: true }
            }
            throw new Error('CLAUDE_PERSONAL_FALLBACK_INVALID_ACTION')
        },
        dispose(): void {
            closed.abort()
            deps.switching.dispose()
        },
    }
}

export type TerminalAccountSwitching = ReturnType<typeof createTerminalAccountSwitching>

/**
 * The app conversation's switcher and checks, for a runner lending its native screen; null when no organization
 * account is bound (nothing to move between). Built per local-mode run, as remote mode builds one per run.
 */
export function terminalAccountSwitchingFor(session: Session, relaunch: (notice: string) => void): TerminalAccountSwitching | null {
    const binding = () => process.env.HAPPY_AI_AUTH_SOURCE === 'personal-subscription'
        ? undefined
        : process.env[SETUP_TOKEN_BINDING_ENV] ?? sharedMachineSetupTokenAuthority(process.env)
    if (!binding()) return null
    const personalAuthority = (() => { try { return readSetupTokenResumeSelection({ [SETUP_TOKEN_BINDING_ENV]: process.env[SETUP_TOKEN_BINDING_ENV]! })?.binding } catch { return undefined } })()
    const switching = createSetupTokenAccountSwitching({
        sessionId: () => session.client.sessionId ?? null,
        binding,
        report: reportSetupTokenUsage,
        rebind: requestSetupTokenRebind,
        applyEnvironment: (environment) => { for (const [key, value] of Object.entries(environment)) process.env[key] = value },
        notify: (message) => session.client.sendSessionEvent({ type: 'message', message }),
        notifyState: (message, state) => session.client.sendSessionEvent({ type: 'message', message, setupTokenRotation: { version: 1, state } }),
    })
    return createTerminalAccountSwitching({
        switching,
        selectable: !!personalAuthority && !isMachineSetupTokenBinding(personalAuthority) && !session.managedRun && !session.exitAfterFirstTurn,
        relaunch,
    })
}

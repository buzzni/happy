import { describe, expect, it, vi } from 'vitest'
import { accountRefusalOf, createTerminalAccountSwitching, terminalAccountLineFor, TERMINAL_ACCOUNT_CHOSEN_NOTICE, TERMINAL_ACCOUNT_SWITCHED_IDLE_NOTICE, TERMINAL_ACCOUNT_SWITCHED_NOTICE, type TerminalAccountSwitcher } from './terminalAccountSwitching'

// Entries Claude Code writes to its transcript for a refused request (2.1.221–2.1.319 on a Saycode PC; text abbreviated).
const weeklyLimit = {
    type: 'assistant', uuid: 'u1', isApiErrorMessage: true, error: 'rate_limit', apiError: 'usage_limit_reached', apiErrorStatus: 429,
    apiErrorParams: { rate_limit_info: { status: 'rejected', resetsAt: 1795885200, rateLimitType: 'seven_day', overageStatus: 'rejected', isUsingOverage: false } },
    message: { content: [{ type: 'text', text: "You've hit your weekly limit · resets Nov 29 at 2am (Asia/Seoul)" }] },
}
const olderSessionLimit = { type: 'assistant', uuid: 'u2', isApiErrorMessage: true, error: 'rate_limit', apiErrorStatus: 429, message: { content: [{ type: 'text', text: "You've hit your session limit · resets 5pm (Asia/Seoul)" }] } }
const opusOnlyLimit = { ...weeklyLimit, uuid: 'u3', apiErrorParams: { rate_limit_info: { status: 'rejected', resetsAt: 1795885200, rateLimitType: 'seven_day_opus' } } }
const revoked = { type: 'assistant', uuid: 'u4', isApiErrorMessage: true, error: 'authentication_failed', message: { content: [{ type: 'text', text: 'Failed to authenticate: OAuth token has been revoked.' }] } }
const expired = { type: 'assistant', uuid: 'u5', isApiErrorMessage: true, error: 'authentication_failed', message: { content: [{ type: 'text', text: 'Failed to authenticate: OAuth session expired and could not be refreshed' }] } }
const overloaded = { type: 'assistant', uuid: 'u6', isApiErrorMessage: true, error: 'server_error', message: { content: [{ type: 'text', text: 'API Error: Connection refused' }] } }

const ACCOUNT = '0f6b3a52-6f0c-4d2b-9a43-0d6c1f5b8e21'
const OTHER = '6a1c9a0e-3b8f-4c55-8f8e-2c9e1d7b4a10'

function fakeSwitching(overrides: Partial<TerminalAccountSwitcher> = {}) {
    const switching: TerminalAccountSwitcher = {
        onRateLimitEvent: vi.fn(),
        onAuthenticationFailure: vi.fn(),
        switchIfWanted: vi.fn(async () => ({ switched: true, continueAfter: true })),
        backgroundSignal: vi.fn(() => null),
        switchNow: vi.fn(async () => ({ switched: true })),
        switchTo: vi.fn(async () => ({ switched: true })),
        canSwitch: vi.fn(() => true),
        lastFailureMayPass: vi.fn(() => false),
        dispose: vi.fn(),
        ...overrides,
    }
    return switching
}

function terminal(switching: TerminalAccountSwitcher, selectable = true) {
    const relaunch = vi.fn()
    return { relaunch, accounts: createTerminalAccountSwitching({ switching, selectable, relaunch, pollMs: 5 }) }
}

describe('accountRefusalOf (specs/terminal-native-agent R16)', () => {
    it('readsTheLimitTheProviderReportedWithTheRefusal', () => {
        expect(accountRefusalOf(weeklyLimit)).toEqual({ kind: 'rate-limit', info: weeklyLimit.apiErrorParams.rate_limit_info })
        // Older Claude Code leaves no details: a refusal of the account until it says otherwise.
        expect(accountRefusalOf(olderSessionLimit)).toEqual({ kind: 'rate-limit', info: { status: 'rejected' } })
    })

    it('readsAnAuthenticationFailureAndWhetherTheTokenWasRevoked', () => {
        expect(accountRefusalOf(revoked)).toEqual({ kind: 'authentication-failed', revoked: true })
        expect(accountRefusalOf(expired)).toEqual({ kind: 'authentication-failed', revoked: false })
    })

    it('leavesALimitOfOneModelAndOtherErrorsAlone', () => {
        expect(accountRefusalOf(opusOnlyLimit)).toBeNull()
        expect(accountRefusalOf(overloaded)).toBeNull()
        expect(accountRefusalOf({ type: 'assistant', uuid: 'u7', message: { content: [{ type: 'text', text: 'rate_limit' }] } })).toBeNull()
        expect(accountRefusalOf({ type: 'user', uuid: 'u8', isApiErrorMessage: true, error: 'rate_limit' })).toBeNull()
        expect(accountRefusalOf(null)).toBeNull()
    })
})

describe('createTerminalAccountSwitching (specs/terminal-native-agent R16)', () => {
    it('movesOffASpentAccountAndReopensTheSameConversationOnTheNewOne', async () => {
        const switching = fakeSwitching()
        const { relaunch, accounts } = terminal(switching)
        accounts.observe(weeklyLimit)
        // The refused request goes on by itself, as the app conversation's does.
        await vi.waitFor(() => expect(relaunch).toHaveBeenCalledWith({ notice: TERMINAL_ACCOUNT_SWITCHED_NOTICE, continueRefused: true }))
        expect(switching.onRateLimitEvent).toHaveBeenCalledWith(weeklyLimit.apiErrorParams.rate_limit_info)
        // The scanner can hand the same entry over again (a resumed transcript): one refusal, one move.
        accounts.observe(weeklyLimit)
        await new Promise((resolve) => setTimeout(resolve, 20))
        expect(switching.switchIfWanted).toHaveBeenCalledTimes(1)
        expect(relaunch).toHaveBeenCalledTimes(1)
    })

    it('movesAfterAnAuthenticationFailureLikeTheAppConversation', async () => {
        const switching = fakeSwitching()
        const { relaunch, accounts } = terminal(switching)
        accounts.observe(revoked)
        await vi.waitFor(() => expect(relaunch).toHaveBeenCalledTimes(1))
        expect(switching.onAuthenticationFailure).toHaveBeenCalledWith(true)
    })

    it('keepsTheScreenWhenNoAccountCanTakeOver', async () => {
        const switching = fakeSwitching({ switchIfWanted: vi.fn(async () => ({ switched: false, continueAfter: false })) })
        const { relaunch, accounts } = terminal(switching)
        accounts.observe(weeklyLimit)
        await vi.waitFor(() => expect(switching.switchIfWanted).toHaveBeenCalledTimes(1))
        await new Promise((resolve) => setTimeout(resolve, 20))
        expect(relaunch).not.toHaveBeenCalled()
    })

    it('reopensOnceTheAccountBeingAppliedToThisPcIsReady', async () => {
        const wake = new AbortController()
        let waiting = true
        const switchIfWanted = vi.fn()
            .mockResolvedValueOnce({ switched: false, continueAfter: false })
            .mockResolvedValueOnce({ switched: true, continueAfter: true })
        const switching = fakeSwitching({ switchIfWanted, backgroundSignal: vi.fn(() => waiting ? wake.signal : null) })
        const { relaunch, accounts } = terminal(switching)
        accounts.observe(weeklyLimit)
        await new Promise((resolve) => setTimeout(resolve, 20))
        expect(relaunch).not.toHaveBeenCalled()
        waiting = false
        wake.abort()
        await vi.waitFor(() => expect(relaunch).toHaveBeenCalledWith({ notice: TERMINAL_ACCOUNT_SWITCHED_NOTICE, continueRefused: true }))
    })

    it('stopsWaitingWhenTheBackgroundRetryRunsOutOrTheScreenCloses', async () => {
        let waiting = true
        const switching = fakeSwitching({
            switchIfWanted: vi.fn(async () => ({ switched: false, continueAfter: false })),
            backgroundSignal: vi.fn(() => waiting ? new AbortController().signal : null),
        })
        const { relaunch, accounts } = terminal(switching)
        accounts.observe(weeklyLimit)
        await new Promise((resolve) => setTimeout(resolve, 20))
        // The retry window expired without a wake: a later refusal is acted on again.
        waiting = false
        await new Promise((resolve) => setTimeout(resolve, 20))
        accounts.observe(olderSessionLimit)
        await vi.waitFor(() => expect(switching.switchIfWanted).toHaveBeenCalledTimes(2))
        accounts.dispose()
        expect(switching.dispose).toHaveBeenCalled()
        expect(relaunch).not.toHaveBeenCalled()
    })

    it('reopensOnTheAccountTheMemberPicksInTheApp', async () => {
        const switching = fakeSwitching()
        const { relaunch, accounts } = terminal(switching)
        await expect(accounts.rpc({ action: 'select-organization', managedAccountId: ACCOUNT, excludeManagedAccountIds: [OTHER] }))
            .resolves.toEqual({ version: 1, supported: true, switched: true })
        expect(switching.switchTo).toHaveBeenCalledWith(ACCOUNT, [OTHER])
        // Nothing was refused: the screen reopens on the chosen account without sending anything.
        expect(relaunch).toHaveBeenCalledWith({ notice: TERMINAL_ACCOUNT_CHOSEN_NOTICE, continueRefused: false })
    })

    it('answersAPickThatCannotBeMadeWithoutReopening', async () => {
        const switching = fakeSwitching({ switchTo: vi.fn(async () => ({ switched: false, reason: 'NO_ACCOUNT' })) })
        const { relaunch, accounts } = terminal(switching)
        await expect(accounts.rpc({ action: 'select-organization', managedAccountId: ACCOUNT }))
            .resolves.toEqual({ version: 1, supported: true, switched: false, reason: 'NO_ACCOUNT' })
        await expect(accounts.rpc({ action: 'select-organization', managedAccountId: 'not-an-id' })).rejects.toThrow('CLAUDE_ORGANIZATION_SELECTION_INVALID')
        expect(relaunch).not.toHaveBeenCalled()
    })

    it('offersAnotherOrganizationAccountAfterAFailedAuthenticationTheSwitchCouldNotFix', async () => {
        const switching = fakeSwitching({ switchIfWanted: vi.fn(async () => ({ switched: false, continueAfter: false })), lastFailureMayPass: vi.fn(() => true) })
        const { relaunch, accounts } = terminal(switching)
        await expect(accounts.rpc({ action: 'status' })).resolves.toEqual({ version: 1, supported: true, offer: null })
        accounts.observe(expired)
        await vi.waitFor(() => expect(switching.switchIfWanted).toHaveBeenCalledTimes(1))
        await expect(accounts.rpc({ action: 'status' })).resolves.toEqual({ version: 1, supported: true, offer: { state: 'organization-offer' } })
        await expect(accounts.rpc({ action: 'switch-organization' })).resolves.toEqual({ version: 1, supported: true, switched: true })
        expect(relaunch).toHaveBeenCalledWith({ notice: TERMINAL_ACCOUNT_SWITCHED_NOTICE, continueRefused: true })
        await expect(accounts.rpc({ action: 'status' })).resolves.toEqual({ version: 1, supported: true, offer: null })
    })

    it('reopensWithoutContinuingWhenTheSwitchHasNoRefusedRequestToContinue', async () => {
        const switching = fakeSwitching({ switchIfWanted: vi.fn(async () => ({ switched: true, continueAfter: false })) })
        const { relaunch, accounts } = terminal(switching)
        accounts.observe(weeklyLimit)
        await vi.waitFor(() => expect(relaunch).toHaveBeenCalledWith({ notice: TERMINAL_ACCOUNT_SWITCHED_IDLE_NOTICE, continueRefused: false }))
    })

    it('continuesARefusedRequestOnTheAccountTheMemberPicksUnlessSomethingAnsweredSince', async () => {
        const waiting = fakeSwitching({ switchIfWanted: vi.fn(async () => ({ switched: false, continueAfter: false })) })
        const first = terminal(waiting)
        first.accounts.observe(weeklyLimit)
        await vi.waitFor(() => expect(waiting.switchIfWanted).toHaveBeenCalled())
        await first.accounts.rpc({ action: 'select-organization', managedAccountId: ACCOUNT })
        expect(first.relaunch).toHaveBeenCalledWith({ notice: TERMINAL_ACCOUNT_CHOSEN_NOTICE, continueRefused: true })

        const answered = fakeSwitching({ switchIfWanted: vi.fn(async () => ({ switched: false, continueAfter: false })) })
        const second = terminal(answered)
        second.accounts.observe(weeklyLimit)
        await vi.waitFor(() => expect(answered.switchIfWanted).toHaveBeenCalled())
        second.accounts.observe({ type: 'assistant', uuid: 'later', message: { content: [{ type: 'text', text: '다른 요청은 끝났어요' }] } })
        await second.accounts.rpc({ action: 'select-organization', managedAccountId: ACCOUNT })
        expect(second.relaunch).toHaveBeenCalledWith({ notice: TERMINAL_ACCOUNT_CHOSEN_NOTICE, continueRefused: false })
    })

    it('saysInTheTerminalWhatTheSwitchIsDoing', () => {
        expect(terminalAccountLineFor('switching')).toContain('바꾸는 중')
        expect(terminalAccountLineFor('apply-required')).toContain('적용하는 중')
        expect(terminalAccountLineFor('retrying')).toContain('다시 시도')
        expect(terminalAccountLineFor('exhausted')).toContain('다른 조직 계정이 없어요')
        for (const state of ['failed', 'forbidden', 'unsupported', 'retry-expired'] as const) expect(terminalAccountLineFor(state)).toContain('바꾸지 못했어요')
        // A move reopens the screen with its own notice; a resume rebound happens before any screen.
        expect(terminalAccountLineFor('switched')).toBeNull()
        expect(terminalAccountLineFor('resume-rebound')).toBeNull()
        for (const state of ['switching', 'apply-required', 'retrying', 'exhausted', 'failed'] as const) expect(terminalAccountLineFor(state)).toMatch(/^\[Saycode\] .+ · .+$/)
    })

    it('leavesPersonalAccountsAndUnassignedSessionsToTheAppConversation', async () => {
        const { accounts } = terminal(fakeSwitching())
        for (const action of ['prepare-manual', 'accept', 'restore-organization', 'retry']) {
            await expect(accounts.rpc({ action })).resolves.toEqual({ version: 1, supported: false })
        }
        await expect(accounts.rpc({ action: 'unknown' })).rejects.toThrow('CLAUDE_PERSONAL_FALLBACK_INVALID_ACTION')
        const { accounts: unassigned } = terminal(fakeSwitching(), false)
        await expect(unassigned.rpc({ action: 'select-organization', managedAccountId: ACCOUNT })).resolves.toEqual({ version: 1, supported: false })
    })
})

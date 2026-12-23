import type { SetupTokenRotationState } from '@/api/types'
import type { SessionTurnFailureReason } from '@slopus/happy-wire'
/**
 * Moves a setup-token-bound Claude session off a used-up organization account (Saycode
 * specs/claude-setup-token-account-selection, stage 3).
 *
 * The provider's own `rate_limit_event`s say how full the bound account is. Once a window reaches its
 * used-up share (five-hour 95%, weekly 98%) or a request is refused, the next turn boundary asks the daemon for another account; Studio
 * chooses it and the daemon verifies the grant like a launch. The launcher then restarts the provider
 * on the same Claude conversation with the new token. A refused turn is continued automatically.
 *
 * When a refused turn finds no usable account yet (the newly assigned one is still being applied to this PC, or
 * none has quota), it keeps asking in the background for a while and continues once one is bound
 * (Saycode specs/claude-setup-token-managed-sync R7).
 */
import type { SetupTokenUsageObservation } from '@/daemon/setupTokenAccountSwitch'
import { createSetupTokenUsageTracker, isSetupTokenAccountRefusal } from './setupTokenUsageTracker'
import { logger } from '@/ui/logger'

type Outcome = { ok: true } | { ok: false; reason: string }
export type SetupTokenAccountSwitchingDeps = {
  sessionId(): string | null
  /** The binding record the running provider started with; the daemon books usage and switches against exactly it. */
  binding(): string | undefined
  report(sessionId: string, binding: string, observation: SetupTokenUsageObservation, signal?: AbortSignal): Promise<Outcome>
  rebind(sessionId: string, binding: string, observation?: SetupTokenUsageObservation, signal?: AbortSignal, options?: { startBudget: true } | { startExhausted: true } | { managedAccountId: string; excludeManagedAccountIds?: string[] }): Promise<{ ok: true; environment: Record<string, string> } | { ok: false; reason: string; retryAfterMs?: number }>
  applyEnvironment(environment: Record<string, string>): void
  /**
   * Whether no organization account is left for this conversation at all (Saycode specs/org-revoked-personal-continuation).
   * The caller then moves the conversation on, or tells the member why it cannot: nothing here says anything more about accounts.
   */
  organizationGone?(): Promise<boolean>
  notify(message: string): void
  notifyState?(message: string, state: SetupTokenRotationState): void
  now?: () => number
  /** Background retry cadence and how long a refused turn waits for an account; injectable for tests. */
  retryIntervalMs?: number
  retryWindowMs?: number
  retryJitterMs?: () => number
}

const REPORT_INTERVAL_MS = 60_000
/** Enough for a few accounts; a session that keeps exhausting accounts stops trying instead of cycling. */
const MAX_SWITCHES = 5
/** Failures that will not pass by asking again with the same binding. */
const PERMANENT = new Set(['FORBIDDEN', 'NOT_BOUND', 'STUDIO_UNAVAILABLE', 'UNSUPPORTED', 'ROTATION_LIMIT'])
/** Failures a refused turn waits out in the background: no applied account usable yet, or none with quota. */
const AWAITED = new Set(['APPLY_REQUIRED', 'NO_ACCOUNT', 'BINDING_REJECTED', 'REQUEST_FAILED', 'STUDIO_BUDGET', 'PERSISTENCE_FAILED', 'PERSISTENCE_INDETERMINATE'])
/** Once a minute stays far below Studio's 30 grants a minute per machine. */
const RETRY_INTERVAL_MS = 60_000
const RETRY_WINDOW_MS = 30 * 60_000
export const SWITCHED_NOTICE = 'This organization Claude account reached its usage limit, so the session moved to another organization account.'
export const NO_ACCOUNT_NOTICE = 'This organization Claude account reached its usage limit and no other organization account has quota left.'
export const APPLY_REQUIRED_NOTICE = 'This organization Claude account reached its usage limit. A newly assigned organization account is being applied to this PC; the session continues automatically once it is ready.'
export const FORBIDDEN_NOTICE = 'Saycode can no longer manage this session\'s organization Claude account, so it will not switch accounts. Start a new conversation to use the organization accounts assigned to you now.'
/** Saycode specs/managed-account-session-continuation — the account this conversation ran on left the PC; it resumed on another. */
export const RESUME_REBOUND_NOTICE = 'The organization Claude account this conversation used is no longer assigned to this PC, so it continues on another organization account.'
/** Saycode specs/org-revoked-personal-continuation — nothing of the organization is left for this PC: the conversation goes on as a new one here would. */
export const UNASSIGNED_NOTICE = 'The organization Claude account this conversation used is no longer connected here, so it continues on the Claude account signed in on this PC.'
export const START_BUDGET_SWITCHED_NOTICE = '계정의 작업 시작 한도에 도달해 여유가 있는 다른 조직 계정으로 옮겨 바로 실행합니다.'
/** Closes a refused turn no switch rescued: why it stopped, whatever the switch attempt has told meanwhile. */
export const USAGE_LIMIT_STOPPED_NOTICE = '조직 Claude 계정이 사용 한도에 도달해 이번 요청이 중단되었습니다. 이 PC의 문제가 아닙니다.'
export const AUTHENTICATION_STOPPED_NOTICE = '조직 Claude 계정 인증에 실패해 이번 요청이 중단되었습니다.'
export const CHOSEN_ACCOUNT_NOTICE = 'The session moved to the organization Claude account the member chose.'
export const CONTINUE_PROMPT ='The previous request stopped because the organization Claude account was unavailable. The session now uses another account — continue from where you stopped.'

export function createSetupTokenAccountSwitching(deps: SetupTokenAccountSwitchingDeps) {
  const now = deps.now ?? Date.now
  const retryIntervalMs = deps.retryIntervalMs ?? RETRY_INTERVAL_MS
  const retryWindowMs = deps.retryWindowMs ?? RETRY_WINDOW_MS
  const tracker = createSetupTokenUsageTracker(now)
  let lastReportAt = -Infinity, lastReportedExhausted = false
  let authenticationFailed = false
  let wanted = false, refused = false, switches = 0, stopped = false
  /** The session ended: nothing switches, retries or speaks any more, not even an attempt already in flight. */
  let disposed = false, paused = false, cancelEpoch = 0, userEpoch = 0
  let cancellation = new AbortController()
  let latestObservation: SetupTokenUsageObservation | undefined
  let retryDeadline: number | null = null, retryAfterMs = 0, studioBudget = false
  const emit = (message: string, state: SetupTokenRotationState) => {
    if (disposed || paused) return
    if (deps.notifyState) deps.notifyState(message, state); else deps.notify(message)
  }
  /** Notices already given since the last switch: each is said once. */
  const told = new Set<string>()
  let inFlight: Promise<{ switched: boolean; continueAfter: boolean; reason?: string }> | null = null
  /** Why the latest attempt bound nothing, until one succeeds or the member moves on; an offer to the member reads it. */
  let lastFailure: string | null = null
  /**
   * A refused turn waiting in the background for an account. `done`: a finished switch the launcher has not taken
   * yet. `shared`: a turn boundary awaits the running attempt too, so its result is handed over there, not twice.
   */
  let background: { deadline: number; timer: ReturnType<typeof setTimeout> | null; wake: AbortController; shared: boolean; done: { switched: true; continueAfter: boolean } | null } | null = null
  const endBackground = () => {
    if (background?.timer) clearTimeout(background.timer)
    background = null
  }
  const tell = (notice: string, state: SetupTokenRotationState) => {
    if (told.has(notice)) return
    told.add(notice)
    emit(notice, state)
  }
  const stop = () => {
    if (stopped || disposed) return
    stopped = true
    endBackground()
    emit(FORBIDDEN_NOTICE, 'forbidden')
  }

  /** `startBudget`: the bound account only ran out of start budget; a failed move changes nothing and the turn keeps waiting. */
  async function switchOnce(sessionId: string, binding: string, startBudget = false, startExhausted = false) {
    const epoch = cancelEpoch, user = userEpoch
    if (refused && !startBudget && !startExhausted) retryDeadline ??= now() + retryWindowMs
    if (deps.notifyState && !startBudget) tell('The session is switching organization Claude accounts.', 'switching')
    const result = await (startBudget ? deps.rebind(sessionId, binding, undefined, cancellation.signal, { startBudget: true }) : startExhausted ? deps.rebind(sessionId, binding, undefined, cancellation.signal, { startExhausted: true }) : deps.rebind(sessionId, binding, latestObservation, cancellation.signal))
      .catch(() => ({ ok: false as const, reason: 'REQUEST_FAILED' }))
    if (disposed || paused || epoch !== cancelEpoch) return { switched: false, continueAfter: false }
    if (!result.ok && startBudget) {
      logger.debug(`[setup-token-switch] session ${sessionId} found no account with start budget: ${result.reason}`)
      return { switched: false, continueAfter: false }
    }
    if (!result.ok) {
      logger.debug(`[setup-token-switch] session ${sessionId} could not switch accounts: ${result.reason}`)
      const gone = (result.reason === 'NO_ACCOUNT' || result.reason === 'FORBIDDEN') && await deps.organizationGone?.()
      if (disposed || paused || epoch !== cancelEpoch) return { switched: false, continueAfter: false }
      if (gone) {
        wanted = false; lastFailure = result.reason
        endBackground()
        return { switched: false, continueAfter: false, reason: result.reason }
      }
      studioBudget = result.reason === 'STUDIO_BUDGET'
      retryAfterMs = 'retryAfterMs' in result && typeof result.retryAfterMs === 'number' ? result.retryAfterMs : 0
      if (result.reason === 'NO_ACCOUNT') {
        wanted = false
        tell(authenticationFailed ? 'This organization Claude account could not authenticate and no replacement organization account is available. The session will retry.' : NO_ACCOUNT_NOTICE, 'exhausted')
      } else if (PERMANENT.has(result.reason)) {
        wanted = false
        if (result.reason === 'FORBIDDEN') stop()
      }
      if (AWAITED.has(result.reason) && refused && !startExhausted) {
        if (result.reason !== 'NO_ACCOUNT') tell(result.reason === 'APPLY_REQUIRED' || result.reason === 'BINDING_REJECTED' ? APPLY_REQUIRED_NOTICE : 'The organization account service is temporarily unavailable. The session will retry.', result.reason === 'APPLY_REQUIRED' || result.reason === 'BINDING_REJECTED' ? 'apply-required' : 'retrying')
        startBackground()
      }
      // Asking again with this binding cannot help: no background attempt either.
      if (result.reason === 'UNSUPPORTED') tell('This daemon cannot rotate this organization account. Start a new conversation after updating it.', 'unsupported')
      if (PERMANENT.has(result.reason) || result.reason === 'STALE') endBackground()
      if (result.reason === 'ROTATION_LIMIT' || result.reason === 'STALE' || result.reason === 'NOT_BOUND' || result.reason === 'STUDIO_UNAVAILABLE') tell('Organization account rotation could not continue. Retry manually or start a new conversation.', 'failed')
      // Anything else may pass: the next turn boundary (or background attempt) asks again.
      lastFailure = result.reason
      return { switched: false, continueAfter: false, reason: result.reason }
    }
    wanted = false
    if (result.environment.HAPPY_AI_AUTH_SETUP_TOKEN_BINDING === binding) return { switched: false, continueAfter: false }
    const switchedAfterAuthenticationFailure = authenticationFailed
    deps.applyEnvironment(result.environment)
    tracker.reset()
    // Start budget returns within minutes: those moves are not the used-up accounts the allowance guards against cycling through.
    if (!startBudget) switches++
    told.clear(); lastReportAt = -Infinity; lastReportedExhausted = false
    logger.debug(`[setup-token-switch] session ${sessionId} moved to another organization account (${startBudget ? 'start budget' : `${switches} of ${MAX_SWITCHES}`})`)
    const continueAfter = !startBudget && !startExhausted && refused && user === userEpoch
    refused = false; authenticationFailed = false; lastFailure = null; latestObservation = undefined; retryDeadline = null; retryAfterMs = 0
    emit(startBudget ? START_BUDGET_SWITCHED_NOTICE : switchedAfterAuthenticationFailure ? 'This organization Claude account could not authenticate, so the session moved to another organization account.' : SWITCHED_NOTICE, 'switched')
    return { switched: true, continueAfter }
  }

  /** One switch per session at a time: a turn boundary and a background attempt share it. */
  function attempt(sessionId: string, binding: string, startBudget = false, startExhausted = false) {
    inFlight ??= switchOnce(sessionId, binding, startBudget, startExhausted).finally(() => { inFlight = null })
    return inFlight
  }

  function startBackground() {
    if (background || stopped || disposed || paused) return
    background = { deadline: retryDeadline ?? now() + retryWindowMs, timer: null, wake: new AbortController(), shared: false, done: null }
    scheduleBackground(background)
  }

  function scheduleBackground(current: NonNullable<typeof background>) {
    if (now() >= current.deadline) { tell('Organization account retry time expired. Retry manually to continue.', 'retry-expired'); endBackground(); return }
    const jitter = studioBudget ? Math.max(0, Math.min(1000, (deps.retryJitterMs ?? (() => Math.floor(Math.random() * 1000)))())) : 0
    const interval = Math.max(retryIntervalMs, retryAfterMs) + jitter
    current.timer = setTimeout(() => { void retryInBackground(current) }, Math.min(interval, current.deadline - now()))
    current.timer.unref?.()
  }

  async function retryInBackground(current: NonNullable<typeof background>) {
    current.timer = null
    if (now() >= current.deadline) { tell('Organization account retry time expired. Retry manually to continue.', 'retry-expired'); endBackground(); return }
    const sessionId = deps.sessionId(), binding = deps.binding()
    if (background !== current) return
    // Failed attempts bind nothing and do not count; only switches do.
    if (stopped || paused || disposed || !sessionId || !binding || switches >= MAX_SWITCHES) { endBackground(); return }
    current.shared = inFlight !== null
    const result = await attempt(sessionId, binding)
    if (background !== current) return
    if (result.switched) {
      if (current.shared) { endBackground(); return }
      current.done = { switched: true, continueAfter: result.continueAfter }
      current.wake.abort()
      return
    }
    scheduleBackground(current)
  }

  /** A turn boundary needs only what happened; why a switch failed is for the member's own request. */
  const boundaryResult = ({ switched, continueAfter }: { switched: boolean; continueAfter: boolean }) => ({ switched, continueAfter })
  /** Whether another switch may still be asked for: an offer to the member must not promise one that cannot run. */
  const canSwitch = () => !disposed && !paused && !stopped && switches < MAX_SWITCHES

  return {
    onAuthenticationFailure(revoked: boolean) {
      if (disposed || stopped || paused) return
      wanted = true; refused = true; authenticationFailed = true; lastFailure = null
      if (latestObservation?.reason === 'authentication-failed') return
      latestObservation = revoked ? { observedAt: now(), windows: [], reason: 'authentication-failed', retryAt: null } : undefined
      // Rebind carries this evidence atomically; quota reports may otherwise race the account change.
    },
    onRateLimitEvent(info: unknown) {
      if (disposed || stopped || paused || authenticationFailed) return
      // The latest word decides: a refusal later followed by allowed requests cut nothing short.
      const status = (info as { status?: unknown } | null)?.status
      if (status !== undefined) refused = isSetupTokenAccountRefusal(info as Parameters<typeof isSetupTokenAccountRefusal>[0])
      const update = tracker.observe(info as Parameters<typeof tracker.observe>[0])
      if (!update || stopped) return
      latestObservation = update.observation ?? latestObservation
      if (update.exhausted) wanted = true
      const sessionId = deps.sessionId(), binding = deps.binding()
      if (!update.observation || !sessionId || !binding) return
      if (now() - lastReportAt < REPORT_INTERVAL_MS && update.exhausted === lastReportedExhausted) return
      lastReportAt = now(); lastReportedExhausted = update.exhausted
      const reportEpoch = cancelEpoch;
      void deps.report(sessionId, binding, update.observation, cancellation.signal)
        .then(outcome => { if (!disposed && !paused && reportEpoch === cancelEpoch && deps.binding() === binding && !outcome.ok && outcome.reason === 'FORBIDDEN') { wanted = false; stop() } })
        .catch(() => undefined)
    },
    /**
     * Called at a turn boundary; concurrent boundaries share one switch. `continueAfter`: the last turn was refused.
     * A switch finished in the background is handed over here, once.
     */
    switchIfWanted(): Promise<{ switched: boolean; continueAfter: boolean }> {
      if (disposed || paused || stopped) return Promise.resolve({ switched: false, continueAfter: false })
      if (inFlight) {
        if (background) background.shared = true
        return inFlight.then(boundaryResult)
      }
      if (background?.done) {
        const done = background.done
        endBackground()
        return Promise.resolve(done)
      }
      const sessionId = deps.sessionId(), binding = deps.binding()
      if (wanted && switches >= MAX_SWITCHES) {
        tell('This conversation reached its automatic switching limit. Check the organization Claude accounts before retrying.', 'failed')
        endBackground()
        return Promise.resolve({ switched: false, continueAfter: false })
      }
      if (disposed || paused || stopped || !wanted || !sessionId || !binding) return Promise.resolve({ switched: false, continueAfter: false })
      return attempt(sessionId, binding).then(result => {
        // Switched at this boundary: nothing is left to wait for.
        if (result.switched) endBackground()
        return boundaryResult(result)
      })
    },
    canSwitch,
    /** The input has not run: use the quota allowance, without scheduling an automatic continuation. */
    async switchForExhaustedStart(): Promise<boolean> {
      if (!disposed && !paused && !stopped && switches >= MAX_SWITCHES) {
        tell('This conversation reached its automatic switching limit. Check the organization Claude accounts before retrying.', 'failed')
      }
      if (!canSwitch()) return false
      const sessionId = deps.sessionId(), binding = deps.binding()
      if (!sessionId || !binding) return false
      const result = await attempt(sessionId, binding, false, true)
      if (result.switched) endBackground()
      return result.switched
    },
    /**
     * The bound account has no start budget left for the next turn while another has (Saycode
     * specs/claude-setup-token-account-selection). True when the session now runs on that account; a switch already
     * running answers instead.
     */
    switchForStartBudget(): Promise<boolean> {
      const sessionId = deps.sessionId(), binding = deps.binding()
      if (disposed || paused || stopped || !sessionId || !binding) return Promise.resolve(false)
      return attempt(sessionId, binding, true).then(result => {
        if (result.switched) endBackground()
        return result.switched
      })
    },
    /** Why the latest attempt bound nothing (`NO_ACCOUNT`: none is left), or null. */
    lastFailure: () => lastFailure,
    /** The latest attempt bound nothing, yet asking again may: not when none is left or this binding cannot rotate. */
    lastFailureMayPass: () => lastFailure !== null && lastFailure !== 'NO_ACCOUNT' && !PERMANENT.has(lastFailure) && lastFailure !== 'STALE',
    /**
     * The member asked to move on now instead of waiting for the background attempt (Saycode
     * specs/org-auth-failure-account-switch). An attempt already running is awaited; if it bound nothing, this asks once more.
     */
    switchNow(): Promise<{ switched: boolean; reason?: string }> {
      const sessionId = deps.sessionId(), binding = deps.binding()
      if (!canSwitch() || !sessionId || !binding) return Promise.resolve({ switched: false, reason: 'UNAVAILABLE' })
      const ask = () => { wanted = true; return attempt(sessionId, binding) }
      const running = inFlight
      return (running ? running.then(result => result.switched || !canSwitch() ? result : ask()) : ask()).then(result => {
        if (result.switched) endBackground()
        return result.switched ? { switched: true } : { switched: false, reason: result.reason ?? 'UNAVAILABLE' }
      })
    },
    /**
     * The member chose this organization account for the conversation (Saycode specs/usage-org-account-current-chat).
     * Not an automatic move: it spends no allowance and runs after a stop too. Continuing a refused turn is the launcher's call.
     * `exclude`: other assigned accounts the member's app knows, which Studio must not pick instead.
     */
    async switchTo(managedAccountId: string, exclude: string[] = []): Promise<{ switched: boolean; reason?: string }> {
      while (inFlight) await inFlight
      const sessionId = deps.sessionId(), binding = deps.binding()
      if (disposed || !sessionId || !binding) return { switched: false, reason: 'UNAVAILABLE' }
      const move = deps.rebind(sessionId, binding, undefined, undefined, { managedAccountId, ...(exclude.length ? { excludeManagedAccountIds: exclude } : {}) })
        .catch(() => ({ ok: false as const, reason: 'REQUEST_FAILED' }))
        .then((result): { switched: boolean; reason?: string } => {
          if (disposed) return { switched: false, reason: 'UNAVAILABLE' }
          if (!result.ok) return { switched: false, reason: result.reason }
          if (result.environment.HAPPY_AI_AUTH_SETUP_TOKEN_BINDING === binding) return { switched: false, reason: 'UNAVAILABLE' }
          deps.applyEnvironment(result.environment)
          tracker.reset()
          told.clear(); lastReportAt = -Infinity; lastReportedExhausted = false
          wanted = false; refused = false; authenticationFailed = false; lastFailure = null; latestObservation = undefined; retryDeadline = null; retryAfterMs = 0
          endBackground()
          if (deps.notifyState) deps.notifyState(CHOSEN_ACCOUNT_NOTICE, 'switched'); else deps.notify(CHOSEN_ACCOUNT_NOTICE)
          return { switched: true }
        })
      // A turn boundary meanwhile waits for this move instead of starting its own.
      inFlight = move.then(result => ({ switched: result.switched, continueAfter: false })).finally(() => { inFlight = null })
      return move
    },
    /** Aborted when a background switch finished: the launcher stops waiting for input and takes it with `switchIfWanted`. */
    backgroundSignal(): AbortSignal | null {
      return background?.wake.signal ?? null
    },
    /** The user's own message replaces the automatic continuation: the background wait ends. */
    cancelBackground() { userEpoch++; refused = false; endBackground() },
    userTurnStarted() { if (paused) cancellation = new AbortController(); paused = false; userEpoch++; refused = false; lastFailure = null; endBackground() },
    hasAccountRefusal() { return refused && !paused && !disposed },
    /** Why the refused turn stopped: an authentication failure, or else a provider usage-limit refusal. */
    refusalNotice: () => authenticationFailed ? AUTHENTICATION_STOPPED_NOTICE : USAGE_LIMIT_STOPPED_NOTICE,
    /** The same verdict as the closed turn-end reason (Saycode specs/channel-turn-failure-reasons). */
    refusalReason: (): SessionTurnFailureReason => authenticationFailed ? 'auth_required' : 'usage_limit',
    cancelForStop() { cancellation.abort(); paused = true; cancelEpoch++; userEpoch++; wanted = false; refused = false; authenticationFailed = false; lastFailure = null; latestObservation = undefined; retryDeadline = null; endBackground() },
    /** The session ended: terminal, including for an attempt still in flight. */
    dispose() {
      disposed = true; cancellation.abort(); cancelEpoch++
      endBackground()
    },
  }
}

import { afterEach, describe, expect, it, vi } from 'vitest'
import { APPLY_REQUIRED_NOTICE, AUTHENTICATION_STOPPED_NOTICE, createSetupTokenAccountSwitching, FORBIDDEN_NOTICE, NO_ACCOUNT_NOTICE, START_BUDGET_SWITCHED_NOTICE, USAGE_LIMIT_STOPPED_NOTICE, type SetupTokenAccountSwitchingDeps } from './setupTokenAccountSwitching'

const NOW = 1_800_000_000_000
const reset = Math.floor((NOW + 3_600_000) / 1000)
const near = { status: 'allowed', rateLimitType: 'five_hour', utilization: 0.97, resetsAt: reset }
const fine = { status: 'allowed', rateLimitType: 'five_hour', utilization: 0.4, resetsAt: reset }
const refused = { status: 'rejected', rateLimitType: 'five_hour', resetsAt: reset }

function setup(extra: Partial<SetupTokenAccountSwitchingDeps> = {}) {
  let now = NOW
  const deps: SetupTokenAccountSwitchingDeps = {
    sessionId: () => 'session-a',
    binding: () => 'binding-a',
    report: vi.fn(async () => ({ ok: true as const })),
    rebind: vi.fn(async () => ({ ok: true as const, environment: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-next' } })),
    applyEnvironment: vi.fn(),
    notify: vi.fn(),
    now: () => now,
    ...extra,
  }
  return { deps, switching: createSetupTokenAccountSwitching(deps), advance: (ms: number) => { now += ms } }
}

describe('setup-token account switching in a running session', () => {
  it('reports observed usage, at most once a minute unless the account became used up', async () => {
    const { deps, switching, advance } = setup()
    switching.onRateLimitEvent(fine)
    switching.onRateLimitEvent(fine)
    expect(deps.report).toHaveBeenCalledTimes(1)
    advance(60_000)
    switching.onRateLimitEvent(fine)
    expect(deps.report).toHaveBeenCalledTimes(2)
    switching.onRateLimitEvent(near)
    expect(deps.report).toHaveBeenCalledTimes(3)
    expect(deps.report).toHaveBeenLastCalledWith('session-a', 'binding-a', expect.objectContaining({ windows: [expect.objectContaining({ pct: 97 })] }), expect.any(AbortSignal))
  })

  it('aborts in-flight transport on stop and suppresses its late success, notification and continuation', async () => {
    let finish!: (value: { ok: true; environment: Record<string, string> }) => void;
    let signal: AbortSignal | undefined;
    const { deps, switching } = setup({ rebind: vi.fn<SetupTokenAccountSwitchingDeps['rebind']>((_id, _binding, _observation, cancellation) => {
      signal = cancellation; return new Promise(resolve => { finish = resolve });
    }) });
    switching.onRateLimitEvent(refused);
    const result = switching.switchIfWanted();
    switching.cancelForStop();
    expect(signal?.aborted).toBe(true);
    finish({ ok: true, environment: { CLAUDE_CODE_OAUTH_TOKEN: 'late' } });
    expect(await result).toEqual({ switched: false, continueAfter: false });
    expect(deps.applyEnvironment).not.toHaveBeenCalled(); expect(deps.notify).not.toHaveBeenCalled();
  });

  it('does not count convergence on the identical binding as another successful switch', async () => {
    const { deps, switching } = setup({ rebind: vi.fn(async () => ({ ok: true as const, environment: { HAPPY_AI_AUTH_SETUP_TOKEN_BINDING: 'binding-a' } })) });
    switching.onRateLimitEvent(refused);
    expect(await switching.switchIfWanted()).toEqual({ switched: false, continueAfter: false });
    expect(deps.applyEnvironment).not.toHaveBeenCalled(); expect(deps.notify).not.toHaveBeenCalled();
  });

  it('does not switch while the account still has quota', async () => {
    const { deps, switching } = setup()
    switching.onRateLimitEvent(fine)
    expect(await switching.switchIfWanted()).toEqual({ switched: false, continueAfter: false })
    expect(deps.rebind).not.toHaveBeenCalled()
  })

  it('moves to another account at the turn boundary once 95% is reached, and only once per need', async () => {
    const { deps, switching } = setup()
    switching.onRateLimitEvent(near)
    expect(await switching.switchIfWanted()).toEqual({ switched: true, continueAfter: false })
    expect(deps.rebind).toHaveBeenCalledWith('session-a', 'binding-a', expect.objectContaining({ reason: 'ok', windows: [expect.objectContaining({ pct: 97 })] }), expect.any(AbortSignal))
    expect(deps.applyEnvironment).toHaveBeenCalledWith({ CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-next' })
    expect(deps.notify).toHaveBeenCalledOnce()
    expect(await switching.switchIfWanted()).toEqual({ switched: false, continueAfter: false })
    expect(deps.rebind).toHaveBeenCalledOnce()
  })

  it('continues the refused turn after moving off a refused account', async () => {
    const { switching } = setup()
    switching.onRateLimitEvent(refused)
    expect(await switching.switchIfWanted()).toEqual({ switched: true, continueAfter: true })
  })

  it.each(['seven_day_opus', 'throttle', 'authentication'])('does not continue a %s rejection as an account-wide refusal', async rateLimitType => {
    const { switching } = setup()
    switching.onRateLimitEvent(near)
    switching.onRateLimitEvent({ status: 'rejected', rateLimitType,
      unifiedWindows: { five_hour: { utilization: 0.97, resetsAt: reset } } })
    expect(await switching.switchIfWanted()).toEqual({ switched: true, continueAfter: false })
  })

  it('stays on the account and says so once when no other account has quota', async () => {
    const { deps, switching } = setup({ rebind: vi.fn(async () => ({ ok: false as const, reason: 'NO_ACCOUNT' })) })
    switching.onRateLimitEvent(refused)
    expect(await switching.switchIfWanted()).toEqual({ switched: false, continueAfter: false })
    switching.onRateLimitEvent(refused)
    await switching.switchIfWanted()
    expect(deps.applyEnvironment).not.toHaveBeenCalled()
    expect(deps.notify).toHaveBeenCalledOnce()
    expect(deps.notify).toHaveBeenCalledWith(NO_ACCOUNT_NOTICE)
  })

  it('stops switching after a bounded number of moves in one session', async () => {
    const { deps, switching } = setup()
    for (let i = 0; i < 8; i++) { switching.onRateLimitEvent(near); await switching.switchIfWanted() }
    expect(deps.rebind).toHaveBeenCalledTimes(5)
  })

  it('continues only a turn whose last word was a refusal', async () => {
    // A refusal, then the window recovered and requests went through, then a 95% warning: nothing was cut short.
    const { switching } = setup()
    switching.onRateLimitEvent(refused); switching.onRateLimitEvent(fine); switching.onRateLimitEvent(near)
    expect(await switching.switchIfWanted()).toEqual({ switched: true, continueAfter: false })
  })

  it('tries again at the next turn boundary after a failure that may pass', async () => {
    const rebind = vi.fn().mockResolvedValueOnce({ ok: false, reason: 'REQUEST_FAILED' })
      .mockResolvedValue({ ok: true, environment: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-next' } })
    const { switching } = setup({ rebind })
    switching.onRateLimitEvent(near)
    expect(await switching.switchIfWanted()).toEqual({ switched: false, continueAfter: false })
    expect(await switching.switchIfWanted()).toEqual({ switched: true, continueAfter: false })
  })

  it('stops reporting and switching once Studio refuses this binding, and says so once', async () => {
    const report = vi.fn(async () => ({ ok: false as const, reason: 'FORBIDDEN' }))
    const { deps, switching, advance } = setup({ report })
    switching.onRateLimitEvent(near)
    await vi.waitFor(() => expect(deps.notify).toHaveBeenCalledWith(FORBIDDEN_NOTICE))
    advance(120_000)
    switching.onRateLimitEvent(near)
    expect(report).toHaveBeenCalledOnce()
    expect(await switching.switchIfWanted()).toEqual({ switched: false, continueAfter: false })
    expect(deps.rebind).not.toHaveBeenCalled()
    expect(deps.notify).toHaveBeenCalledOnce()
  })

  it('ignores late usage refusals and new provider events after disposal', async () => {
    let finish!: (result: { ok: false; reason: string }) => void
    const report = vi.fn(() => new Promise<{ ok: false; reason: string }>(resolve => { finish = resolve }))
    const { deps, switching, advance } = setup({ report })
    switching.onRateLimitEvent(near)
    switching.dispose()
    finish({ ok: false, reason: 'FORBIDDEN' })
    await Promise.resolve()
    advance(60_000)
    switching.onRateLimitEvent(refused)
    expect(report).toHaveBeenCalledOnce()
    expect(deps.notify).not.toHaveBeenCalled()
    expect(await switching.switchIfWanted()).toEqual({ switched: false, continueAfter: false })
  })

  it('stops after Studio refuses a switch for this binding', async () => {
    const { deps, switching } = setup({ rebind: vi.fn(async () => ({ ok: false as const, reason: 'FORBIDDEN' })) })
    switching.onRateLimitEvent(near)
    await switching.switchIfWanted()
    switching.onRateLimitEvent(near)
    await switching.switchIfWanted()
    expect(deps.rebind).toHaveBeenCalledOnce()
    expect(deps.notify).toHaveBeenCalledWith(FORBIDDEN_NOTICE)
  })

  it('answers concurrent turn boundaries with one switch', async () => {
    const { deps, switching } = setup()
    switching.onRateLimitEvent(near)
    const [first, second] = await Promise.all([switching.switchIfWanted(), switching.switchIfWanted()])
    expect(deps.rebind).toHaveBeenCalledOnce()
    expect([first.switched, second.switched]).toEqual([true, true])
  })
})

// Saycode specs/claude-setup-token-managed-sync R7: a refused turn waits for a usable account in the background.
describe('setup-token account switching while no applied account is usable', () => {
  afterEach(() => { vi.useRealTimers() })
  const ok = { ok: true as const, environment: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-next' } }
  function background(rebind: SetupTokenAccountSwitchingDeps['rebind']) {
    vi.useFakeTimers({ now: NOW })
    return setup({ rebind, now: () => Date.now(), retryJitterMs: () => 0 })
  }

  it.each([['APPLY_REQUIRED', APPLY_REQUIRED_NOTICE], ['NO_ACCOUNT', NO_ACCOUNT_NOTICE], ['BINDING_REJECTED', APPLY_REQUIRED_NOTICE]])(
    'retries every minute after %s and hands the switch to the continuation of the refused turn', async (reason, notice) => {
    const rebind = vi.fn().mockResolvedValueOnce({ ok: false, reason }).mockResolvedValueOnce({ ok: false, reason }).mockResolvedValue(ok)
    const { deps, switching } = background(rebind)
    switching.onRateLimitEvent(refused)
    expect(await switching.switchIfWanted()).toEqual({ switched: false, continueAfter: false })
    const wake = switching.backgroundSignal()
    expect(wake?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(59_000)
    expect(rebind).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(rebind).toHaveBeenCalledTimes(2)
    expect(wake?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(rebind).toHaveBeenCalledTimes(3)
    expect(wake?.aborted).toBe(true)
    expect(deps.applyEnvironment).toHaveBeenCalledWith(ok.environment)
    // The finished switch is taken once, as a switch after a refused turn.
    expect(await switching.switchIfWanted()).toEqual({ switched: true, continueAfter: true })
    expect(await switching.switchIfWanted()).toEqual({ switched: false, continueAfter: false })
    expect(switching.backgroundSignal()).toBeNull()
    expect(vi.mocked(deps.notify).mock.calls.filter(([message]) => message === notice)).toHaveLength(1)
  })

  it('does not retry in the background when the last turn was not refused', async () => {
    const rebind = vi.fn(async () => ({ ok: false as const, reason: 'APPLY_REQUIRED' }))
    const { switching } = background(rebind)
    switching.onRateLimitEvent(near)
    await switching.switchIfWanted()
    expect(switching.backgroundSignal()).toBeNull()
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(rebind).toHaveBeenCalledOnce()
  })

  it('respects Studio Retry-After without extending the original thirty minute deadline', async () => {
    const rebind = vi.fn(async () => ({ ok: false as const, reason: 'STUDIO_BUDGET', retryAfterMs: 120000 }));
    const { deps, switching } = background(rebind);
    switching.onRateLimitEvent(refused); await switching.switchIfWanted();
    await vi.advanceTimersByTimeAsync(119999); expect(rebind).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1); expect(rebind).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(28 * 60000); expect(rebind).toHaveBeenCalledTimes(15);
    expect(switching.backgroundSignal()).toBeNull();
    expect(deps.notify).toHaveBeenCalledWith('Organization account retry time expired. Retry manually to continue.');
    await vi.advanceTimersByTimeAsync(30 * 60000); expect(rebind).toHaveBeenCalledTimes(15);
  });

  it('gives up after thirty minutes, telling the user once', async () => {
    const rebind = vi.fn(async () => ({ ok: false as const, reason: 'APPLY_REQUIRED' }))
    const { deps, switching } = background(rebind)
    switching.onRateLimitEvent(refused)
    await switching.switchIfWanted()
    await vi.advanceTimersByTimeAsync(45 * 60_000)
    expect(rebind).toHaveBeenCalledTimes(30)
    expect(switching.backgroundSignal()).toBeNull()
    expect(deps.notify).toHaveBeenCalledTimes(2)
    expect(deps.notify).toHaveBeenCalledWith('Organization account retry time expired. Retry manually to continue.')
    expect(deps.notify).toHaveBeenCalledWith(APPLY_REQUIRED_NOTICE)
  })

  it.each(['user message', 'session end'] as const)('stops retrying on a %s', async (event) => {
    const rebind = vi.fn(async () => ({ ok: false as const, reason: 'NO_ACCOUNT' }))
    const { switching } = background(rebind)
    switching.onRateLimitEvent(refused)
    await switching.switchIfWanted()
    await vi.advanceTimersByTimeAsync(60_000)
    if (event === 'user message') switching.cancelBackground(); else switching.dispose()
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(rebind).toHaveBeenCalledTimes(2)
    expect(switching.backgroundSignal()).toBeNull()
  })

  it.each([['an account still being applied', { ok: false as const, reason: 'APPLY_REQUIRED' }], ['a new account', ok]] as const)(
    'stays ended when an attempt in flight at session end answers with %s', async (_label, answer) => {
    let finish!: (value: typeof answer) => void
    const rebind = vi.fn(() => new Promise<typeof answer>(resolve => { finish = resolve }))
    const { deps, switching } = background(rebind)
    switching.onRateLimitEvent(refused)
    const boundary = switching.switchIfWanted()
    switching.dispose()
    finish(answer)
    expect(await boundary).toEqual({ switched: false, continueAfter: false })
    expect(switching.backgroundSignal()).toBeNull()
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(rebind).toHaveBeenCalledOnce()
    expect(deps.applyEnvironment).not.toHaveBeenCalled()
    expect(deps.notify).not.toHaveBeenCalled()
    switching.onRateLimitEvent(refused)
    expect(await switching.switchIfWanted()).toEqual({ switched: false, continueAfter: false })
    expect(rebind).toHaveBeenCalledOnce()
  })

  it('stops retrying once Studio refuses the binding for good', async () => {
    const rebind = vi.fn().mockResolvedValueOnce({ ok: false, reason: 'APPLY_REQUIRED' }).mockResolvedValue({ ok: false, reason: 'FORBIDDEN' })
    const { deps, switching } = background(rebind)
    switching.onRateLimitEvent(refused)
    await switching.switchIfWanted()
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(rebind).toHaveBeenCalledTimes(2)
    expect(deps.notify).toHaveBeenCalledWith(FORBIDDEN_NOTICE)
  })

  it('keeps retrying after a failure that may pass', async () => {
    const rebind = vi.fn().mockResolvedValueOnce({ ok: false, reason: 'APPLY_REQUIRED' }).mockResolvedValueOnce({ ok: false, reason: 'REQUEST_FAILED' }).mockResolvedValue(ok)
    const { switching } = background(rebind)
    switching.onRateLimitEvent(refused)
    await switching.switchIfWanted()
    await vi.advanceTimersByTimeAsync(2 * 60_000)
    expect(rebind).toHaveBeenCalledTimes(3)
    expect(switching.backgroundSignal()?.aborted).toBe(true)
  })

  it('hands a switch over once when a turn boundary shares the background attempt', async () => {
    let finish!: (value: typeof ok) => void
    const rebind = vi.fn().mockResolvedValueOnce({ ok: false, reason: 'APPLY_REQUIRED' }).mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const { switching } = background(rebind)
    switching.onRateLimitEvent(refused)
    await switching.switchIfWanted()
    await vi.advanceTimersByTimeAsync(60_000)
    const boundary = switching.switchIfWanted()
    finish(ok)
    expect(await boundary).toEqual({ switched: true, continueAfter: true })
    await vi.advanceTimersByTimeAsync(0)
    expect(switching.backgroundSignal()).toBeNull()
    expect(await switching.switchIfWanted()).toEqual({ switched: false, continueAfter: false })
  })

  it('does not count failed attempts against the switch cap, and stops at the cap', async () => {
    const rebind = vi.fn<SetupTokenAccountSwitchingDeps['rebind']>(async () => ({ ok: false, reason: 'APPLY_REQUIRED' }))
    const { switching } = background(rebind)
    for (let i = 0; i < 4; i++) { rebind.mockResolvedValueOnce(ok); switching.onRateLimitEvent(near); await switching.switchIfWanted() }
    switching.onRateLimitEvent(refused)
    await switching.switchIfWanted()
    rebind.mockClear()
    // Seven failed attempts, then the fifth switch still goes through.
    for (let i = 0; i < 7; i++) rebind.mockResolvedValueOnce({ ok: false, reason: 'APPLY_REQUIRED' })
    rebind.mockResolvedValueOnce(ok)
    await vi.advanceTimersByTimeAsync(8 * 60_000)
    expect(rebind).toHaveBeenCalledTimes(8)
    expect(await switching.switchIfWanted()).toEqual({ switched: true, continueAfter: true })
    // Five switches made: a later refusal no longer starts any retry.
    switching.onRateLimitEvent(refused)
    expect(await switching.switchIfWanted()).toEqual({ switched: false, continueAfter: false })
    expect(switching.backgroundSignal()).toBeNull()
  })
})

it('primary review: proactive warning failure does not consume a later refused-turn retry window', async () => {
 const {switching,advance}=setup({rebind:vi.fn(async()=>({ok:false as const,reason:'NO_ACCOUNT'}))})
 switching.onRateLimitEvent(near);await switching.switchIfWanted()
 advance(31*60000)
 switching.onRateLimitEvent(refused);await switching.switchIfWanted()
 expect(switching.backgroundSignal()).not.toBeNull()
 switching.dispose()
})

 it('rotates revoked credentials, preserves the refusal across unrelated quota events, and continues once', async () => {
  const { switching, deps } = setup();
  switching.onAuthenticationFailure(true);
  switching.onRateLimitEvent(fine);
  expect(await switching.switchIfWanted()).toEqual({ switched: true, continueAfter: true });
  expect(deps.rebind).toHaveBeenCalledWith('session-a', 'binding-a', { observedAt: NOW, windows: [], reason: 'authentication-failed', retryAt: null }, expect.any(AbortSignal));
  expect(await switching.switchIfWanted()).toEqual({ switched: false, continueAfter: false });
  expect(deps.rebind).toHaveBeenCalledTimes(1);
 });
 it('says why a refused turn stopped: the usage limit, or an authentication failure', () => {
  const limited = setup().switching;
  limited.onRateLimitEvent(refused);
  expect(limited.refusalNotice()).toBe(USAGE_LIMIT_STOPPED_NOTICE);
  const unauthenticated = setup().switching;
  unauthenticated.onAuthenticationFailure(false);
  expect(unauthenticated.refusalNotice()).toBe(AUTHENTICATION_STOPPED_NOTICE);
  // Saycode specs/channel-turn-failure-reasons — the same verdict as the closed turn-end reason.
  expect(limited.refusalReason()).toBe('usage_limit');
  expect(unauthenticated.refusalReason()).toBe('auth_required');
 });
 it('never resumes an authentication refusal after user stop', async () => {
  const { switching, deps } = setup();
  switching.onAuthenticationFailure(true); switching.cancelForStop();
  expect(await switching.switchIfWanted()).toEqual({ switched: false, continueAfter: false });
  expect(deps.rebind).not.toHaveBeenCalled();
 });

it('retries the same auth refusal when the user sends again without refreshing its evidence', async () => {
 const { switching, deps, advance } = setup({ rebind: vi.fn().mockResolvedValueOnce({ ok: false, reason: 'NO_ACCOUNT' }).mockResolvedValue({ ok: true, environment: { CLAUDE_CODE_OAUTH_TOKEN: 'next' } }) })
 switching.onAuthenticationFailure(true); await switching.switchIfWanted();
 advance(1000); switching.userTurnStarted(); switching.onAuthenticationFailure(true);
 expect(await switching.switchIfWanted()).toEqual({ switched: true, continueAfter: true });
 expect(deps.rebind).toHaveBeenLastCalledWith('session-a', 'binding-a', expect.objectContaining({ observedAt: NOW, reason: 'authentication-failed' }), expect.any(AbortSignal));
 switching.dispose();
})

it('announces the automatic rotation limit instead of silently retrying revoked accounts forever', async () => {
 const { switching, deps } = setup();
 for (let i = 0; i < 7; i++) { switching.onAuthenticationFailure(true); await switching.switchIfWanted(); }
 expect(deps.rebind).toHaveBeenCalledTimes(5);
 expect(vi.mocked(deps.notify).mock.calls.filter(([message]) => message.includes('automatic switching limit'))).toHaveLength(1);
})

it('rotates a recoverable authentication failure without permanently rejecting its credential generation', async () => {
 const { switching, deps } = setup();
 switching.onAuthenticationFailure(false);
 switching.onRateLimitEvent(fine);
 expect(await switching.switchIfWanted()).toEqual({ switched: true, continueAfter: true });
 expect(deps.rebind).toHaveBeenCalledWith('session-a', 'binding-a', undefined, expect.any(AbortSignal));
});

// Saycode specs/claude-setup-token-account-selection — start budget: another account may start this turn now.
describe('switching for start budget', () => {
  it('moves onto an account with start budget left without spending the usage-limit switch allowance', async () => {
    const notifyState = vi.fn()
    const { deps, switching } = setup({ notifyState })
    for (let i = 0; i < 6; i++) expect(await switching.switchForStartBudget()).toBe(true)
    expect(deps.rebind).toHaveBeenLastCalledWith('session-a', 'binding-a', undefined, expect.any(AbortSignal), { startBudget: true })
    expect(deps.applyEnvironment).toHaveBeenCalledTimes(6)
    expect(notifyState).toHaveBeenLastCalledWith(START_BUDGET_SWITCHED_NOTICE, 'switched')
    expect(switching.canSwitch()).toBe(true)
  })

  it('stays quiet and keeps the account when none has start budget left', async () => {
    const notifyState = vi.fn()
    const { deps, switching } = setup({ notifyState, rebind: vi.fn(async () => ({ ok: false as const, reason: 'NO_ACCOUNT' })) })
    expect(await switching.switchForStartBudget()).toBe(false)
    expect(deps.applyEnvironment).not.toHaveBeenCalled()
    expect(notifyState).not.toHaveBeenCalled()
    expect(switching.lastFailure()).toBeNull()
  })

  it('does not move a stopped session', async () => {
    const { deps, switching } = setup()
    switching.dispose()
    expect(await switching.switchForStartBudget()).toBe(false)
    expect(deps.rebind).not.toHaveBeenCalled()
  })
})

it('counts start-exhausted moves against the same five usage switches without auto-continuing an unstarted input',async()=>{
 const {deps,switching}=setup()
 for(let i=0;i<5;i++)expect(await switching.switchForExhaustedStart()).toBe(true)
 expect(await switching.switchForExhaustedStart()).toBe(false)
 expect(deps.notify).toHaveBeenLastCalledWith('This conversation reached its automatic switching limit. Check the organization Claude accounts before retrying.')
 expect(deps.rebind).toHaveBeenCalledTimes(5)
 expect(deps.rebind).toHaveBeenLastCalledWith('session-a','binding-a',undefined,expect.any(AbortSignal),{startExhausted:true})
 switching.onRateLimitEvent(near)
 expect(await switching.switchIfWanted()).toEqual({switched:false,continueAfter:false})
 expect(deps.rebind).toHaveBeenCalledTimes(5)
})
it('does not retry a failed start-exhausted move in the background',async()=>{
 const {deps,switching}=setup({rebind:vi.fn(async()=>({ok:false as const,reason:'NO_ACCOUNT'}))})
 expect(await switching.switchForExhaustedStart()).toBe(false)
 expect(deps.rebind).toHaveBeenCalledOnce()
 switching.dispose()
})

describe('switching to the account the member chose', () => {
  const CHOSEN = '11111111-1111-4111-8111-111111111111'

  it('moves onto that account and says so as a switch', async () => {
    const notifyState = vi.fn()
    const { deps, switching } = setup({ notifyState })
    expect(await switching.switchTo(CHOSEN, ['22222222-2222-4222-8222-222222222222'])).toEqual({ switched: true })
    expect(deps.rebind).toHaveBeenCalledWith('session-a', 'binding-a', undefined, undefined, { managedAccountId: CHOSEN, excludeManagedAccountIds: ['22222222-2222-4222-8222-222222222222'] })
    expect(deps.applyEnvironment).toHaveBeenCalledWith({ CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-next' })
    expect(notifyState).toHaveBeenCalledOnce()
    expect(notifyState).toHaveBeenCalledWith(expect.any(String), 'switched')
  })

  it('does not spend the automatic switch allowance', async () => {
    const { deps, switching } = setup()
    for (let i = 0; i < 6; i++) expect(await switching.switchTo(CHOSEN)).toEqual({ switched: true })
    switching.onRateLimitEvent(near)
    expect(await switching.switchIfWanted()).toEqual({ switched: true, continueAfter: false })
    expect(deps.rebind).toHaveBeenCalledTimes(7)
  })

  it('answers why the chosen account could not be bound, and keeps the session as it was', async () => {
    const notifyState = vi.fn()
    const { deps, switching } = setup({ notifyState, rebind: vi.fn(async () => ({ ok: false as const, reason: 'NO_ACCOUNT' })) })
    expect(await switching.switchTo(CHOSEN)).toEqual({ switched: false, reason: 'NO_ACCOUNT' })
    expect(deps.applyEnvironment).not.toHaveBeenCalled()
    expect(notifyState).not.toHaveBeenCalled()
    expect(switching.backgroundSignal()).toBeNull()
  })

  it('still moves after the member stopped a response', async () => {
    const { deps, switching } = setup()
    switching.cancelForStop()
    expect(await switching.switchTo(CHOSEN)).toEqual({ switched: true })
    expect(deps.applyEnvironment).toHaveBeenCalledOnce()
  })

  it('does not move an ended session', async () => {
    const { deps, switching } = setup()
    switching.dispose()
    expect(await switching.switchTo(CHOSEN)).toEqual({ switched: false, reason: 'UNAVAILABLE' })
    expect(deps.rebind).not.toHaveBeenCalled()
  })
})

describe('no organization account left for the conversation (Saycode specs/org-revoked-personal-continuation)', () => {
  const none = () => vi.fn(async () => ({ ok: false as const, reason: 'NO_ACCOUNT' }))

  it('says nothing about quota and stops asking once no organization account is left', async () => {
    const organizationGone = vi.fn(async () => true), notifyState = vi.fn()
    const { deps, switching } = setup({ rebind: none(), organizationGone, notifyState })
    switching.onRateLimitEvent(refused)
    expect(await switching.switchIfWanted()).toEqual({ switched: false, continueAfter: false })
    expect(organizationGone).toHaveBeenCalledOnce()
    expect(notifyState.mock.calls.map(([, state]) => state)).toEqual(['switching'])
    expect(switching.backgroundSignal()).toBeNull()
    // The app reads it: no other account is offered to the member.
    expect(switching.lastFailure()).toBe('NO_ACCOUNT')
    expect(switching.lastFailureMayPass()).toBe(false)
    await switching.switchIfWanted()
    expect(deps.rebind).toHaveBeenCalledOnce()
  })

  it('ends the wait of a refused turn once the account proves to be gone meanwhile', async () => {
    vi.useFakeTimers({ now: NOW })
    try {
      const organizationGone = vi.fn(async () => true).mockResolvedValueOnce(false)
      const { deps, switching } = setup({ rebind: none(), organizationGone, now: () => Date.now() })
      switching.onRateLimitEvent(refused)
      await switching.switchIfWanted()
      expect(switching.backgroundSignal()).not.toBeNull()
      await vi.advanceTimersByTimeAsync(10 * 60_000)
      expect(organizationGone).toHaveBeenCalledTimes(2)
      expect(deps.rebind).toHaveBeenCalledTimes(2)
      expect(switching.backgroundSignal()).toBeNull()
    } finally { vi.useRealTimers() }
  })

  it('keeps waiting as before while an organization account is still assigned', async () => {
    const organizationGone = vi.fn(async () => false)
    const { deps, switching } = setup({ rebind: none(), organizationGone })
    switching.onRateLimitEvent(refused)
    await switching.switchIfWanted()
    expect(deps.notify).toHaveBeenCalledWith(NO_ACCOUNT_NOTICE)
    expect(switching.backgroundSignal()).not.toBeNull()
  })

  it('does not send the member to a new conversation when a refused binding left no account at all', async () => {
    const { deps, switching } = setup({ rebind: vi.fn(async () => ({ ok: false as const, reason: 'FORBIDDEN' })), organizationGone: async () => true })
    switching.onRateLimitEvent(refused)
    await switching.switchIfWanted()
    expect(deps.notify).not.toHaveBeenCalled()
  })

  it('leaves a turn that is only being started to its own refusal', async () => {
    const organizationGone = vi.fn(async () => true)
    const { deps, switching } = setup({ rebind: none(), organizationGone })
    expect(await switching.switchForExhaustedStart()).toBe(false)
    expect(organizationGone).toHaveBeenCalledOnce()
    expect(deps.notify).not.toHaveBeenCalled()
  })

  it.each(['REQUEST_FAILED', 'APPLY_REQUIRED', 'BINDING_REJECTED', 'STUDIO_BUDGET', 'STALE'])('does not read %s as a missing account', async reason => {
    const organizationGone = vi.fn(async () => true)
    const { switching } = setup({ rebind: vi.fn(async () => ({ ok: false as const, reason })), organizationGone })
    switching.onRateLimitEvent(refused)
    await switching.switchIfWanted()
    expect(organizationGone).not.toHaveBeenCalled()
  })

  it('does not ask when an account only ran out of start budget', async () => {
    const organizationGone = vi.fn(async () => true)
    const { switching } = setup({ rebind: none(), organizationGone })
    expect(await switching.switchForStartBudget()).toBe(false)
    expect(organizationGone).not.toHaveBeenCalled()
  })

  it.each(['stop', 'dispose'] as const)('says nothing after the conversation was ended while asking (%s)', async how => {
    const { deps, switching } = setup({ rebind: none(), organizationGone: async () => { if (how === 'stop') switching.cancelForStop(); else switching.dispose(); return false } })
    switching.onRateLimitEvent(refused)
    expect(await switching.switchIfWanted()).toEqual({ switched: false, continueAfter: false })
    expect(deps.notify).not.toHaveBeenCalled()
    expect(switching.backgroundSignal()).toBeNull()
    expect(switching.lastFailure()).toBeNull()
  })
})

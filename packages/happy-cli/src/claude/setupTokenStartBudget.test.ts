import { logger } from '@/ui/logger'
import { expect, it, vi } from 'vitest'
import { waitForSetupTokenStart, waitForSharedSetupTokenStart } from './setupTokenStartBudget'
const allowed = { state: 'allowed' as const, validForMs: 15000 }
it('does not apply legacy shared fail-open to a person-capacity refusal', async () => {
  await expect(waitForSharedSetupTokenStart({ request: async () => { throw new Error('CAPACITY_ACTOR_REQUIRED') }, notify: vi.fn(), signal: new AbortController().signal })).rejects.toThrow('CAPACITY_ACTOR_REQUIRED')
})
it('waits for admission and reuses the same logical start identity', async () => {
  const request = vi.fn().mockResolvedValueOnce({ state: 'wait', retryAfterMs: 30, preferredAccountIds: [] }).mockResolvedValue(allowed)
  const notify = vi.fn()
  expect(await waitForSetupTokenStart({ request, notify, signal: new AbortController().signal })).toBe(true)
  expect(request).toHaveBeenCalledTimes(2)
  expect(request.mock.calls[0][0]).toBe(request.mock.calls[1][0])
  expect(notify.mock.calls).toEqual([['start-budget']])
})
it('cancels waiting without requesting another permit', async () => {
  const controller = new AbortController()
  const request = vi.fn().mockResolvedValue({ state: 'wait', retryAfterMs: 600000, preferredAccountIds: [] })
  const result = waitForSetupTokenStart({ request, notify: () => controller.abort(), signal: controller.signal })
  expect(await result).toBe(false)
  expect(request).toHaveBeenCalledTimes(1)
})
it('never authorizes a start on server failure', async () => {
  await expect(waitForSetupTokenStart({ request: async () => { throw new Error('offline') }, notify: vi.fn(), signal: new AbortController().signal })).rejects.toThrow('offline')
})
it('refuses a permission that expired while its response was in transit', async () => {
  await expect(waitForSetupTokenStart({ request: async () => ({ ...allowed, validForMs: 0 }), notify: vi.fn(), signal: new AbortController().signal })).rejects.toThrow('START_EXPIRED')
})
it('does not dispatch after cancellation during an in-flight permission', async () => {
  const controller = new AbortController()
  expect(await waitForSetupTokenStart({ request: async () => { controller.abort(); return allowed }, notify: vi.fn(), signal: controller.signal })).toBe(false)
})
it('moves to an account with start budget left instead of waiting', async () => {
  const request = vi.fn().mockResolvedValue({ state: 'wait', retryAfterMs: 600000, preferredAccountIds: ['b'] })
  const notify = vi.fn(), moveToPreferred = vi.fn(async () => true)
  expect(await waitForSetupTokenStart({ request, notify, moveToPreferred, signal: new AbortController().signal })).toBe(false)
  expect(moveToPreferred).toHaveBeenCalledTimes(1)
  expect(request).toHaveBeenCalledTimes(1)
  expect(notify).not.toHaveBeenCalled()
})
it('waits when the move fails, and asks to move again on the next recheck', async () => {
  const request = vi.fn().mockResolvedValueOnce({ state: 'wait', retryAfterMs: 30, preferredAccountIds: ['b'] })
    .mockResolvedValueOnce({ state: 'wait', retryAfterMs: 30, preferredAccountIds: ['b'] }).mockResolvedValue(allowed)
  const notify = vi.fn(), moveToPreferred = vi.fn(async () => false)
  expect(await waitForSetupTokenStart({ request, notify, moveToPreferred, signal: new AbortController().signal })).toBe(true)
  expect(moveToPreferred).toHaveBeenCalledTimes(2)
  expect(notify).toHaveBeenCalledTimes(1)
})
it('does not ask to move when no account has start budget left', async () => {
  const request = vi.fn().mockResolvedValueOnce({ state: 'wait', retryAfterMs: 30, preferredAccountIds: [] }).mockResolvedValue(allowed)
  const moveToPreferred = vi.fn(async () => true)
  expect(await waitForSetupTokenStart({ request, notify: vi.fn(), moveToPreferred, signal: new AbortController().signal })).toBe(true)
  expect(moveToPreferred).not.toHaveBeenCalled()
})
// Saycode specs/shared-pc-start-budget — decision D1: only a wait Studio answers holds a shared-PC turn.
it('requires a positive shared-PC decision when policy cannot be determined', async () => {
  for (const request of [async () => { throw new Error('offline') }, async () => ({ ...allowed, validForMs: 0 })]) {
    await expect(waitForSharedSetupTokenStart({ request, notify: vi.fn(), signal: new AbortController().signal })).rejects.toThrow()
  }
})
it('does not run a shared-PC turn Studio kept answering wait for until the wait bound', async () => {
  const request = vi.fn().mockResolvedValue({ state: 'wait', retryAfterMs: 1, preferredAccountIds: [] })
  await expect(waitForSharedSetupTokenStart({ request, notify: vi.fn(), signal: new AbortController().signal })).rejects.toThrow('SETUP_TOKEN_START_WAIT_EXHAUSTED')
})
it('still holds a shared-PC turn on a wait Studio answers, and never runs it after cancellation', async () => {
  const request = vi.fn().mockResolvedValueOnce({ state: 'wait', retryAfterMs: 30, preferredAccountIds: [] }).mockResolvedValue(allowed)
  const notify = vi.fn()
  expect(await waitForSharedSetupTokenStart({ request, notify, signal: new AbortController().signal })).toBe(true)
  expect(notify).toHaveBeenCalledTimes(1)
  const controller = new AbortController()
  expect(await waitForSharedSetupTokenStart({ request: async () => { controller.abort(); throw new Error('offline') }, notify: vi.fn(), signal: controller.signal })).toBe(false)
})

it('bounds retries when no replacement is available and never authorizes the waiting input', async () => {
  const request = vi.fn(async () => ({ state:'wait' as const, retryAfterMs:1, preferredAccountIds:[] }))
  const notify = vi.fn(), moveToPreferred = vi.fn(async()=>false)
  await expect(waitForSetupTokenStart({request,notify,moveToPreferred,signal:new AbortController().signal})).rejects.toThrow('SETUP_TOKEN_START_WAIT_EXHAUSTED')
  expect(request).toHaveBeenCalledTimes(60)
  expect(notify).toHaveBeenCalledTimes(1)
  expect(moveToPreferred).not.toHaveBeenCalled()
})

it('moves off confirmed start exhaustion without admitting the old provider or using start budget', async () => {
 const request=vi.fn().mockRejectedValue(new Error('SETUP_TOKEN_START_ACCOUNT_EXHAUSTED'))
 const moveFromExhausted=vi.fn(async()=>true),moveToPreferred=vi.fn(),notify=vi.fn()
 expect(await waitForSetupTokenStart({request,moveFromExhausted,moveToPreferred,notify,signal:new AbortController().signal})).toBe(false)
 expect(moveFromExhausted).toHaveBeenCalledOnce();expect(moveToPreferred).not.toHaveBeenCalled();expect(request).toHaveBeenCalledOnce()
})
it.each(['SETUP_TOKEN_START_UNAVAILABLE','SETUP_TOKEN_START_ACCOUNT_EXHAUSTED'])('fails closed when %s cannot recover',async message=>{
 const moveFromExhausted=vi.fn(async()=>false)
 await expect(waitForSetupTokenStart({request:async()=>{throw new Error(message)},moveFromExhausted,notify:vi.fn(),signal:new AbortController().signal})).rejects.toThrow(message)
 expect(moveFromExhausted).toHaveBeenCalledTimes(message.endsWith('ACCOUNT_EXHAUSTED')?1:0)
})

// Saycode #saycode-chat-issue 2026-12-04: Studio issued the permit, but a slow PC's runner answered after the CLI gave up,
// and the turn failed. Studio replays an issued permit for the same request, so asking again spends no second start.
it('asks again with the same request identity when nobody answered the start check', async () => {
  const request = vi.fn().mockRejectedValueOnce(new Error('SETUP_TOKEN_START_STUDIO_TIMEOUT')).mockResolvedValue(allowed)
  expect(await waitForSetupTokenStart({ request, notify: vi.fn(), signal: new AbortController().signal })).toBe(true)
  expect(request).toHaveBeenCalledTimes(2)
  expect(request.mock.calls[1][0]).toBe(request.mock.calls[0][0])
})
it('asks again for a permit that expired in transit', async () => {
  const request = vi.fn().mockResolvedValueOnce({ ...allowed, validForMs: 0 }).mockResolvedValue(allowed)
  expect(await waitForSetupTokenStart({ request, notify: vi.fn(), signal: new AbortController().signal })).toBe(true)
  expect(request).toHaveBeenCalledTimes(2)
})
it('stops asking again after a bounded number of unanswered start checks', async () => {
  for (const code of ['SETUP_TOKEN_START_DAEMON_UNREACHABLE', 'SETUP_TOKEN_START_STUDIO_TIMEOUT', 'SETUP_TOKEN_START_STUDIO_UNREACHABLE', 'SETUP_TOKEN_START_STUDIO_FAILED']) {
    const request = vi.fn().mockRejectedValue(new Error(code))
    await expect(waitForSetupTokenStart({ request, notify: vi.fn(), signal: new AbortController().signal })).rejects.toThrow(code)
    expect(request).toHaveBeenCalledTimes(3)
  }
})
it('reports the unanswered start, not a refusal, when Studio no longer replays the permit', async () => {
  // Studio replays an issued permit for 15 s; a re-ask after a 20 s unanswered daemon call comes back expired.
  const request = vi.fn().mockRejectedValueOnce(new Error('SETUP_TOKEN_START_DAEMON_UNREACHABLE')).mockRejectedValue(new Error('SETUP_TOKEN_START_REPLAY_EXPIRED'))
  await expect(waitForSetupTokenStart({ request, notify: vi.fn(), signal: new AbortController().signal })).rejects.toThrow('SETUP_TOKEN_START_DAEMON_UNREACHABLE')
  expect(request).toHaveBeenCalledTimes(2)
  const alone = vi.fn().mockRejectedValue(new Error('SETUP_TOKEN_START_REPLAY_EXPIRED'))
  await expect(waitForSetupTokenStart({ request: alone, notify: vi.fn(), signal: new AbortController().signal })).rejects.toThrow('SETUP_TOKEN_START_EXPIRED')
  expect(alone).toHaveBeenCalledTimes(1)
})
it('does not ask again after an answered refusal', async () => {
  const request = vi.fn().mockRejectedValue(new Error('SETUP_TOKEN_START_UNAVAILABLE'))
  await expect(waitForSetupTokenStart({ request, notify: vi.fn(), signal: new AbortController().signal })).rejects.toThrow('SETUP_TOKEN_START_UNAVAILABLE')
  expect(request).toHaveBeenCalledTimes(1)
})
it('does not ask again once the turn is cancelled during the pause', async () => {
  const controller = new AbortController()
  const request = vi.fn(async () => { setTimeout(() => controller.abort(), 0); throw new Error('SETUP_TOKEN_START_STUDIO_TIMEOUT') })
  expect(await waitForSetupTokenStart({ request, notify: vi.fn(), signal: controller.signal })).toBe(false)
  expect(request).toHaveBeenCalledTimes(1)
})

it('records admission budget wait separately from request time without request data', async () => {
  const debug = vi.spyOn(logger, 'debug').mockImplementation(() => {})
  try {
    const request = vi.fn().mockResolvedValueOnce({ state: 'wait', retryAfterMs: 12, preferredAccountIds: ['상담-계정-private'] }).mockResolvedValue(allowed)
    expect(await waitForSetupTokenStart({ requestId: 'private-input', request, notify: vi.fn(), signal: new AbortController().signal })).toBe(true)
    const lines = debug.mock.calls.map(c => String(c[0])).filter(s => s.startsWith('[timing] setup-token-admission '))
    expect(lines).toHaveLength(3)
    expect(lines[0]).toContain('step=start result=wait retryAfterMs=12')
    expect(lines[1]).toMatch(/step=pause reason=account plannedMs=12 result=done elapsedMs=\d+/)
    expect(lines[2]).toContain('step=start result=allowed')
    expect(lines.join(' ')).not.toContain('private')
  } finally { debug.mockRestore() }
})

it('does not claim a frequency limit for an unavailable account or an ambiguous 30s wait', async () => {
  for (const [retryAfterMs, preferredAccountIds] of [[30000, []], [45000, ['a']]] as const) {
    const controller = new AbortController()
    const notify = vi.fn(() => controller.abort())
    await waitForSetupTokenStart({ request: async () => ({ state: 'wait', retryAfterMs, preferredAccountIds: [...preferredAccountIds] }), notify, signal: controller.signal })
    expect(notify).toHaveBeenCalledWith('account')
  }
})

// Saycode specs/org-revoked-personal-continuation — with nothing assigned Studio answers a wait that never ends.
it('ends the wait once no organization account is left, asking again on every recheck', async () => {
  const request = vi.fn().mockResolvedValue({ state: 'wait', retryAfterMs: 30, preferredAccountIds: [] })
  const notify = vi.fn(), moveFromRevoked = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true)
  expect(await waitForSetupTokenStart({ request, notify, moveFromRevoked, signal: new AbortController().signal })).toBe(false)
  expect(moveFromRevoked).toHaveBeenCalledTimes(2)
  expect(request).toHaveBeenCalledTimes(2)
  expect(notify).toHaveBeenCalledTimes(1)
})
it('announces no wait when the first answer already finds no organization account left', async () => {
  const request = vi.fn().mockResolvedValue({ state: 'wait', retryAfterMs: 30_000, preferredAccountIds: [] }), notify = vi.fn()
  expect(await waitForSetupTokenStart({ request, notify, moveFromRevoked: async () => true, signal: new AbortController().signal })).toBe(false)
  expect(notify).not.toHaveBeenCalled()
})
it('does not ask about a revoked account while another assigned one can take the start', async () => {
  const request = vi.fn().mockResolvedValueOnce({ state: 'wait', retryAfterMs: 30, preferredAccountIds: ['b'] }).mockResolvedValue(allowed)
  const moveFromRevoked = vi.fn(async () => true)
  expect(await waitForSetupTokenStart({ request, notify: vi.fn(), moveToPreferred: async () => false, moveFromRevoked, signal: new AbortController().signal })).toBe(true)
  expect(moveFromRevoked).not.toHaveBeenCalled()
})
it('ends the start with the reason the conversation may not go on without an organization account', async () => {
  const request = vi.fn().mockResolvedValue({ state: 'wait', retryAfterMs: 30_000, preferredAccountIds: [] })
  await expect(waitForSetupTokenStart({ request, notify: vi.fn(), moveFromRevoked: async () => { throw new Error('PERSONAL_NOT_ALLOWED') }, signal: new AbortController().signal })).rejects.toThrow('PERSONAL_NOT_ALLOWED')
  expect(request).toHaveBeenCalledTimes(1)
})

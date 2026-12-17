import { logger } from '@/ui/logger'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSetupTokenCapacityRuntime } from './setupTokenUserCapacity'

/** aplus-dev-studio specs/setup-token-turn-admission: the CLI asks `turn` first and keeps the journal's input ownership. */
const directories: string[] = []
afterEach(async () => { for (const path of directories.splice(0)) await rm(path, { recursive: true, force: true }) })
async function directory() { const dir = await mkdtemp(join(tmpdir(), 'capacity-turn-')); directories.push(dir); return dir }
const actor = { companyId: 'co', machineId: 'pc', sessionId: 's', requestId: 'r', contentHash: 'a'.repeat(64), proof: 'signed.proof' }
type Reply = Record<string, unknown> & { state: string }
const attempting = (seq = 1): Reply => ({ state: 'attempting', validForMs: 15_000, seq })
/** The old flow's answers, for whatever is not `turn`. */
const legacy = (operation: string, extra?: Record<string, unknown>): Reply => operation === 'reserve'
  ? { state: 'reserved', managedAccountId: 'a', credentialGeneration: 1, epoch: 1, validForMs: 15000 }
  : { state: operation === 'claim' ? 'claimed' : operation === 'finish' ? 'finished' : String(extra?.deliveryState) }
async function journal(dir: string) {
  const name = (await readdir(dir)).find(name => /^[a-f0-9]{64}\.json$/.test(name))!
  return JSON.parse(await readFile(join(dir, name), 'utf8')) as { phase: string; seq: number; runtimeId: string }
}
function runtime(dir: string, turnReplies: Array<Reply | Error>, options: { moveFromExhausted?: () => Promise<boolean>; move?: () => Promise<boolean> } = {}) {
  const journals: Array<{ phase: string; seq: number }> = []
  const request = vi.fn(async (operation: string, _actor: unknown, _runtime: string, extra?: Record<string, unknown>) => {
    if (operation !== 'turn') return legacy(operation, extra)
    journals.push(await journal(dir))
    const reply = turnReplies.shift()
    if (!reply) throw new Error('unexpected turn')
    if (reply instanceof Error) throw reply
    return reply
  })
  const notify = vi.fn()
  const wait = vi.fn(async (_milliseconds: number, _signal: AbortSignal) => {})
  const moveFromExhausted = vi.fn(options.moveFromExhausted ?? (async () => false))
  const move = vi.fn(options.move ?? (async () => false))
  const capacity = createSetupTokenCapacityRuntime({ directory: dir, request, notify, move, wait, turn: { moveFromExhausted } })
  const operations = () => request.mock.calls.map(call => call[0])
  const turns = () => request.mock.calls.filter(call => call[0] === 'turn').map(call => call[3])
  return { capacity, request, notify, wait, move, moveFromExhausted, journals, operations, turns }
}
const signal = () => new AbortController().signal

describe('capacity turn', () => {
  it('admits after exactly one request, owning the input in the journal before it is sent', async () => {
    const dir = await directory()
    const { capacity, operations, turns, journals } = runtime(dir, [attempting()])
    expect(await capacity.admit(actor, signal())).toEqual({ state: 'admitted' })
    expect(operations()).toEqual(['turn'])
    const entry = await journal(dir)
    expect(turns()).toEqual([{ legacyRequestId: entry.runtimeId, seq: 1, attempt: 0 }])
    // Claimed with its seq before the request left: a crash from here on can never run the input again.
    expect(journals).toEqual([expect.objectContaining({ phase: 'claiming', seq: 1 })])
    expect(entry).toMatchObject({ phase: 'attempting', seq: 1 })
    // The run's later reports follow the usual lifecycle.
    capacity.providerStarted()
    await capacity.result({ type: 'result', subtype: 'success', result: 'done' }, false)
    expect(operations()).toEqual(['turn', 'delivery', 'finish'])
    expect(await journal(dir)).toMatchObject({ phase: 'finished', seq: 3 })
  })

  it('runs the old flow with the same runtime and attempt when the policy is required', async () => {
    const dir = await directory()
    const { capacity, request, operations } = runtime(dir, [{ state: 'required' }])
    const phases: string[] = []
    request.mockImplementation(async (operation, _actor, _runtime, extra) => {
      phases.push((await journal(dir)).phase)
      return operation === 'turn' ? { state: 'required' } : legacy(operation, extra)
    })
    expect(await capacity.admit(actor, signal())).toEqual({ state: 'admitted' })
    expect(operations()).toEqual(['turn', 'reserve', 'claim', 'delivery'])
    expect(phases.slice(0, 2)).toEqual(['claiming', 'waiting'])
    expect(new Set(request.mock.calls.map(call => call[2])).size).toBe(1)
    expect(request.mock.calls.map(call => call[3]?.attempt)).toEqual([0, 0, 0, 0])
  })

  it.each([
    ['a Studio without turn', { state: 'unsupported' }],
    ['a daemon without turn', new Error('CAPACITY_DAEMON_HTTP_400')],
    ['an answer this CLI cannot read', { state: 'something-new' }],
  ])('runs the old flow for %s and does not ask again in this process', async (_name, reply) => {
    const { capacity, operations } = runtime(await directory(), [reply as Reply | Error])
    expect(await capacity.admit(actor, signal())).toEqual({ state: 'admitted' })
    await capacity.result({ type: 'result', subtype: 'success' }, false)
    expect(await capacity.admit({ ...actor, requestId: 'next' }, signal())).toEqual({ state: 'admitted' })
    expect(operations().filter(operation => operation === 'turn')).toHaveLength(1)
    expect(operations().filter(operation => operation === 'reserve')).toHaveLength(2)
  })

  it('runs the old flow for a session the daemon keeps on it, asking turn again next time', async () => {
    const { capacity, operations } = runtime(await directory(), [{ state: 'inapplicable' }, attempting()])
    expect(await capacity.admit(actor, signal())).toEqual({ state: 'admitted' })
    await capacity.result({ type: 'result', subtype: 'success' }, false)
    expect(await capacity.admit({ ...actor, requestId: 'next' }, signal())).toEqual({ state: 'admitted' })
    expect(operations()).toEqual(['turn', 'reserve', 'claim', 'delivery', 'delivery', 'finish', 'turn'])
  })

  it('waits out a start wait and asks again with the same body', async () => {
    const dir = await directory()
    const { capacity, notify, wait, turns, journals } = runtime(dir, [
      { state: 'start_wait', retryAfterMs: 45_000, preferredAccountIds: [] }, { state: 'start_wait', retryAfterMs: 30_000, preferredAccountIds: [] }, attempting()])
    expect(await capacity.admit(actor, signal())).toEqual({ state: 'admitted' })
    expect(turns()).toHaveLength(3)
    expect(new Set(turns().map(body => JSON.stringify(body))).size).toBe(1)
    expect(journals.map(entry => entry.seq)).toEqual([1, 1, 1])
    expect(notify.mock.calls).toEqual([['start-budget'], ['account']])
    expect(wait.mock.calls.map(call => call[0])).toEqual([30_000, 30_000])
  })

  it('moves to an account with start budget left, leaving the input waiting for the next provider', async () => {
    const dir = await directory()
    const { capacity, move, operations } = runtime(dir, [{ state: 'start_wait', retryAfterMs: 30_000, preferredAccountIds: ['b'] }], { move: async () => true })
    expect(await capacity.admit(actor, signal())).toEqual({ state: 'moved' })
    expect(move).toHaveBeenCalledOnce()
    expect(operations()).toEqual(['turn'])
    expect(await journal(dir)).toMatchObject({ phase: 'waiting' })
  })

  it('moves off an exhausted account as a start refusal does, or fails the turn when it cannot', async () => {
    const exhausted = { state: 'refused', stage: 'start', error: 'START_ACCOUNT_EXHAUSTED', status: 409 }
    const dir = await directory()
    const moved = runtime(dir, [exhausted], { moveFromExhausted: async () => true })
    expect(await moved.capacity.admit(actor, signal())).toEqual({ state: 'moved' })
    expect(moved.moveFromExhausted).toHaveBeenCalledOnce()
    expect(await journal(dir)).toMatchObject({ phase: 'waiting' })
    const stuck = runtime(await directory(), [exhausted])
    await expect(stuck.capacity.admit(actor, signal())).rejects.toThrow('SETUP_TOKEN_START_ACCOUNT_EXHAUSTED')
    expect(stuck.operations()).toEqual(['turn'])
  })

  it.each([
    [{ stage: 'start', error: 'CAPACITY_ACTOR_REQUIRED', status: 409 }, 'CAPACITY_ACTOR_REQUIRED'],
    [{ stage: 'start', error: 'START_EXPIRED', status: 409 }, 'SETUP_TOKEN_START_EXPIRED'],
    [{ stage: 'start', error: 'BINDING_FORBIDDEN', status: 403 }, 'SETUP_TOKEN_START_UNAVAILABLE'],
    [{ stage: 'actor', error: 'CAPACITY_ACTOR_FORBIDDEN', status: 403 }, 'CAPACITY_ACTOR_FORBIDDEN'],
    [{ stage: 'actor', error: 'MACHINE_FORBIDDEN', status: 403 }, 'CAPACITY_HTTP_403'],
    [{ stage: 'observe', error: 'CAPACITY_ACCOUNT_UNUSABLE', status: 409 }, 'CAPACITY_ACCOUNT_UNUSABLE'],
  ])('fails the turn on a refusal as the step that refused it would (%j)', async (refusal, code) => {
    const dir = await directory()
    const { capacity, operations } = runtime(dir, [{ state: 'refused', ...refusal }])
    await expect(capacity.admit(actor, signal())).rejects.toThrow(code)
    // A refusal rolled the whole turn back: nothing is left to report lost.
    expect(operations()).toEqual(['turn'])
    expect(await journal(dir)).toMatchObject({ phase: 'waiting' })
  })

  it('asks again with the identical body when no answer came back, accepting the replay', async () => {
    const { capacity, wait, turns, operations } = runtime(await directory(), [
      new Error('CAPACITY_STUDIO_TIMEOUT'), { state: 'refused', stage: 'start', error: 'CAPACITY_UNAVAILABLE', status: 503 }, new Error('CAPACITY_HTTP_502'),
      { ...attempting(), replayed: true }])
    expect(await capacity.admit(actor, signal())).toEqual({ state: 'admitted' })
    expect(operations()).toEqual(['turn', 'turn', 'turn', 'turn'])
    expect(new Set(turns().map(body => JSON.stringify(body))).size).toBe(1)
    expect(wait.mock.calls.map(call => call[0])).toEqual([3000, 3000, 3000])
  })

  it('reports the input lost when Studio never answers and never runs it', async () => {
    const dir = await directory()
    const unanswered = new Error('CAPACITY_STUDIO_UNREACHABLE')
    const { capacity, operations } = runtime(dir, [unanswered, unanswered, unanswered, unanswered])
    await expect(capacity.admit(actor, signal())).rejects.toThrow('CAPACITY_STUDIO_UNREACHABLE')
    expect(operations()).toEqual(['turn', 'turn', 'turn', 'turn', 'lost'])
    expect(await journal(dir)).toMatchObject({ phase: 'claiming' })
  })

  it('treats a refusal after an unanswered request as an unknown outcome', async () => {
    const { capacity, operations } = runtime(await directory(), [new Error('CAPACITY_STUDIO_TIMEOUT'), { state: 'refused', stage: 'start', error: 'CAPACITY_ACTOR_REQUIRED', status: 409 }])
    await expect(capacity.admit(actor, signal())).rejects.toThrow('CAPACITY_ACTOR_REQUIRED')
    expect(operations()).toEqual(['turn', 'turn', 'lost'])
  })

  it.each([
    ['a required policy', { state: 'required' }],
    ['a session the daemon keeps on the old flow', { state: 'inapplicable' }],
    ['a Studio without turn', { state: 'unsupported' }],
    ['an answer this CLI cannot read', { state: 'something-new' }],
  ])('reports the input lost instead of running the old flow on %s after an unanswered request', async (_name, reply) => {
    const dir = await directory()
    const { capacity, operations } = runtime(dir, [new Error('CAPACITY_STUDIO_TIMEOUT'), reply])
    await expect(capacity.admit(actor, signal())).rejects.toThrow('CAPACITY_STUDIO_TIMEOUT')
    expect(operations()).toEqual(['turn', 'turn', 'lost'])
    expect(await journal(dir)).toMatchObject({ phase: 'claiming' })
  })

  it.each([
    ['an execution the replay does not match', { state: 'refused', stage: 'observe', error: 'CAPACITY_OBSERVATION_CONFLICT', status: 409 }, 'CAPACITY_OBSERVATION_CONFLICT'],
    ['an answer the daemon could not read', { state: 'invalid' }, 'CAPACITY_TURN_INVALID_RESPONSE'],
    ['an answer for another seq', attempting(7), 'CAPACITY_TURN_INVALID_RESPONSE'],
  ])('reports the input lost on %s', async (_name, reply, code) => {
    const { capacity, operations } = runtime(await directory(), [reply])
    await expect(capacity.admit(actor, signal())).rejects.toThrow(code)
    expect(operations()).toEqual(['turn', 'lost'])
  })

  it('asks again when the permit expired on the way back, and admits on the replay', async () => {
    const { capacity, turns } = runtime(await directory(), [{ state: 'attempting', validForMs: 1, seq: 1 }, { ...attempting(), replayed: true }])
    const now = vi.spyOn(performance, 'now')
    let clock = 0
    now.mockImplementation(() => (clock += 5))
    try { expect(await capacity.admit(actor, signal())).toEqual({ state: 'admitted' }) } finally { now.mockRestore() }
    expect(turns()).toHaveLength(2)
    expect(new Set(turns().map(body => JSON.stringify(body))).size).toBe(1)
  })

  it('leaves a turn that crashed after its journal write to recovery, as a crashed claim', async () => {
    const dir = await directory()
    const crashed = runtime(dir, [])
    crashed.request.mockImplementation(async operation => operation === 'turn' ? new Promise<Reply>(() => {}) : legacy(operation))
    void crashed.capacity.admit(actor, signal())
    await vi.waitFor(() => expect(crashed.operations()).toEqual(['turn']))
    const restarted = runtime(dir, [attempting()])
    await expect(restarted.capacity.admit(actor, signal())).rejects.toThrow('CAPACITY_DELIVERY_UNKNOWN')
    expect(restarted.operations()).toEqual(['lost', 'recover'])
  })

  it('does not report a turn lost that waited and was cancelled before asking again', async () => {
    const cancelled = new AbortController()
    const { capacity, wait, operations } = runtime(await directory(), [{ state: 'start_wait', retryAfterMs: 30_000, preferredAccountIds: [] }])
    wait.mockImplementation(async () => { cancelled.abort(); throw cancelled.signal.reason })
    await expect(capacity.admit(actor, cancelled.signal)).rejects.toThrow()
    expect(operations()).toEqual(['turn'])
  })

  it('logs each turn outcome without naming the request', async () => {
    const debug = vi.spyOn(logger, 'debug').mockImplementation(() => {})
    try {
      const { capacity } = runtime(await directory(), [{ state: 'start_wait', retryAfterMs: 30_000, preferredAccountIds: [] }, attempting()])
      await capacity.admit(actor, signal())
      const refused = runtime(await directory(), [{ state: 'refused', stage: 'start', error: 'START_ACCOUNT_EXHAUSTED', status: 409 }])
      await refused.capacity.admit(actor, signal()).catch(() => {})
      const required = runtime(await directory(), [{ state: 'required' }])
      await required.capacity.admit(actor, signal())
      const unsupported = runtime(await directory(), [{ state: 'unsupported' }])
      await unsupported.capacity.admit(actor, signal())
      const lines = debug.mock.calls.map(c => String(c[0])).filter(s => s.includes('step=turn'))
      expect(lines).toEqual([
        expect.stringMatching(/step=turn result=start_wait retryAfterMs=30000 elapsedMs=\d+$/),
        expect.stringMatching(/step=turn result=attempting elapsedMs=\d+$/),
        expect.stringMatching(/step=turn result=error code=START_ACCOUNT_EXHAUSTED elapsedMs=\d+$/),
        expect.stringMatching(/step=turn result=required elapsedMs=\d+$/),
        expect.stringMatching(/step=turn result=unsupported elapsedMs=\d+$/),
      ])
      expect(lines.join(' ')).not.toMatch(/signed\.proof|\bco\b|\bpc\b/)
    } finally { debug.mockRestore() }
  })
})

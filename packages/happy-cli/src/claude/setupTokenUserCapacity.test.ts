import { logger } from '@/ui/logger'
import { mkdir, mkdtemp, rm, readdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { createSetupTokenCapacityRuntime } from './setupTokenUserCapacity'
const directories: string[] = []
afterEach(async () => { for (const path of directories.splice(0)) await rm(path, { recursive: true, force: true }) })
const actor = { companyId: 'co', machineId: 'pc', sessionId: 's', requestId: 'r', contentHash: 'a'.repeat(64), proof: 'signed.proof' }
it('continues a known failed result under the original actor and a distinct attempt, without reopening an uncertain delivery', async () => {
  const request = vi.fn(async (operation: string, _actor: unknown, _runtime: string, extra?: Record<string, unknown>) => operation === 'reserve'
    ? { state: 'reserved', managedAccountId: 'a', credentialGeneration: 1, epoch: 1, validForMs: 15000 }
    : { state: operation === 'claim' ? 'claimed' : operation === 'finish' ? 'finished' : String(extra?.deliveryState) })
  const runtime = createSetupTokenCapacityRuntime({ directory: await directory(), request, notify: () => {}, move: async () => false })
  await runtime.admit(actor, new AbortController().signal)
  await expect(runtime.retry(actor)).rejects.toThrow('CAPACITY_RETRY_UNCONFIRMED')
  await runtime.result({ type: 'result', subtype: 'error_during_execution', is_error: true }, false)
  await runtime.retry(actor)
  expect(await runtime.admit(actor, new AbortController().signal)).toEqual({ state: 'admitted' })
  expect(request.mock.calls.filter(call => call[0] === 'claim').map(call => call[3]?.attempt)).toEqual([0, 1])
})
async function directory() { const dir = await mkdtemp(join(tmpdir(), 'capacity-runtime-')); directories.push(dir); return dir }
it('refuses an unacknowledged claim instead of treating any JSON response as permission', async () => {
  const request = vi.fn(async (operation: string) => operation === 'reserve' ? { state: 'reserved', managedAccountId: 'a', credentialGeneration: 1, epoch: 1, validForMs: 15000 } : { state: 'wait' })
  const runtime = createSetupTokenCapacityRuntime({ directory: await directory(), request, notify: () => {}, move: async () => false })
  await expect(runtime.admit(actor, new AbortController().signal)).rejects.toThrow('CAPACITY_CLAIM_UNCONFIRMED')
  expect(request.mock.calls.map(call => call[0])).toEqual(['reserve', 'claim', 'lost'])
})
it('claims before dispatch, preserves the input identity through waiting and cancels unstarted work', async () => {
  const operations: string[] = []
  const request = vi.fn(async (operation: string) => { operations.push(operation); return operation === 'reserve' ? { state: 'reserved', managedAccountId: 'a', credentialGeneration: 1, epoch: 1, validForMs: 15000 } : { state: operation === 'claim' ? 'claimed' : 'attempting' } })
  const runtime = createSetupTokenCapacityRuntime({ directory: await directory(), request, notify: () => {}, move: async () => false })
  expect(await runtime.admit(actor, new AbortController().signal)).toEqual({ state: 'admitted' })
  expect(operations).toEqual(['reserve', 'claim', 'delivery'])
  const aborted = new AbortController(); aborted.abort()
  await expect(runtime.admit({ ...actor, requestId: 'cancelled' }, aborted.signal)).rejects.toThrow()
  expect(operations).toEqual(['reserve', 'claim', 'delivery'])
})
it('never redispatches after a lost claim response and restores a durably cached result without another claim', async () => {
  const dir = await directory()
  const request = vi.fn(async (operation: string) => {
    if (operation === 'reserve') return { state: 'reserved', managedAccountId: 'a', credentialGeneration: 1, epoch: 1, validForMs: 15000 }
    if (operation === 'claim') throw new Error('lost response')
    return { state: 'delivery_unknown' }
  })
  const deps = { directory: dir, request, notify: () => {}, move: async () => false }
  await expect(createSetupTokenCapacityRuntime(deps).admit(actor, new AbortController().signal)).rejects.toThrow('lost response')
  request.mockClear()
  await expect(createSetupTokenCapacityRuntime(deps).admit(actor, new AbortController().signal)).rejects.toThrow('CAPACITY_DELIVERY_UNKNOWN')
  expect(request.mock.calls.map(call => call[0])).toEqual(['lost', 'recover'])
  const fresh = { ...actor, requestId: 'finished' }
  request.mockImplementation(async operation => operation === 'reserve' ? { state: 'reserved', managedAccountId: 'a', credentialGeneration: 1, epoch: 1, validForMs: 15000 } : { state: operation === 'claim' ? 'claimed' : operation === 'finish' ? 'finished' : 'attempting' })
  const runtime = createSetupTokenCapacityRuntime(deps)
  await runtime.admit(fresh, new AbortController().signal)
  const result = { type: 'result', subtype: 'success', result: 'cached answer' }
  await runtime.result(result, true)
  request.mockClear()
  expect(await createSetupTokenCapacityRuntime(deps).admit(fresh, new AbortController().signal)).toEqual({ state: 'result', result })
  expect(request.mock.calls.every(call => call[0] === 'lost')).toBe(true)
})
it('does not release provider background work on result and releases it on authoritative provider exit', async () => {
  const operations: string[] = []
  const runtime = createSetupTokenCapacityRuntime({ directory: await directory(), notify: () => {}, move: async () => false,
    request: async operation => { operations.push(operation); return operation === 'reserve' ? { state: 'reserved', managedAccountId: 'a', credentialGeneration: 1, epoch: 1, validForMs: 15000 } : { state: operation === 'claim' ? 'claimed' : operation === 'finish' ? 'finished' : 'attempting' } } })
  await runtime.admit(actor, new AbortController().signal)
  await runtime.result({ result: 'done' }, true)
  expect(operations).not.toContain('finish')
  await runtime.providerStopped(true)
  expect(operations.at(-1)).toBe('finish')
})
it('settles a claim the server never recorded so later inputs in the session run, without redelivering that input', async () => {
  const dir = await directory()
  const request = vi.fn(async (operation: string) => {
    if (operation === 'reserve') return { state: 'off' }
    if (operation === 'observe') throw new Error('CAPACITY_ASSIGNMENT_CHANGED')
    if (operation === 'lost') throw new Error('CAPACITY_NOT_FOUND')
    return { state: 'delivery_unknown' }
  })
  const deps = { directory: dir, request, notify: () => {}, move: async () => false }
  const runtime = createSetupTokenCapacityRuntime(deps)
  await runtime.admit(actor, new AbortController().signal)
  await expect(runtime.observe(actor, new AbortController().signal)).rejects.toThrow('CAPACITY_ASSIGNMENT_CHANGED')
  const next = { ...actor, requestId: 'next' }
  expect(await createSetupTokenCapacityRuntime(deps).admit(next, new AbortController().signal)).toMatchObject({ state: 'off' })
  request.mockClear()
  expect(await createSetupTokenCapacityRuntime(deps).admit({ ...actor, requestId: 'later' }, new AbortController().signal)).toMatchObject({ state: 'off' })
  expect(request.mock.calls.map(call => call[0])).not.toContain('lost')
  await expect(createSetupTokenCapacityRuntime(deps).admit(actor, new AbortController().signal)).rejects.toThrow('CAPACITY_DELIVERY_UNKNOWN')
})
it('keeps reconciling an unconfirmed claim while the server cannot answer for it', async () => {
  const dir = await directory()
  const request = vi.fn(async (operation: string) => {
    if (operation === 'reserve') return { state: 'off' }
    if (operation === 'observe' || operation === 'lost') throw new Error('CAPACITY_UNAVAILABLE')
    return { state: 'cancelled' }
  })
  const deps = { directory: dir, request, notify: () => {}, move: async () => false }
  const runtime = createSetupTokenCapacityRuntime(deps)
  await runtime.admit(actor, new AbortController().signal)
  await expect(runtime.observe(actor, new AbortController().signal)).rejects.toThrow('CAPACITY_UNAVAILABLE')
  await expect(createSetupTokenCapacityRuntime(deps).admit({ ...actor, requestId: 'next' }, new AbortController().signal)).rejects.toThrow('CAPACITY_UNAVAILABLE')
  request.mockClear()
  await expect(createSetupTokenCapacityRuntime(deps).admit({ ...actor, requestId: 'later' }, new AbortController().signal)).rejects.toThrow('CAPACITY_UNAVAILABLE')
  expect(request.mock.calls.map(call => call[0])).toContain('lost')
})
it('restores a result cached just before a journal crash without submitting the input again', async () => {
  const dir = await directory()
  const request = vi.fn(async (operation: string, _actor: unknown, _runtime: string, extra?: Record<string, unknown>) => operation === 'reserve'
    ? { state: 'reserved', managedAccountId: 'a', credentialGeneration: 1, epoch: 1, validForMs: 15000 }
    : { state: operation === 'claim' ? 'claimed' : operation === 'finish' ? 'finished' : String(extra?.deliveryState) })
  const deps = { directory: dir, request, notify: () => {}, move: async () => false }
  const runtime = createSetupTokenCapacityRuntime(deps)
  await runtime.admit(actor, new AbortController().signal)
  await runtime.result({ type: 'result', subtype: 'success', result: 'durable answer' }, false)
  const name = (await readdir(dir)).find(name => /^[a-f0-9]{64}\.json$/.test(name))!
  const entry = JSON.parse(await readFile(join(dir, name), 'utf8'))
  entry.phase = 'attempting'; delete entry.result
  await writeFile(join(dir, name), JSON.stringify(entry))
  request.mockClear()
  expect(await createSetupTokenCapacityRuntime(deps).admit(actor, new AbortController().signal)).toMatchObject({ state: 'result', result: { result: 'durable answer' } })
  expect(request.mock.calls.every(call => call[0] === 'lost')).toBe(true)
})
// A daemon restart failed one heartbeat; every later report of the run failed with it and the seat was never released.
it('sends later reports of a run after one of its reports failed, and releases the run', async () => {
  let heartbeatFailed = false
  const request = vi.fn(async (operation: string, _actor: unknown, _runtime: string, extra?: Record<string, unknown>) => {
    if (operation === 'reserve') return { state: 'reserved', managedAccountId: 'a', credentialGeneration: 1, epoch: 1, validForMs: 15000 }
    if (operation === 'heartbeat' && !heartbeatFailed) { heartbeatFailed = true; throw new Error('CAPACITY_UNAVAILABLE') }
    return { state: operation === 'claim' ? 'claimed' : operation === 'finish' ? 'finished' : String(extra?.deliveryState ?? operation) }
  })
  const runtime = createSetupTokenCapacityRuntime({ directory: await directory(), request, notify: () => {}, move: async () => false })
  await runtime.admit(actor, new AbortController().signal)
  await expect(runtime.heartbeat()).rejects.toThrow('CAPACITY_UNAVAILABLE')
  await runtime.heartbeat()
  await runtime.providerStopped(true)
  expect(request.mock.calls.map(call => call[0])).toEqual(['reserve', 'claim', 'delivery', 'heartbeat', 'heartbeat', 'finish'])
  expect(runtime.hasActive()).toBe(false)
})
// A journal write that failed once (full disk, permission, fsync) failed every later write of the run, so it never reported finish.
it('writes the journal again after one of its writes failed, and releases the run', async () => {
  const dir = await directory()
  const request = vi.fn(async (operation: string, _actor: unknown, _runtime: string, extra?: Record<string, unknown>) => operation === 'reserve'
    ? { state: 'reserved', managedAccountId: 'a', credentialGeneration: 1, epoch: 1, validForMs: 15000 }
    : { state: operation === 'claim' ? 'claimed' : operation === 'finish' ? 'finished' : String(extra?.deliveryState) })
  const runtime = createSetupTokenCapacityRuntime({ directory: dir, request, notify: () => {}, move: async () => false })
  await runtime.admit(actor, new AbortController().signal)
  // A directory in place of the journal file makes the next journal write fail.
  const journal = join(dir, (await readdir(dir)).find(name => /^[a-f0-9]{64}\.json$/.test(name))!)
  await rm(journal); await mkdir(journal)
  await expect(runtime.result({ type: 'result', subtype: 'success', result: 'done' }, true)).rejects.toThrow()
  await rm(journal, { recursive: true })
  await runtime.idle()
  expect(request.mock.calls.map(call => call[0])).toEqual(['reserve', 'claim', 'delivery', 'finish'])
  expect(runtime.hasActive()).toBe(false)
  expect(JSON.parse(await readFile(journal, 'utf8'))).toMatchObject({ phase: 'finished' })
})
// A heartbeat report that failed once (dropped connection, journal write) failed every later report, so finish never left.
it('still reports finish after one heartbeat report failed, and releases the run', async () => {
  let heartbeats = 0
  const request = vi.fn(async (operation: string, _actor: unknown, _runtime: string, extra?: Record<string, unknown>) => {
    if (operation === 'heartbeat' && heartbeats++ === 0) throw new Error('ECONNRESET')
    return operation === 'reserve'
      ? { state: 'reserved', managedAccountId: 'a', credentialGeneration: 1, epoch: 1, validForMs: 15000 }
      : { state: operation === 'claim' ? 'claimed' : operation === 'finish' ? 'finished' : String(extra?.deliveryState ?? operation) }
  })
  const runtime = createSetupTokenCapacityRuntime({ directory: await directory(), request, notify: () => {}, move: async () => false })
  await runtime.admit(actor, new AbortController().signal)
  await expect(runtime.heartbeat()).rejects.toThrow('ECONNRESET')
  await runtime.result({ type: 'result', subtype: 'success', result: 'done' }, false)
  expect(request.mock.calls.map(call => call[0])).toEqual(['reserve', 'claim', 'delivery', 'heartbeat', 'delivery', 'finish'])
  expect(runtime.hasActive()).toBe(false)
})
it('waits out a daemon that is still being replaced after an update instead of refusing the input', async () => {
  // ryan 2026-11-16: an update rewrote the bundle, so new session processes asked a pre-.401 daemon (still waiting
  // for a quiet moment to hand off) for a route it never had; every input failed with CAPACITY_DAEMON_HTTP_404.
  const failures = ['CAPACITY_DAEMON_HTTP_404', 'CAPACITY_DAEMON_UNREACHABLE']
  const request = vi.fn(async (operation: string) => {
    if (operation === 'reserve' && failures.length) throw new Error(failures.shift())
    return operation === 'reserve' ? { state: 'reserved', managedAccountId: 'a', credentialGeneration: 1, epoch: 1, validForMs: 15000 } : { state: operation === 'claim' ? 'claimed' : 'attempting' }
  })
  const notify = vi.fn()
  const wait = vi.fn(async () => {})
  const runtime = createSetupTokenCapacityRuntime({ directory: await directory(), request, notify, wait, move: async () => false })
  expect(await runtime.admit(actor, new AbortController().signal)).toEqual({ state: 'admitted' })
  expect(request.mock.calls.map(call => call[0])).toEqual(['reserve', 'reserve', 'reserve', 'claim', 'delivery'])
  expect(notify.mock.calls).toEqual([['daemon-updating']])
  expect(wait).toHaveBeenCalledTimes(2)
})
it('reports the daemon failure, not a full account, when the daemon never comes back within the wait', async () => {
  const request = vi.fn(async (operation: string) => { if (operation === 'reserve') throw new Error('CAPACITY_DAEMON_HTTP_404'); return { state: 'cancelled' } })
  let now = 0
  vi.spyOn(performance, 'now').mockImplementation(() => now)
  try {
    const runtime = createSetupTokenCapacityRuntime({ directory: await directory(), request, notify: () => {}, wait: async milliseconds => { now += milliseconds }, move: async () => false })
    await expect(runtime.admit(actor, new AbortController().signal)).rejects.toThrow('CAPACITY_DAEMON_HTTP_404')
    expect(now).toBeGreaterThanOrEqual(1800000)
  } finally { vi.restoreAllMocks() }
})
it('asks Studio again when this PC briefly could not reach it, instead of stopping the input', async () => {
  // ryan 2026-11-17: about one input in five on the wshop PC never reached Studio; the next one a minute later did.
  const failures = ['CAPACITY_STUDIO_UNREACHABLE', 'CAPACITY_STUDIO_TIMEOUT']
  const request = vi.fn(async (operation: string) => {
    if (operation === 'reserve' && failures.length) throw new Error(failures.shift())
    return operation === 'reserve' ? { state: 'reserved', managedAccountId: 'a', credentialGeneration: 1, epoch: 1, validForMs: 15000 } : { state: operation === 'claim' ? 'claimed' : 'attempting' }
  })
  const notify = vi.fn()
  const wait = vi.fn(async () => {})
  const runtime = createSetupTokenCapacityRuntime({ directory: await directory(), request, notify, wait, move: async () => false })
  expect(await runtime.admit(actor, new AbortController().signal)).toEqual({ state: 'admitted' })
  expect(request.mock.calls.map(call => call[0])).toEqual(['reserve', 'reserve', 'reserve', 'claim', 'delivery'])
  expect(notify).not.toHaveBeenCalled()
})
it('stops after a few attempts when Studio stays unreachable, naming the network failure', async () => {
  const request = vi.fn(async (operation: string) => { if (operation === 'reserve') throw new Error('CAPACITY_STUDIO_UNREACHABLE'); return { state: 'cancelled' } })
  const wait = vi.fn(async () => {})
  const runtime = createSetupTokenCapacityRuntime({ directory: await directory(), request, notify: () => {}, wait, move: async () => false })
  await expect(runtime.admit(actor, new AbortController().signal)).rejects.toThrow('CAPACITY_STUDIO_UNREACHABLE')
  expect(request.mock.calls.filter(call => call[0] === 'reserve')).toHaveLength(4)
})
it('runs an already admitted start when only its shadow observation could not reach Studio, and reconciles it later', async () => {
  const dir = await directory()
  const request = vi.fn(async (operation: string) => {
    if (operation === 'reserve') return { state: 'off' }
    if (operation === 'observe') throw new Error('CAPACITY_STUDIO_UNREACHABLE')
    if (operation === 'lost') throw new Error('CAPACITY_NOT_FOUND')
    return { state: 'cancelled' }
  })
  const deps = { directory: dir, request, notify: () => {}, move: async () => false }
  const runtime = createSetupTokenCapacityRuntime(deps)
  await runtime.admit(actor, new AbortController().signal)
  await expect(runtime.observe(actor, new AbortController().signal)).resolves.toBeUndefined()
  request.mockClear()
  expect(await createSetupTokenCapacityRuntime(deps).admit({ ...actor, requestId: 'next' }, new AbortController().signal)).toMatchObject({ state: 'off' })
  expect(request.mock.calls.map(call => call[0])).toContain('lost')
})
it('lets a turn whose observation never reached Studio fail and be retried like any other run', async () => {
  let observeFails = true
  const request = vi.fn(async (operation: string, _actor: unknown, _runtime: string, extra?: Record<string, unknown>) => {
    if (operation === 'reserve') return { state: 'off' }
    if (operation === 'observe' && observeFails) throw new Error('CAPACITY_STUDIO_UNREACHABLE')
    if (operation === 'observe') return { state: 'observed' }
    // Studio never recorded the first run, so it answers that run's reports with NOT_FOUND.
    if ((operation === 'finish' || operation === 'delivery') && observeFails) throw new Error('CAPACITY_NOT_FOUND')
    return { state: operation === 'finish' ? 'finished' : String(extra?.deliveryState) }
  })
  const runtime = createSetupTokenCapacityRuntime({ directory: await directory(), request, notify: () => {}, move: async () => false })
  await runtime.admit(actor, new AbortController().signal)
  await runtime.observe(actor, new AbortController().signal)
  expect(runtime.hasActive()).toBe(true)
  await runtime.result({ type: 'result', subtype: 'error_during_execution', is_error: true }, false)
  expect(runtime.hasActive()).toBe(false)
  observeFails = false
  await runtime.retry(actor)
  expect(await runtime.admit(actor, new AbortController().signal)).toMatchObject({ state: 'off' })
  await runtime.observe(actor, new AbortController().signal)
  expect(request.mock.calls.filter(call => call[0] === 'observe').map(call => call[3]?.attempt)).toEqual([0, 1])
})
it('counts only consecutive Studio network failures while waiting for a free account', async () => {
  const replies: Array<string | { state: string; [key: string]: unknown }> = ['CAPACITY_STUDIO_UNREACHABLE', 'CAPACITY_STUDIO_UNREACHABLE', 'CAPACITY_STUDIO_UNREACHABLE',
    { state: 'wait', retryAfterMs: 1000 }, 'CAPACITY_STUDIO_UNREACHABLE', 'CAPACITY_STUDIO_UNREACHABLE',
    { state: 'reserved', managedAccountId: 'a', credentialGeneration: 1, epoch: 1, validForMs: 15000 }]
  const request = vi.fn(async (operation: string) => {
    if (operation === 'reserve') { const reply = replies.shift()!; if (typeof reply === 'string') throw new Error(reply); return reply }
    return { state: operation === 'claim' ? 'claimed' : 'attempting' }
  })
  const runtime = createSetupTokenCapacityRuntime({ directory: await directory(), request, notify: () => {}, wait: async () => {}, move: async () => false })
  expect(await runtime.admit(actor, new AbortController().signal)).toEqual({ state: 'admitted' })
})
it('settles a shadow observation Studio recorded although its answer was lost', async () => {
  const request = vi.fn(async (operation: string, _actor: unknown, _runtime: string, extra?: Record<string, unknown>) => {
    if (operation === 'reserve') return { state: 'off' }
    if (operation === 'observe') throw new Error('CAPACITY_STUDIO_TIMEOUT')
    return { state: operation === 'finish' ? 'finished' : String(extra?.deliveryState) }
  })
  const runtime = createSetupTokenCapacityRuntime({ directory: await directory(), request, notify: () => {}, move: async () => false })
  await runtime.admit(actor, new AbortController().signal)
  await runtime.observe(actor, new AbortController().signal)
  await runtime.result({ type: 'result', subtype: 'success' }, false)
  expect(request.mock.calls.map(call => call[0])).toEqual(['reserve', 'observe', 'delivery', 'finish'])
  expect(runtime.hasActive()).toBe(false)
})
it('does not keep waiting for the daemon once the user cancels', async () => {
  const cancel = new AbortController()
  const request = vi.fn(async (operation: string) => { if (operation === 'reserve') { cancel.abort(); throw new Error('CAPACITY_DAEMON_UNREACHABLE') } return { state: 'cancelled' } })
  const wait = vi.fn(async () => {})
  const runtime = createSetupTokenCapacityRuntime({ directory: await directory(), request, notify: () => {}, wait, move: async () => false })
  await expect(runtime.admit(actor, cancel.signal)).rejects.toThrow()
  expect(wait).not.toHaveBeenCalled()
})

it('records admission reserve and capped pause without trusting response strings', async () => {
  const debug = vi.spyOn(logger, 'debug').mockImplementation(() => {})
  try {
    const wait = vi.fn(async () => {})
    const request = vi.fn().mockResolvedValueOnce({ state: 'wait', reason: 'secret-proof', retryAfterMs: 60000 }).mockResolvedValue({ state: 'off' })
    const runtime = createSetupTokenCapacityRuntime({ directory: await directory(), request, notify: vi.fn(), move: async () => false, wait })
    expect(await runtime.admit(actor, new AbortController().signal)).toMatchObject({ state: 'off' })
    const lines = debug.mock.calls.map(c => String(c[0])).filter(s => s.startsWith('[timing] setup-token-admission '))
    expect(lines).toHaveLength(3)
    expect(lines[0]).toContain('step=reserve result=wait retryAfterMs=60000')
    expect(lines[1]).toContain('step=pause reason=account plannedMs=30000 result=done')
    expect(lines[2]).toContain('step=reserve result=off')
    expect(lines.join(' ')).not.toMatch(/secret-proof|signed.proof/)
  } finally { debug.mockRestore() }
})

it('distinguishes transition from full capacity and notifies only on a change', async () => {
  const notify = vi.fn()
  const request = vi.fn()
    .mockResolvedValueOnce({ state: 'wait', reason: 'transition', retryAfterMs: 1 })
    .mockResolvedValueOnce({ state: 'wait', reason: 'capacity', retryAfterMs: 1 })
    .mockResolvedValueOnce({ state: 'wait', reason: 'capacity', retryAfterMs: 1 })
    .mockResolvedValue({ state: 'off' })
  const runtime = createSetupTokenCapacityRuntime({ directory: await directory(), request, notify, wait: async () => {}, move: async () => false })
  await expect(runtime.admit(actor, new AbortController().signal)).resolves.toMatchObject({ state: 'off' })
  expect(notify.mock.calls).toEqual([['transition'], ['capacity']])
})

// Saycode specs/org-revoked-personal-continuation — another provider may take an input only when none can have received it.
it('says that an input was never handed over only while its own record proves it', async () => {
  const dir = await directory(), signal = new AbortController().signal
  const request = vi.fn(async (operation: string) => {
    if (operation === 'reserve') return { state: 'unavailable', reason: 'no_account' }
    return { state: operation }
  })
  const deps = { directory: dir, request, notify: () => {}, move: async () => false }
  const runtime = createSetupTokenCapacityRuntime(deps)
  expect(await runtime.undelivered(actor)).toBe(true)
  await expect(runtime.admit(actor, signal)).rejects.toThrow('CAPACITY_no_account')
  expect(await runtime.undelivered(actor)).toBe(true)
  // A record of another proof is not this input's.
  expect(await runtime.undelivered({ ...actor, proof: 'other.proof' })).toBe(false)
  expect(await runtime.undelivered({ ...actor, contentHash: 'b'.repeat(64) })).toBe(false)

  const [name] = (await readdir(dir)).filter(name => name.endsWith('.json'))
  for (const phase of ['claiming', 'attempting', 'result', 'finished']) {
    await writeFile(join(dir, name), JSON.stringify({ ...JSON.parse(await readFile(join(dir, name), 'utf8')), phase }))
    expect(await createSetupTokenCapacityRuntime(deps).undelivered(actor), phase).toBe(false)
  }
  await writeFile(join(dir, name), 'not a record')
  expect(await runtime.undelivered(actor)).toBe(false)
})

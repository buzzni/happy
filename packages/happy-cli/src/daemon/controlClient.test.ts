import * as scopeReports from './sessionWriteScopeReports'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { DaemonLocallyPersistedState } from '@/persistence'

const mocks = vi.hoisted(() => ({
  mockReadDaemonStateSnapshot: vi.fn(),
  mockWriteDaemonState: vi.fn(),
  mockWriteDaemonStateIfUnchanged: vi.fn(),
  mockClearDaemonState: vi.fn(),
  mockReadDaemonLockHolderPid: vi.fn(),
  mockLoggerDebug: vi.fn(),
}))

vi.mock('@/persistence', () => ({
  readDaemonStateSnapshot: mocks.mockReadDaemonStateSnapshot,
  readDaemonState: async () => (await mocks.mockReadDaemonStateSnapshot()).state,
  writeDaemonState: mocks.mockWriteDaemonState,
  writeDaemonStateIfUnchanged: mocks.mockWriteDaemonStateIfUnchanged,
  clearDaemonState: mocks.mockClearDaemonState,
  readDaemonLockHolderPid: mocks.mockReadDaemonLockHolderPid,
}))

vi.mock('@/ui/logger', () => ({
  logger: { debug: mocks.mockLoggerDebug },
}))

import { readdirSync } from 'node:fs'
import { createServer } from 'node:net'
import { notifyDaemonSessionRuntime, pingDaemon, checkIfDaemonRunningAndCleanupStaleState, requestSetupTokenCapacity, requestSetupTokenRebind, requestSetupTokenRelease, requestSetupTokenStart, stopDaemon, takeDaemonAppWarmTurnGrant } from './controlClient'

const DEAD_PID = 3058947
const HTTP_PORT = 33417

function stateWithPid(pid: number): DaemonLocallyPersistedState {
  return {
    pid,
    httpPort: HTTP_PORT,
    startTime: '8/17/2026, 12:05:29 PM',
    startedWithCliVersion: '1.1.10-aplus.116',
    daemonLogPath: '/tmp/daemon.log',
    state: 'running',
    trackedSessions: [],
  }
}

describe('pingDaemon', () => {
  async function portOf(answer: boolean): Promise<{ port: number; close: () => void }> {
    const server = createServer((socket) => socket.once('data', () => socket.end('HTTP/1.1 200 OK\r\ncontent-length: 15\r\nconnection: close\r\n\r\n{"children":[]}')))
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as { port: number }
    if (!answer) await new Promise((resolve) => server.close(resolve))
    return { port, close: () => server.close() }
  }

  // A reboot (or container restart) hands the old daemon's pid to another process, so the pid is alive and the port is closed.
  it('says the daemon is not running when its recorded pid is alive but nothing listens on its port', async () => {
    const { port } = await portOf(false)
    mocks.mockReadDaemonStateSnapshot.mockResolvedValue({ state: { ...stateWithPid(process.pid), httpPort: port }, raw: '' })

    expect((await pingDaemon() as { error: string }).error).toMatch(/^Daemon is not running/)
  })

  it('returns the answer of a daemon that listens', async () => {
    const { port, close } = await portOf(true)
    mocks.mockReadDaemonStateSnapshot.mockResolvedValue({ state: { ...stateWithPid(process.pid), httpPort: port }, raw: '' })
    try {
      expect(await pingDaemon()).toEqual({ children: [] })
    } finally { close() }
  })
})

describe('checkIfDaemonRunningAndCleanupStaleState', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.mockWriteDaemonStateIfUnchanged.mockReturnValue(true)
  })

  it('reports not running and marks the state crashed when the recorded pid is dead', async () => {
    const state = stateWithPid(DEAD_PID)
    mocks.mockReadDaemonStateSnapshot.mockResolvedValue({ state, raw: JSON.stringify(state) })

    await expect(checkIfDaemonRunningAndCleanupStaleState()).resolves.toBe(false)

    expect(mocks.mockWriteDaemonStateIfUnchanged).toHaveBeenCalledWith(
      JSON.stringify(state),
      { ...state, state: 'crashed', stateReason: 'Daemon PID not running' },
    )
  })

  it('never writes the crashed marker with an unguarded write', async () => {
    // Regression: an unguarded write resurrects the dead pid on top of the state a
    // daemon that started in the meantime just wrote, and that daemon then shuts
    // itself down on its next heartbeat.
    const state = stateWithPid(DEAD_PID)
    mocks.mockReadDaemonStateSnapshot.mockResolvedValue({ state, raw: JSON.stringify(state) })

    await checkIfDaemonRunningAndCleanupStaleState()

    expect(mocks.mockWriteDaemonState).not.toHaveBeenCalled()
  })

  it('skips the crashed marker when another process rewrote the state file first', async () => {
    const state = stateWithPid(DEAD_PID)
    mocks.mockReadDaemonStateSnapshot.mockResolvedValue({ state, raw: JSON.stringify(state) })
    mocks.mockWriteDaemonStateIfUnchanged.mockReturnValue(false)

    await expect(checkIfDaemonRunningAndCleanupStaleState()).resolves.toBe(false)

    expect(mocks.mockLoggerDebug).toHaveBeenCalledWith(
      '[DAEMON RUN] Daemon state file changed while we were checking it, leaving it to its owner',
    )
  })

  it('preserves ownership when process liveness cannot be inspected', async () => {
    const state = stateWithPid(process.pid)
    mocks.mockReadDaemonStateSnapshot.mockResolvedValue({ state, raw: JSON.stringify(state) })
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error('denied'), { code: 'EPERM' }) })
    try {
      await expect(checkIfDaemonRunningAndCleanupStaleState()).rejects.toThrow('denied')
      expect(mocks.mockWriteDaemonStateIfUnchanged).not.toHaveBeenCalled()
    } finally { kill.mockRestore() }
  })

  // After a reboot a root process can hold the number of a daemon that ran as a normal user; `daemon start` then failed for good.
  it('starts over when another account holds the pid of a daemon from before the reboot', async () => {
    const state = { ...stateWithPid(process.pid), identity: { pid: process.pid, startedAt: 1, bootId: 'before-the-reboot' } }, raw = JSON.stringify(state)
    mocks.mockReadDaemonStateSnapshot.mockResolvedValue({ state, raw })
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error('denied'), { code: 'EPERM' }) })
    try {
      await expect(checkIfDaemonRunningAndCleanupStaleState()).resolves.toBe(false)
      expect(mocks.mockWriteDaemonStateIfUnchanged).toHaveBeenCalledWith(raw, { ...state, state: 'crashed', stateReason: 'Daemon PID reused by another process' })
    } finally { kill.mockRestore() }
  })

  it.runIf(process.platform === 'linux')('starts over when only a thread of another process holds the recorded pid', async () => {
    const state = stateWithPid(readdirSync('/proc/self/task').map(Number).find((id) => id !== process.pid)!), raw = JSON.stringify(state)
    mocks.mockReadDaemonStateSnapshot.mockResolvedValue({ state, raw })
    await expect(checkIfDaemonRunningAndCleanupStaleState()).resolves.toBe(false)
    expect(mocks.mockWriteDaemonStateIfUnchanged).toHaveBeenCalledWith(raw, { ...state, state: 'crashed', stateReason: 'Daemon PID not running' })
  })

  it('uses compare-and-swap if the owner exits during the health request', async () => {
    const state = stateWithPid(process.pid), raw = JSON.stringify(state)
    mocks.mockReadDaemonStateSnapshot.mockResolvedValue({ state, raw })
    const kill = vi.spyOn(process, 'kill').mockReturnValueOnce(true).mockImplementation(() => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }) })
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('connection closed'))
    try {
      await expect(checkIfDaemonRunningAndCleanupStaleState()).resolves.toBe(false)
      expect(mocks.mockWriteDaemonStateIfUnchanged).toHaveBeenCalledWith(raw, { ...state, state: 'crashed', stateReason: 'Daemon PID not running' })
    } finally { kill.mockRestore(); fetch.mockRestore() }
  })

  it('returns false without writing when there is no state file', async () => {
    mocks.mockReadDaemonStateSnapshot.mockResolvedValue({ state: null, raw: null })

    await expect(checkIfDaemonRunningAndCleanupStaleState()).resolves.toBe(false)

    expect(mocks.mockWriteDaemonStateIfUnchanged).not.toHaveBeenCalled()
  })

  it('reports running when the recorded pid is alive and answers the control server', async () => {
    const state = stateWithPid(process.pid)
    mocks.mockReadDaemonStateSnapshot.mockResolvedValue({ state, raw: JSON.stringify(state) })
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: true } as Response)

    try {
      await expect(checkIfDaemonRunningAndCleanupStaleState()).resolves.toBe(true)
      expect(fetchSpy).toHaveBeenCalledWith(
        `http://127.0.0.1:${HTTP_PORT}/list`,
        expect.objectContaining({ method: 'POST' }),
      )
      expect(mocks.mockWriteDaemonStateIfUnchanged).not.toHaveBeenCalled()
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it.each(['timeout', 'connection-refused', 'http-denied'])('preserves a live owner and stops replacement on %s', async (failure) => {
    const state = stateWithPid(process.pid)
    mocks.mockReadDaemonStateSnapshot.mockResolvedValue({ state, raw: JSON.stringify(state) })
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    if (failure === 'http-denied') fetchSpy.mockResolvedValue({ ok: false, status: 403 } as Response)
    else fetchSpy.mockRejectedValue(new Error(failure))
    try {
      await expect(checkIfDaemonRunningAndCleanupStaleState()).rejects.toThrow('DAEMON_HEALTH_UNCONFIRMED')
      expect(mocks.mockClearDaemonState).not.toHaveBeenCalled()
      expect(mocks.mockWriteDaemonStateIfUnchanged).not.toHaveBeenCalled()
    } finally { fetchSpy.mockRestore() }
  })

  // aplus codexcli-daemon-restart-drain F2 — a bundle handoff marks its own state stopped after closing the
  // control server and stays alive until the replacement's `daemon start` confirms. That record is released
  // ownership, not a slow daemon: probing it threw DAEMON_HEALTH_UNCONFIRMED and crashed every replacement.
  it('reports not running for a live owner that marked its own state stopped, without probing or rewriting it', async () => {
    const state = { ...stateWithPid(process.pid), state: 'stopped' as const }
    mocks.mockReadDaemonStateSnapshot.mockResolvedValue({ state, raw: JSON.stringify(state) })
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('connection-refused'))
    try {
      await expect(checkIfDaemonRunningAndCleanupStaleState()).resolves.toBe(false)
      expect(fetchSpy).not.toHaveBeenCalled()
      expect(mocks.mockWriteDaemonStateIfUnchanged).not.toHaveBeenCalled()
      expect(mocks.mockWriteDaemonState).not.toHaveBeenCalled()
    } finally { fetchSpy.mockRestore() }
  })

  it('keeps the health check for a stopped owner that still holds the lock (shutdown still tearing down)', async () => {
    const state = { ...stateWithPid(process.pid), state: 'stopped' as const }
    mocks.mockReadDaemonStateSnapshot.mockResolvedValue({ state, raw: JSON.stringify(state) })
    mocks.mockReadDaemonLockHolderPid.mockReturnValue(process.pid)
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('connection-refused'))
    try {
      await expect(checkIfDaemonRunningAndCleanupStaleState()).rejects.toThrow('DAEMON_HEALTH_UNCONFIRMED')
    } finally { fetchSpy.mockRestore() }
  })

  // ADR-061: the control server rejects every request without this header.
  it('authenticates the control server call with the persisted controlSecret', async () => {
    const state = { ...stateWithPid(process.pid), controlSecret: 's3cr3t-value' }
    mocks.mockReadDaemonStateSnapshot.mockResolvedValue({ state, raw: JSON.stringify(state) })
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: true } as Response)

    try {
      await checkIfDaemonRunningAndCleanupStaleState()
      expect(fetchSpy).toHaveBeenCalledWith(
        `http://127.0.0.1:${HTTP_PORT}/list`,
        expect.objectContaining({
          headers: expect.objectContaining({ Authorization: 'Bearer s3cr3t-value' }),
        }),
      )
    } finally {
      fetchSpy.mockRestore()
    }
  })
})

describe('stopDaemon', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it.each([409, 401, 403])('preserves the daemon when HTTP stop is refused (%s)', async (status) => {
    const state = stateWithPid(process.pid)
    mocks.mockReadDaemonStateSnapshot.mockResolvedValue({ state, raw: JSON.stringify(state) })
    const killSpy = vi.spyOn(process, 'kill').mockReturnValue(true)
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: false, status } as Response)
    try {
      await expect(stopDaemon()).rejects.toThrow(`HTTP ${status}`)
      expect(killSpy.mock.calls.every(([, signal]) => signal === 0)).toBe(true)
      expect(mocks.mockClearDaemonState).not.toHaveBeenCalled()
    } finally { killSpy.mockRestore(); fetchSpy.mockRestore() }
  })

  it('does not signal a reused pid after stale daemon state was marked stopped', async () => {
    const state = { ...stateWithPid(process.pid), state: 'stopped' as const }
    mocks.mockReadDaemonStateSnapshot.mockResolvedValue({ state, raw: JSON.stringify(state) })
    const killSpy = vi.spyOn(process, 'kill').mockReturnValue(true)
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('stale control port'))

    try {
      await stopDaemon()

      expect(killSpy).not.toHaveBeenCalled()
      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      killSpy.mockRestore()
      fetchSpy.mockRestore()
    }
  })
})

it('uses only the authenticated loopback daemon for device status and confirmation',async()=>{
 const {getDeviceApprovalStatus,confirmDeviceOrganization}=await import('./controlClient');
 const state={...stateWithPid(process.pid),controlSecret:'local-only-secret'};
 mocks.mockReadDaemonStateSnapshot.mockResolvedValue({state,raw:JSON.stringify(state)});
 const fetchSpy=vi.spyOn(globalThis,'fetch').mockResolvedValueOnce(new Response(JSON.stringify({companyId:'company',machineId:'machine',enrollment:null,pin:null}),{status:200})).mockResolvedValueOnce(new Response(JSON.stringify({locallyConfirmed:true}),{status:200}));
 try {
  await getDeviceApprovalStatus('company');await confirmDeviceOrganization({companyId:'company',machineId:'machine',enrollmentDigest:'a'.repeat(64)});
  expect(fetchSpy.mock.calls.map(call=>call[0])).toEqual([`http://127.0.0.1:${HTTP_PORT}/device/status`,`http://127.0.0.1:${HTTP_PORT}/device/confirm-org-key`]);
  expect(fetchSpy.mock.calls[0][1]?.headers).toMatchObject({Authorization:'Bearer local-only-secret'});
 }finally{fetchSpy.mockRestore();}
});

// aplus specs/shared-machine-server-signing S6b — the CLI explains each refusal by the daemon's own code.
it('passes the daemon\'s refusal code and the declined state of use-as-shared through to the command',async()=>{
 const {useDeviceAsShared}=await import('./controlClient');
 const state={...stateWithPid(process.pid),controlSecret:'local-only-secret'};
 mocks.mockReadDaemonStateSnapshot.mockResolvedValue({state,raw:JSON.stringify(state)});
 const fetchSpy=vi.spyOn(globalThis,'fetch')
  .mockResolvedValueOnce(new Response(JSON.stringify({accepted:true,confirmed:false,declined:true}),{status:200}))
  .mockResolvedValueOnce(new Response(JSON.stringify({code:'DEVICE_PIN_PERSIST_FAILED'}),{status:409}))
  .mockResolvedValueOnce(new Response('not json',{status:409}))
  .mockResolvedValueOnce(new Response(JSON.stringify({code:'/home/user/.happy secret path'}),{status:409}));
 try {
  await expect(useDeviceAsShared('company')).resolves.toEqual({accepted:true,confirmed:false,declined:true});
  await expect(useDeviceAsShared('company')).rejects.toThrow('DEVICE_PIN_PERSIST_FAILED');
  await expect(useDeviceAsShared('company')).rejects.toThrow('DEVICE_USE_AS_SHARED_REFUSED');
  // Only a code-shaped value is passed on; anything else in the body never reaches the message.
  await expect(useDeviceAsShared('company')).rejects.toThrow(/^DEVICE_USE_AS_SHARED_REFUSED$/);
 }finally{fetchSpy.mockRestore();}
});

// Saycode specs/setup-token-switch-usage-check — a later recovery than the session's background wait still holds it off.
describe('requestSetupTokenRebind', () => {
  it.each([
    [60_000, 60_000],
    [3_600_000, 1_800_000],
  ])('passes a retry delay of %i ms to the session as %i ms', async (daemonDelay, sessionDelay) => {
    const state = stateWithPid(process.pid)
    mocks.mockReadDaemonStateSnapshot.mockResolvedValue({ state, raw: JSON.stringify(state) })
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ ok: false, reason: 'NO_ACCOUNT', retryAfterMs: daemonDelay }))
    try {
      expect(await requestSetupTokenRebind('session-a', 'binding')).toEqual({ ok: false, reason: 'NO_ACCOUNT', retryAfterMs: sessionDelay })
    } finally { fetchSpy.mockRestore() }
  })
})

it('preserves start exhaustion through local control and sends a distinct rebind reason',async()=>{
 const state=stateWithPid(process.pid);mocks.mockReadDaemonStateSnapshot.mockResolvedValue({state,raw:JSON.stringify(state)})
 const fetchSpy=vi.spyOn(globalThis,'fetch').mockResolvedValueOnce(Response.json({ok:false,reason:'START_ACCOUNT_EXHAUSTED'})).mockResolvedValueOnce(Response.json({ok:true,environment:{TOKEN:'synthetic'}}))
 try{
  await expect(requestSetupTokenStart('s','binding','request',new AbortController().signal)).rejects.toThrow('SETUP_TOKEN_START_ACCOUNT_EXHAUSTED')
  expect(await requestSetupTokenRebind('s','binding',undefined,undefined,{startExhausted:true})).toEqual({ok:true,environment:{TOKEN:'synthetic'}})
  expect(JSON.parse(String(fetchSpy.mock.calls[1][1]?.body))).toEqual({sessionId:'s',binding:'binding',startExhausted:true})
 }finally{fetchSpy.mockRestore()}
})

it('names a start check nobody answered apart from one the daemon refused', async () => {
  // ryan 2026-12-02: a busy PC's daemon missed the 15 s start check, and the notice blamed the organization account.
  const start = () => requestSetupTokenStart('s', 'binding', 'request', new AbortController().signal)
  mocks.mockReadDaemonStateSnapshot.mockResolvedValue({ state: null, raw: null })
  await expect(start()).rejects.toThrow('SETUP_TOKEN_START_DAEMON_UNREACHABLE')
  const state = stateWithPid(process.pid)
  mocks.mockReadDaemonStateSnapshot.mockResolvedValue({ state, raw: JSON.stringify(state) })
  const fetchSpy = vi.spyOn(globalThis, 'fetch')
    .mockRejectedValueOnce(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))
    .mockResolvedValueOnce(Response.json({ ok: false, reason: 'STUDIO_TIMEOUT' }))
    .mockResolvedValueOnce(Response.json({ ok: false, reason: 'STUDIO_UNREACHABLE' }))
    .mockResolvedValueOnce(Response.json({ ok: false, reason: 'STUDIO_FAILED' }))
    .mockResolvedValueOnce(Response.json({ ok: false, reason: 'START_EXPIRED' }))
    .mockResolvedValueOnce(Response.json({ ok: false, reason: 'REQUEST_FAILED' }))
  try {
    await expect(start()).rejects.toThrow('SETUP_TOKEN_START_DAEMON_UNREACHABLE')
    await expect(start()).rejects.toThrow('SETUP_TOKEN_START_STUDIO_TIMEOUT')
    await expect(start()).rejects.toThrow('SETUP_TOKEN_START_STUDIO_UNREACHABLE')
    await expect(start()).rejects.toThrow('SETUP_TOKEN_START_STUDIO_FAILED')
    await expect(start()).rejects.toThrow('SETUP_TOKEN_START_REPLAY_EXPIRED')
    await expect(start()).rejects.toThrow('SETUP_TOKEN_START_UNAVAILABLE')
  } finally { fetchSpy.mockRestore() }
})

it('waits for the daemon to report a Studio that never answered the start check instead of calling the daemon unreachable', async () => {
  const state = stateWithPid(process.pid)
  mocks.mockReadDaemonStateSnapshot.mockResolvedValue({ state, raw: JSON.stringify(state) })
  // Both sides run on one clock, 100x faster: the daemon starts its 15 s Studio timer only once the session's request reached it.
  const timeout = AbortSignal.timeout.bind(AbortSignal)
  const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => timeout(ms / 100))
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => new Promise((resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
    AbortSignal.timeout(15000).addEventListener('abort', () => resolve(Response.json({ ok: false, reason: 'STUDIO_TIMEOUT' })))
  }))
  try {
    await expect(requestSetupTokenStart('s', 'binding', 'request', new AbortController().signal)).rejects.toThrow('SETUP_TOKEN_START_STUDIO_TIMEOUT')
  } finally { fetchSpy.mockRestore(); timeoutSpy.mockRestore() }
})

it('asks the daemon for the account the member chose', async () => {
  const state = stateWithPid(process.pid); mocks.mockReadDaemonStateSnapshot.mockResolvedValue({ state, raw: JSON.stringify(state) })
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ ok: true, environment: { TOKEN: 'synthetic' } }))
  try {
    expect(await requestSetupTokenRebind('s', 'binding', undefined, undefined, { managedAccountId: 'chosen', excludeManagedAccountIds: ['other'] })).toEqual({ ok: true, environment: { TOKEN: 'synthetic' } })
    expect(JSON.parse(String(fetchSpy.mock.calls[0][1]?.body))).toEqual({ sessionId: 's', binding: 'binding', managedAccountId: 'chosen', excludeManagedAccountIds: ['other'] })
  } finally { fetchSpy.mockRestore() }
})

it('asks the daemon to end a revoked organization account, and takes anything but its yes as not revoked', async () => {
  // Saycode specs/org-revoked-personal-continuation
  mocks.mockReadDaemonStateSnapshot.mockResolvedValue({ state: null, raw: null })
  expect(await requestSetupTokenRelease('s', 'binding', false)).toEqual({ ok: false, reason: 'REQUEST_FAILED' })
  const state = stateWithPid(process.pid); mocks.mockReadDaemonStateSnapshot.mockResolvedValue({ state, raw: JSON.stringify(state) })
  const fetchSpy = vi.spyOn(globalThis, 'fetch')
    // This PC's own login needs no environment of its own.
    .mockResolvedValueOnce(Response.json({ ok: true, environment: {} }))
    .mockResolvedValueOnce(Response.json({ ok: false, reason: 'PERSONAL_BLOCKED' }))
    // A daemon from before this request answers 404.
    .mockResolvedValueOnce(Response.json({ message: 'Route POST:/setup-token/release not found' }, { status: 404 }))
    .mockResolvedValueOnce(Response.json({ ok: true, environment: { TOKEN: 1 } }))
  try {
    expect(await requestSetupTokenRelease('s', 'binding', false)).toEqual({ ok: true, environment: {} })
    expect(JSON.parse(String(fetchSpy.mock.calls[0][1]?.body))).toEqual({ sessionId: 's', binding: 'binding' })
    expect(await requestSetupTokenRelease('s', 'binding', true)).toEqual({ ok: false, reason: 'PERSONAL_BLOCKED' })
    expect(JSON.parse(String(fetchSpy.mock.calls[1][1]?.body))).toEqual({ sessionId: 's', binding: 'binding', personalBlocked: true })
    expect(await requestSetupTokenRelease('s', 'binding', false)).toEqual({ ok: false, reason: 'REQUEST_FAILED' })
    expect(await requestSetupTokenRelease('s', 'binding', false)).toEqual({ ok: false, reason: 'REQUEST_FAILED' })
  } finally { fetchSpy.mockRestore() }
})

it('names a capacity failure that never reached the daemon apart from one the daemon reported', async () => {
  const actor = { companyId: 'org-a', machineId: 'pc-a', sessionId: 's', requestId: 'input-r', contentHash: 'a'.repeat(64), proof: 'signed.proof' }
  const capacity = () => requestSetupTokenCapacity('s', 'binding', 'reserve', actor, 'runtime')
  mocks.mockReadDaemonStateSnapshot.mockResolvedValue({ state: null, raw: null })
  await expect(capacity()).rejects.toThrow('CAPACITY_DAEMON_UNREACHABLE')
  const state = stateWithPid(process.pid)
  mocks.mockReadDaemonStateSnapshot.mockResolvedValue({ state, raw: JSON.stringify(state) })
  const fetchSpy = vi.spyOn(globalThis, 'fetch')
    .mockRejectedValueOnce(new TypeError('fetch failed'))
    .mockResolvedValueOnce(Response.json({ code: 'INVALID_BODY' }, { status: 400 }))
    .mockResolvedValueOnce(Response.json({ ok: false, reason: 'CAPACITY_STUDIO_TIMEOUT' }))
    .mockResolvedValueOnce(Response.json({ ok: true, admission: {} }))
  try {
    await expect(capacity()).rejects.toThrow('CAPACITY_DAEMON_UNREACHABLE')
    await expect(capacity()).rejects.toThrow('CAPACITY_DAEMON_HTTP_400')
    await expect(capacity()).rejects.toThrow('CAPACITY_STUDIO_TIMEOUT')
    await expect(capacity()).rejects.toThrow('CAPACITY_UNAVAILABLE')
  } finally { fetchSpy.mockRestore() }
})

it('waits for the daemon to report a Studio that never answered instead of calling the daemon unreachable', async () => {
  const actor = { companyId: 'org-a', machineId: 'pc-a', sessionId: 's', requestId: 'input-r', contentHash: 'a'.repeat(64), proof: 'signed.proof' }
  const state = stateWithPid(process.pid)
  mocks.mockReadDaemonStateSnapshot.mockResolvedValue({ state, raw: JSON.stringify(state) })
  // Both sides run on one clock, 100x faster: the daemon starts its 15 s Studio timer only once the session's request reached it.
  const timeout = AbortSignal.timeout.bind(AbortSignal)
  const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => timeout(ms / 100))
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => new Promise((resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
    AbortSignal.timeout(15000).addEventListener('abort', () => resolve(Response.json({ ok: false, reason: 'CAPACITY_STUDIO_TIMEOUT' })))
  }))
  try {
    await expect(requestSetupTokenCapacity('s', 'binding', 'reserve', actor, 'runtime')).rejects.toThrow('CAPACITY_STUDIO_TIMEOUT')
  } finally { fetchSpy.mockRestore(); timeoutSpy.mockRestore() }
})


describe('protected runtime report freshness', () => {
  it.each(['SCOPE_REPORT_AUTH_REQUIRED', 'MANAGED_LAUNCH_SCOPE_REQUIRED'] as const)('only re-signs a definitive scope report refusal: %s', async code => {
    const state = stateWithPid(process.pid);
    mocks.mockReadDaemonStateSnapshot.mockResolvedValue({ state, raw: JSON.stringify(state) });
    vi.stubEnv('HAPPY_WRITE_SCOPE_SESSION', '1');
    let sequence = 0;
    const signer = vi.spyOn(scopeReports, 'initializeScopeReportSigner').mockResolvedValue(() => `signed-${++sequence}`);
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ code }), { status: 403 }))
      .mockResolvedValue(new Response(JSON.stringify({ status: 'ok' }), { status: 200 }));
    try {
      const result = await notifyDaemonSessionRuntime('session', { reportSeq: 4, thinking: false });
      expect(fetchSpy).toHaveBeenCalledTimes(code === 'SCOPE_REPORT_AUTH_REQUIRED' ? 2 : 1);
      if (code === 'SCOPE_REPORT_AUTH_REQUIRED') {
        expect(result).toEqual({ status: 'ok' });
        expect(fetchSpy.mock.calls[0][1]?.body).toBe(fetchSpy.mock.calls[1][1]?.body);
        expect(fetchSpy.mock.calls[0][1]?.headers).not.toEqual(fetchSpy.mock.calls[1][1]?.headers);
      }
    } finally { signer.mockRestore(); fetchSpy.mockRestore(); vi.unstubAllEnvs(); }
  });
  it('bounds rejection retries and never retries an unknown transport outcome', async () => {
    const state = stateWithPid(process.pid);
    mocks.mockReadDaemonStateSnapshot.mockResolvedValue({ state, raw: JSON.stringify(state) });
    vi.stubEnv('HAPPY_WRITE_SCOPE_SESSION', '1');
    const signer = vi.spyOn(scopeReports, 'initializeScopeReportSigner').mockResolvedValue(() => 'signed');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify({ code: 'SCOPE_REPORT_AUTH_REQUIRED' }), { status: 403 }));
    try {
      await notifyDaemonSessionRuntime('session', { thinking: false }); expect(fetchSpy).toHaveBeenCalledTimes(2);
      fetchSpy.mockClear().mockRejectedValue(new Error('timeout'));
      await notifyDaemonSessionRuntime('session', { thinking: false }); expect(fetchSpy).toHaveBeenCalledOnce();
    } finally { signer.mockRestore(); fetchSpy.mockRestore(); vi.unstubAllEnvs(); }
  });
});

// aplus-dev-studio specs/agent-app-session-prewarm D7 — a warm app session's turn grant, by its launch capability.
it('takes a warm session turn grant with its launch capability and reads each answer apart', async () => {
  const state = stateWithPid(process.pid); mocks.mockReadDaemonStateSnapshot.mockResolvedValue({ state, raw: JSON.stringify(state) })
  const fetchSpy = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ status: 'pending' }))
    .mockResolvedValueOnce(Response.json({ status: 'granted', grant: 'end-user-grant' }))
    .mockResolvedValueOnce(Response.json({ error: 'app warm turn grant refused', code: 'APP_WARM_TURN_REFUSED' }, { status: 403 }))
    .mockRejectedValueOnce(new TypeError('fetch failed'))
  try {
    expect(await takeDaemonAppWarmTurnGrant('warm-session', 'launch-token')).toEqual({ status: 'pending' })
    expect(await takeDaemonAppWarmTurnGrant('warm-session', 'launch-token')).toEqual({ status: 'granted', grant: 'end-user-grant' })
    expect(await takeDaemonAppWarmTurnGrant('warm-session', 'launch-token')).toEqual({ status: 'refused' })
    expect(await takeDaemonAppWarmTurnGrant('warm-session', 'launch-token')).toEqual({ status: 'unavailable', error: expect.stringContaining('/app-warm-turn/grant') })
    expect(String(fetchSpy.mock.calls[0][0])).toMatch(/\/app-warm-turn\/grant$/)
    expect(JSON.parse(String(fetchSpy.mock.calls[0][1]?.body))).toEqual({ sessionId: 'warm-session', launchToken: 'launch-token' })
  } finally { fetchSpy.mockRestore() }
})

it('gives a warm turn grant request only the time left on the turn bound', async () => {
  const state = stateWithPid(process.pid); mocks.mockReadDaemonStateSnapshot.mockResolvedValue({ state, raw: JSON.stringify(state) })
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'TimeoutError')))
  }))
  try {
    const startedAt = Date.now()
    expect(await takeDaemonAppWarmTurnGrant('warm-session', 'launch-token', { timeoutMs: 50 })).toEqual({ status: 'unavailable', error: expect.any(String) })
    expect(Date.now() - startedAt).toBeLessThan(2_000)
  } finally { fetchSpy.mockRestore() }
})

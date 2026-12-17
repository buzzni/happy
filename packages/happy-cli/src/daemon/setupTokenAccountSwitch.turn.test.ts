import { logger } from '@/ui/logger'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSetupTokenAccountSwitch, type SetupTokenAccountSwitchDeps } from './setupTokenAccountSwitch'
import { formatSetupTokenBinding, SETUP_TOKEN_BINDING_ENV, SETUP_TOKEN_SHARED_ACCOUNT_ENV, sharedMachineSetupTokenAuthority, type SetupTokenBinding, type UserSetupTokenBinding } from './sessionEnv'
import type { TrackedSession } from './types'

/** Saycode aplus-dev-studio specs/setup-token-turn-admission: the daemon's side of `capacity/turn`. */
const A = '00000000-0000-4000-8000-00000000000a'
const B = '00000000-0000-4000-8000-00000000000b'
const NONCE_A = '00000000-0000-4000-8000-0000000000aa'
const binding: UserSetupTokenBinding = { managedAccountId: A, credentialGeneration: 3, groupScope: 'org-a', companyId: 'org-a', userId: 'user-a', machineId: 'pc-a',
  keyId: 'f'.repeat(64), nonce: NONCE_A, issuedAt: 1 }
const RUNNING_A = formatSetupTokenBinding(binding)
const SHARED_A = sharedMachineSetupTokenAuthority({ HAPPY_AI_AUTH_SETUP_TOKEN_LEGACY_SHARED: '1', [SETUP_TOKEN_SHARED_ACCOUNT_ENV]: A })!
const actor = { companyId: 'org-a', machineId: 'pc-a', sessionId: 'session-a', requestId: 'input-r', contentHash: 'a'.repeat(64), proof: 'signed.proof' }
const turn = { legacyRequestId: 'runtime', seq: 1, attempt: 0 }
const attempting = { version: 1, capacity: 'off', outcome: 'attempting', executionRequestId: 'input-r', start: { state: 'allowed', validForMs: 15_000 }, delivery: { state: 'attempting', seq: 1 } }

function setup(answer: () => Response | Promise<Response>, extra: Partial<SetupTokenAccountSwitchDeps> = {}) {
  const session = { happySessionId: 'session-a', agentEnvironment: { [SETUP_TOKEN_BINDING_ENV]: RUNNING_A } } as unknown as TrackedSession
  const requests: Array<{ url: string; body: Record<string, unknown> }> = []
  const sharedMachine = { reportUsage: vi.fn(async () => undefined), rebind: vi.fn(async (): Promise<Record<string, string> | null> => null),
    environment: vi.fn(async (): Promise<Record<string, string> | null> => null), moved: vi.fn(),
    startProof: vi.fn(async (): Promise<{ companyId: string; credentialGeneration: number } | null> => ({ companyId: 'org-a', credentialGeneration: 2 })),
    startBudgetMove: vi.fn(async (): Promise<Record<string, string> | null> => null) }
  const deps: SetupTokenAccountSwitchDeps = {
    findSession: id => id === 'session-a' ? session : undefined,
    studioOrigin: 'https://studio.test', machineId: 'pc-a', bearer: () => 'machine-token',
    fetch: vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(url), body: JSON.parse(String(init?.body)) })
      return answer()
    }) as unknown as typeof fetch,
    sessionEnvironment: vi.fn(async () => ({})),
    recordAgentEnvironment: vi.fn(() => ({ status: 'committed' as const })),
    sharedMachine,
    ...extra,
  }
  return { session, requests, deps, sharedMachine, switcher: createSetupTokenAccountSwitch(deps) }
}
function shared(context: ReturnType<typeof setup>) {
  context.session.agentEnvironment = {}
  context.session.sharedSetupTokenAccount = A
  return context
}
afterEach(() => { vi.useRealTimers() })

describe('capacity turn through the daemon', () => {
  it('sends one Studio request for a bound session with what reserve, start and observe sent, reading the roster once', async () => {
    const disabledSetupTokenAccounts = vi.fn(async () => [B])
    const { switcher, requests } = setup(() => Response.json(attempting), { disabledSetupTokenAccounts })
    expect(await switcher.capacity('session-a', RUNNING_A, 'turn', actor, 'runtime', { ...turn, companyId: 'forged' }))
      .toEqual({ ok: true, admission: { state: 'attempting', validForMs: 15_000, seq: 1 } })
    expect(requests).toEqual([{ url: 'https://studio.test/api/claude-setup-token/capacity/turn', body: {
      companyId: 'org-a', machineId: 'pc-a', sessionId: 'session-a', requestId: 'input-r', contentHash: 'a'.repeat(64), actorProof: 'signed.proof',
      runtimeId: 'runtime', attempt: 0, legacyRequestId: 'runtime', startSource: 'bound', bindingNonce: NONCE_A, managedAccountId: A,
      credentialGeneration: 3, seq: 1, excludeManagedAccountIds: [B] } }])
    expect(disabledSetupTokenAccounts).toHaveBeenCalledTimes(1)
  })

  it('sends a shared-PC session as a legacy start with the generation this PC holds its account at', async () => {
    const context = shared(setup(() => Response.json({ ...attempting, replayed: true })))
    expect(await context.switcher.capacity('session-a', SHARED_A, 'turn', actor, 'runtime', turn))
      .toEqual({ ok: true, admission: { state: 'attempting', validForMs: 15_000, seq: 1, replayed: true } })
    expect(context.requests[0].body).toMatchObject({ startSource: 'legacy', managedAccountId: A, credentialGeneration: 2, excludeManagedAccountIds: [] })
    expect(context.requests[0].body).not.toHaveProperty('bindingNonce')
    expect(context.sharedMachine.startProof).toHaveBeenCalledWith(A)
  })

  it('keeps a shared-PC wait\'s accounts with start budget for the move, as a start wait does', async () => {
    const context = shared(setup(() => Response.json({ version: 1, capacity: 'off', outcome: 'start_wait', executionRequestId: 'input-r',
      start: { state: 'wait', retryAfterMs: 30_000, preferredAccountIds: [B] } })))
    expect(await context.switcher.capacity('session-a', SHARED_A, 'turn', actor, 'runtime', turn))
      .toEqual({ ok: true, admission: { state: 'start_wait', retryAfterMs: 30_000, preferredAccountIds: [B] } })
    await context.switcher.rebind('session-a', SHARED_A, undefined, undefined, { startBudget: true })
    expect(context.sharedMachine.startBudgetMove).toHaveBeenCalledWith(A, [B])
  })

  it('answers required without asking anything else', async () => {
    const { switcher, requests } = setup(() => Response.json({ version: 1, capacity: 'required' }))
    expect(await switcher.capacity('session-a', RUNNING_A, 'turn', actor, 'runtime', turn)).toEqual({ ok: true, admission: { state: 'required' } })
    expect(requests).toHaveLength(1)
  })

  it('leaves machine-v2, fenced and out-of-step sessions to the old flow without asking Studio', async () => {
    const machine = formatSetupTokenBinding({ version: 2, type: 'claude-setup-token-binding', audience: 'saycode-daemon', principalType: 'machine', companyId: 'org-a', machineId: 'pc-a',
      groupScope: 'org-a', assignmentGeneration: 1, assignmentFingerprint: 'a'.repeat(64), managedAccountId: A, credentialGeneration: 1,
      approvalId: 'approval', deviceKeyId: 'd'.repeat(64), launchId: 'launch', bindingRevision: 1, previousNonce: null,
      nonce: Buffer.alloc(32, 1).toString('base64url'), issuedAt: 1, expiresAt: 2, keyId: 'f'.repeat(64),
      execution: { sessionId: 'session-a', initialNonce: Buffer.alloc(32, 1).toString('base64url'), issueOperationId: 'op', sessionOwnerAccountId: 'owner', machineOwnerAccountId: 'machine-owner' },
    } as unknown as SetupTokenBinding)
    const v2 = setup(() => Response.json(attempting))
    v2.session.agentEnvironment = { [SETUP_TOKEN_BINDING_ENV]: machine }
    expect(await v2.switcher.capacity('session-a', machine, 'turn', actor, 'runtime', turn)).toEqual({ ok: true, admission: { state: 'inapplicable' } })
    const fenced = shared(setup(() => Response.json(attempting), { capacityFenced: async () => true }))
    expect(await fenced.switcher.capacity('session-a', SHARED_A, 'turn', actor, 'runtime', turn)).toEqual({ ok: true, admission: { state: 'inapplicable' } })
    const behind = shared(setup(() => Response.json(attempting)))
    behind.session.sharedSetupTokenAccount = B
    behind.session.sharedSetupTokenAccountsLeft = [A]
    expect(await behind.switcher.capacity('session-a', SHARED_A, 'turn', actor, 'runtime', turn)).toEqual({ ok: true, admission: { state: 'inapplicable' } })
    expect([...v2.requests, ...fenced.requests, ...behind.requests]).toEqual([])
  })

  it.each([
    ['the old auth gate', () => Response.json({ error: 'Unauthorized' }, { status: 401 })],
    ['a missing route', () => new Response('Not Found', { status: 404 })],
    ['a method refusal', () => Response.json({ error: 'CAPACITY_METHOD_NOT_ALLOWED' }, { status: 405 })],
    ['an answer without version 1', () => Response.json({ state: 'off' })],
    ['an answer that is not JSON', () => new Response('<html>ok</html>')],
  ])('reads %s as a Studio without turn and stops asking it for a while', async (_name, answer) => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const { switcher, requests } = setup(answer)
    expect(await switcher.capacity('session-a', RUNNING_A, 'turn', actor, 'runtime', turn)).toEqual({ ok: true, admission: { state: 'unsupported' } })
    expect(await switcher.capacity('session-a', RUNNING_A, 'turn', actor, 'runtime', turn)).toEqual({ ok: true, admission: { state: 'unsupported' } })
    expect(requests).toHaveLength(1)
    vi.setSystemTime(Date.now() + 10 * 60_000 + 1)
    await switcher.capacity('session-a', RUNNING_A, 'turn', actor, 'runtime', turn)
    expect(requests).toHaveLength(2)
  })

  it('passes a staged refusal through with its raw code, including a 401 or 404 the new handler answered', async () => {
    let answer = Response.json({ error: 'START_ACCOUNT_EXHAUSTED', stage: 'start' }, { status: 409 })
    const { switcher } = setup(() => answer)
    expect(await switcher.capacity('session-a', RUNNING_A, 'turn', actor, 'runtime', turn))
      .toEqual({ ok: true, admission: { state: 'refused', stage: 'start', error: 'START_ACCOUNT_EXHAUSTED', status: 409 } })
    answer = Response.json({ error: 'CAPACITY_UNAUTHENTICATED', stage: 'actor' }, { status: 401 })
    expect(await switcher.capacity('session-a', RUNNING_A, 'turn', actor, 'runtime', turn))
      .toEqual({ ok: true, admission: { state: 'refused', stage: 'actor', error: 'CAPACITY_UNAUTHENTICATED', status: 401 } })
    answer = Response.json({ error: 'ACCOUNT_NOT_ASSIGNED', stage: 'actor' }, { status: 404 })
    expect(await switcher.capacity('session-a', RUNNING_A, 'turn', actor, 'runtime', turn))
      .toEqual({ ok: true, admission: { state: 'refused', stage: 'actor', error: 'ACCOUNT_NOT_ASSIGNED', status: 404 } })
    answer = Response.json({ error: 'not a code <script>', stage: 'observe' }, { status: 409 })
    expect(await switcher.capacity('session-a', RUNNING_A, 'turn', actor, 'runtime', turn))
      .toEqual({ ok: true, admission: { state: 'refused', stage: 'observe', error: 'UNKNOWN', status: 409 } })
  })

  it('names an unanswered or unprocessed request apart from a refusal', async () => {
    const proxy = setup(() => new Response('<html>Bad Gateway</html>', { status: 502 }))
    expect(await proxy.switcher.capacity('session-a', RUNNING_A, 'turn', actor, 'runtime', turn)).toEqual({ ok: false, reason: 'CAPACITY_HTTP_502' })
    const slow = setup(() => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError') })
    expect(await slow.switcher.capacity('session-a', RUNNING_A, 'turn', actor, 'runtime', turn)).toEqual({ ok: false, reason: 'CAPACITY_STUDIO_TIMEOUT' })
    const down = setup(() => { throw new TypeError('fetch failed') })
    expect(await down.switcher.capacity('session-a', RUNNING_A, 'turn', actor, 'runtime', turn)).toEqual({ ok: false, reason: 'CAPACITY_STUDIO_UNREACHABLE' })
    const broken = setup(() => Response.json({ version: 1, capacity: 'off', outcome: 'attempting', start: { state: 'allowed', validForMs: 15_000 } }))
    expect(await broken.switcher.capacity('session-a', RUNNING_A, 'turn', actor, 'runtime', turn)).toEqual({ ok: true, admission: { state: 'invalid' } })
  })

  it('times the Studio request apart from the roster read without naming the request', async () => {
    const debug = vi.spyOn(logger, 'debug').mockImplementation(() => {})
    try {
      const { switcher } = setup(() => Response.json(attempting), { disabledSetupTokenAccounts: async () => [] })
      await switcher.capacity('session-a', RUNNING_A, 'turn', actor, 'runtime', turn)
      const lines = debug.mock.calls.map(c => String(c[0])).filter(s => s.startsWith('[timing] setup-token-admission '))
      expect(lines.filter(l => l.includes('step=roster'))).toHaveLength(1)
      expect(lines.join(' ')).toMatch(/step=http-turn result=200 elapsedMs=\d+/)
      expect(lines.join(' ')).not.toMatch(/org-a|session-a|signed.proof|input-r/)
    } finally { debug.mockRestore() }
  })
})

import { describe, expect, it, vi } from 'vitest'
import { AiCredentialRuntimeError } from './aiCredentialRuntime'
import type { ResumeSessionResult } from '@/modules/common/registerCommonHandlers'
import type { RebindResult } from './setupTokenAccountSwitch'
import { freshResumeSelection, organizationResumeRefusal, parseResumeAuthRequirement, resumeSetupTokenEnvironment, shareResumeInFlight } from './resumeSetupTokenRebind'

const RECORDED = '{"account":"removed"}'
const NEXT = { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-next', HAPPY_AI_AUTH_SETUP_TOKEN_BINDING: '{"account":"assigned"}' }
const refused = (kind: string, failureCause?: string) => Object.assign(new AiCredentialRuntimeError(kind), failureCause ? { failureCause } : {})

describe('resume of a setup-token session whose account left this PC (Saycode specs/managed-account-session-continuation)', () => {
  it('resumes on the recorded account when it is still usable', async () => {
    const rebind = vi.fn()
    expect(await resumeSetupTokenEnvironment({ sessionId: 's', recorded: RECORDED, resolve: async () => ({ token: 'same' }), rebind }))
      .toEqual({ environment: { token: 'same' }, rebound: false })
    expect(rebind).not.toHaveBeenCalled()
  })

  // TOKEN_MISMATCH: a token-proof binding finds no desired slot holding its token once the slot is removed.
  it.each(['CLAUDE_SETUP_TOKEN_BINDING_UNAVAILABLE', 'CLAUDE_SETUP_TOKEN_BINDING_STALE', 'CLAUDE_SETUP_TOKEN_BINDING_TOKEN_MISMATCH'])('moves the same session onto an assigned account after %s', async kind => {
    const rebind = vi.fn(async () => ({ ok: true as const, environment: NEXT }))
    expect(await resumeSetupTokenEnvironment({ sessionId: 's', recorded: RECORDED, resolve: async () => { throw refused(kind) }, rebind }))
      .toEqual({ environment: NEXT, rebound: true })
    expect(rebind).toHaveBeenCalledWith('s', RECORDED)
  })

  it('names the reason when no account can replace the removed one', async () => {
    const rebind = vi.fn(async () => ({ ok: false as const, reason: 'NO_ACCOUNT' as const }))
    await expect(resumeSetupTokenEnvironment({ sessionId: 's', recorded: RECORDED, resolve: async () => { throw refused('CLAUDE_SETUP_TOKEN_BINDING_UNAVAILABLE') }, rebind }))
      .rejects.toThrow('CLAUDE_SETUP_TOKEN_RESUME_NO_ACCOUNT')
  })

  // Saycode specs/org-revoked-personal-continuation
  it('goes on with what a new conversation gets once no organization account is assigned any more', async () => {
    const rebind = vi.fn(async () => ({ ok: false as const, reason: 'FORBIDDEN' as const }))
    const own = { HAPPY_CLAUDE_OWNER_IDENTITY: 'me' }
    const release = vi.fn(async () => ({ ok: true as const, environment: own }))
    const resumed = await resumeSetupTokenEnvironment({ sessionId: 's', recorded: RECORDED, resolve: async () => { throw refused('CLAUDE_SETUP_TOKEN_BINDING_UNAVAILABLE') }, rebind, release })
    expect(resumed).toEqual({ environment: own, rebound: false, unassigned: true })
    // The launch queue recognizes the prepared environment by identity, so it is never copied.
    expect(resumed.environment).toBe(own)
    expect(release).toHaveBeenCalledExactlyOnceWith('s', RECORDED)
  })

  it('is refused as before when the account was not revoked, and never asks while an account can still take over', async () => {
    const resolve = async () => { throw refused('CLAUDE_SETUP_TOKEN_BINDING_UNAVAILABLE') }
    const release = vi.fn(async () => ({ ok: false as const, reason: 'ASSIGNED' as const }))
    await expect(resumeSetupTokenEnvironment({ sessionId: 's', recorded: RECORDED, resolve, rebind: async () => ({ ok: false, reason: 'NO_ACCOUNT' }), release }))
      .rejects.toThrow('CLAUDE_SETUP_TOKEN_RESUME_NO_ACCOUNT')
    release.mockClear()
    expect(await resumeSetupTokenEnvironment({ sessionId: 's', recorded: RECORDED, resolve, rebind: async () => ({ ok: true, environment: NEXT }), release })).toEqual({ environment: NEXT, rebound: true })
    expect(await resumeSetupTokenEnvironment({ sessionId: 's', recorded: RECORDED, resolve: async () => ({ token: 'same' }), rebind: vi.fn(), release })).toEqual({ environment: { token: 'same' }, rebound: false })
    expect(release).not.toHaveBeenCalled()
  })

  it('says that this PC\'s own login is not allowed, once that is all the revoked conversation has left', async () => {
    const resume = (release: RebindResult) => resumeSetupTokenEnvironment({ sessionId: 's', recorded: RECORDED,
      resolve: async () => { throw refused('CLAUDE_SETUP_TOKEN_BINDING_UNAVAILABLE') }, rebind: async () => ({ ok: false, reason: 'FORBIDDEN' }), release: async () => release })
    await expect(resume({ ok: false, reason: 'PERSONAL_BLOCKED' })).rejects.toThrow('CLAUDE_SETUP_TOKEN_RESUME_PERSONAL_BLOCKED')
    // Any other refusal says nothing the member could act on: the reason stays why no organization account took over.
    await expect(resume({ ok: false, reason: 'REQUEST_FAILED' })).rejects.toThrow('CLAUDE_SETUP_TOKEN_RESUME_FORBIDDEN')
  })

  it('keeps the account for an unexpected failure, a different refusal, or a session with no recorded binding', async () => {
    const rebind = vi.fn()
    const cases = [
      { recorded: RECORDED, error: refused('CLAUDE_SETUP_TOKEN_BINDING_UNAVAILABLE', 'Error:ETIMEDOUT') },
      { recorded: RECORDED, error: refused('CLAUDE_SETUP_TOKEN_SELECTION_REQUIRED') },
      { recorded: RECORDED, error: new Error('disk full') },
      { recorded: undefined, error: refused('CLAUDE_SETUP_TOKEN_BINDING_UNAVAILABLE') },
    ]
    for (const { recorded, error } of cases) {
      await expect(resumeSetupTokenEnvironment({ sessionId: 's', recorded, resolve: async () => { throw error }, rebind })).rejects.toBe(error)
    }
    expect(rebind).not.toHaveBeenCalled()
  })
})

// Saycode specs/claude-org-personal-coexistence I: a Desktop with personal Claude off cannot see which
// account an idle-reaped conversation used, so it asks the daemon that holds the record to resume only on it.
describe('organization-only resume requirement', () => {
  const record = { managedAccountId: '0b6f2c1e-1111-4a2b-8c3d-000000000001', credentialGeneration: 3, groupScope: 'company-1', companyId: 'company-1', userId: 'user-1',
    machineId: 'machine-1', keyId: 'a'.repeat(64), nonce: '6a1f7d3e-2222-4b2b-8c3d-000000000009', issuedAt: 1_800_000_000_000 }
  const organizationSession = { HAPPY_AI_AUTH_SETUP_TOKEN_BINDING: JSON.stringify({ version: 1, ...record }) }
  const requirement = { version: 1, kind: 'organization', companyId: 'company-1' } as const

  it('accepts only the closed requirement shape and treats absence as no requirement', () => {
    expect(parseResumeAuthRequirement(undefined)).toBeUndefined()
    expect(parseResumeAuthRequirement(requirement)).toEqual(requirement)
    for (const value of [null, 'organization', { ...requirement, version: 2 }, { ...requirement, kind: 'personal' }, { ...requirement, companyId: '' }, { ...requirement, extra: true }]) {
      expect(() => parseResumeAuthRequirement(value)).toThrow(/requirement/)
    }
  })

  it('lets a session recorded on the required organization resume', () => {
    expect(organizationResumeRefusal(requirement, organizationSession)).toBeUndefined()
    expect(organizationResumeRefusal(undefined, {})).toBeUndefined()
  })

  it('refuses a session with no organization record, another organization, or an unreadable record', () => {
    for (const environment of [undefined, {}, { HAPPY_AI_AUTH_SETUP_TOKEN_BINDING: JSON.stringify({ version: 1, ...record, companyId: 'company-2', groupScope: 'company-2' }) }, { HAPPY_AI_AUTH_SETUP_TOKEN_BINDING: '{"version":1}' }]) {
      expect(organizationResumeRefusal(requirement, environment)).toBe('CLAUDE_ORGANIZATION_RESUME_REQUIRED')
    }
  })

  // Review #976: a joiner shares the first resume's result, which was decided without the joiner's requirement.
  it('refuses a requirement resume that would join one already in flight, and retries it alone once that settles', async () => {
    const inflight = new Map<string, Promise<ResumeSessionResult>>()
    let release!: () => void
    const start = vi.fn(() => new Promise<ResumeSessionResult>(resolve => { release = () => resolve({ type: 'success', sessionId: 's1' }) }))

    const personal = shareResumeInFlight(inflight, 's1', undefined, start)
    const organization = shareResumeInFlight(inflight, 's1', requirement, start)
    release()

    expect(await personal).toEqual({ type: 'success', sessionId: 's1' })
    expect(await organization).toMatchObject({ type: 'error', code: 'SESSION_LIVE' })
    expect(start).toHaveBeenCalledTimes(1)
    const own = vi.fn(async (): Promise<ResumeSessionResult> => ({ type: 'error', code: 'CLAUDE_ORGANIZATION_RESUME_REQUIRED', errorMessage: 'no record' }))
    expect(await shareResumeInFlight(inflight, 's1', requirement, own)).toMatchObject({ code: 'CLAUDE_ORGANIZATION_RESUME_REQUIRED' })
    expect(own).toHaveBeenCalledTimes(1)
  })
})

it('does not mistake a saved manual choice with a valid organization anchor for an organization-only resume', () => {
 const record = {version:1,managedAccountId:'00000000-0000-4000-8000-000000000001',credentialGeneration:1,groupScope:'org',companyId:'org',userId:'u',machineId:'pc',keyId:'f'.repeat(64),nonce:'00000000-0000-4000-8000-000000000002',issuedAt:1}
 const requirement = {version:1 as const,kind:'organization' as const,companyId:'org'}, authority = {HAPPY_AI_AUTH_SETUP_TOKEN_BINDING:JSON.stringify(record)}
 expect(organizationResumeRefusal(requirement,authority)).toBeUndefined()
 expect(organizationResumeRefusal(requirement,{...authority,HAPPY_AI_AUTH_MANUAL_PERSONAL:'a'.repeat(64)})).toBe('CLAUDE_ORGANIZATION_RESUME_REQUIRED')
 expect(organizationResumeRefusal(requirement,{...authority,HAPPY_AI_AUTH_MANUAL_PERSONAL:'a'.repeat(64)},true)).toBeUndefined()
})
it('keeps manual resume within the atomic rebind contract and rejects malformed choices', async () => {
 const rebind=vi.fn(async()=>({ok:true as const,environment:NEXT}))
 const input={sessionId:'s',recorded:RECORDED,manualChoice:'a'.repeat(64),resolve:async()=>{throw refused('CLAUDE_SETUP_TOKEN_BINDING_UNAVAILABLE')},rebind}
 expect(await resumeSetupTokenEnvironment(input)).toEqual({environment:NEXT,rebound:true})
 expect(rebind).toHaveBeenCalledTimes(1)
 await expect(resumeSetupTokenEnvironment({...input,manualChoice:''})).rejects.toThrow('SELECTION_INVALID')
})

// Saycode specs/unbound-session-org-resume: a conversation that started before this PC had an organization assignment
// has no recorded account, so the daemon refuses its resume (SELECTION_REQUIRED). Desktop then sends a fresh grant.
describe('a fresh organization grant on resume', () => {
  const fresh = { kind: 'claude-setup-token' as const, managedAccountId: '0b6f2c1e-1111-4a2b-8c3d-000000000001', groupScope: 'company-1', credentialGeneration: 1, bindingGrant: 'a.b' }

  it('is taken only by a session with no recorded account or source', () => {
    expect(freshResumeSelection(undefined, {})).toBeUndefined()
    expect(freshResumeSelection(fresh, undefined)).toEqual(fresh)
    expect(freshResumeSelection(fresh, { HAPPY_SANDBOX_POLICY_MODE: 'workspace' })).toEqual(fresh)
  })

  it('never replaces a recorded account, a personal choice, an endpoint or a plan session', () => {
    for (const key of ['HAPPY_AI_AUTH_SETUP_TOKEN_BINDING', 'HAPPY_AI_AUTH_MANUAL_PERSONAL', 'HAPPY_AI_AUTH_PERSONAL_ENDPOINT_BINDING', 'HAPPY_AI_AUTH_ORG_ENDPOINT_BINDING', 'HAPPY_INITIAL_AGENT_PLAN_DESCRIPTOR']) {
      expect(() => freshResumeSelection(fresh, { [key]: 'x' }), key).toThrow('CLAUDE_SETUP_TOKEN_RESUME_SELECTION_RECORDED')
    }
  })

  it('accepts only an organization setup-token grant', () => {
    expect(() => freshResumeSelection({ kind: 'machine-personal' }, {})).toThrow('CLAUDE_SETUP_TOKEN_RESUME_SELECTION_UNSUPPORTED')
    expect(() => freshResumeSelection({ ...fresh, personalSelection: { accountRef: 'a'.repeat(64) } } as never, {})).toThrow('CLAUDE_SETUP_TOKEN_RESUME_SELECTION_UNSUPPORTED')
  })

  it('satisfies an organization-only resume for the same organization alone', () => {
    const requirement = { version: 1, kind: 'organization', companyId: 'company-1' } as const
    expect(organizationResumeRefusal(requirement, {}, false, fresh)).toBeUndefined()
    expect(organizationResumeRefusal(requirement, {}, false, { ...fresh, groupScope: 'company-2' })).toBe('CLAUDE_ORGANIZATION_RESUME_REQUIRED')
  })
})

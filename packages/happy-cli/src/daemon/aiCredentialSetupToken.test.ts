import { createManualPersonalSpawn, MANUAL_PERSONAL_ENV } from './manualPersonalClaude'
import { join } from 'node:path'
import { spawn as crossSpawn } from 'cross-spawn'
import { spawnHappyCLI } from '../utils/spawnHappyCLI'
import { TmuxUtilities } from '../utils/tmux'
import { createHash, createHmac, generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { SETUP_TOKEN_BINDING_TYPE, createSetupTokenBindingVerifier } from './setupTokenBindingProof'
import { AiCredentialRuntimeError, createAiCredentialRuntime, type AiCredentialCommandResult, type AiCredentialRuntimeDependencies } from './aiCredentialRuntime'
import { groupAccountIdentity } from './aiCredentialGroupAdapters'
import {
  applyAppliedAiAuthSourceEnv, buildManagedSessionSpawnEnvironment, buildResumedSessionSpawnEnvironment, buildSpawnRequestEnvironment,
  captureSaycodeAgentEnvironment, honorsManagedAiCredentials, isMachineSetupTokenBinding, overlayManagedCredentialEnvironment, readSetupTokenResumeSelection, verifyAiAuthSelection,
} from './sessionEnv'
import { managedSetupTokenEmail, managedSetupTokenId, setupTokenGroupIdentity, setupTokenRuntimeStatus } from './claudeSetupToken'
import { createSetupTokenAssignmentRecipient, sealSetupTokenAssignment } from './setupTokenAssignmentWire'
import { resumeSetupTokenEnvironment } from './resumeSetupTokenRebind'

vi.mock('cross-spawn', () => ({ spawn: vi.fn(() => ({ pid: 123 })) }))

const A = '0b6f2c1e-1111-4a2b-8c3d-000000000001'
const B = '0b6f2c1e-1111-4a2b-8c3d-000000000002'
const fakeToken = (n: string) => `sk-ant-oat01-FAKE-${n}`
// Synthetic Studio signing key; the envelope format mirrors the Studio collector signer.
const STUDIO = 'https://studio.example.test'
const NOW = 1_800_000_000_000
const signing = (() => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const spki = publicKey.export({ format: 'der', type: 'spki' })
  return { privateKey, publicKeyBase64: spki.toString('base64'), keyId: createHash('sha256').update(spki).digest('hex') }
})()
function bindingGrant(overrides: Record<string, unknown> = {}) {
  const claims = { v: 1, type: SETUP_TOKEN_BINDING_TYPE, aud: `${SETUP_TOKEN_BINDING_TYPE}@${STUDIO}`, keyId: signing.keyId,
    companyId: 'company-1', groupScope: 'company-1', userId: 'user-1', machineId: 'machine-1', managedAccountId: A,
    credentialGeneration: 1, nonce: randomUUID(), issuedAt: NOW - 1_000, expiresAt: NOW + 59_000, ...overrides }
  const encoded = Buffer.from(JSON.stringify(claims)).toString('base64url')
  return `${encoded}.${sign(null, Buffer.from(encoded), signing.privateKey).toString('base64url')}`
}
const studioVerifier = (machineId = 'machine-1') => createSetupTokenBindingVerifier({ origin: STUDIO, machineId, now: () => NOW,
  fetch: (async () => new Response(JSON.stringify({ version: 1, type: 'claude-collector-v1', algorithm: 'Ed25519',
    keyId: signing.keyId, publicKeyBase64: signing.publicKeyBase64, audience: 'n/a' }), { status: 200 })) as typeof fetch })
const MARKER = JSON.stringify({ version: 1, artifact: 'saycode-setup-token-runtime-v1', managedAccountMetadata: true })

// The Studio server's vault row shape (contract-result v1).
function managed(id: string, generation: number, token: string, displayName = `team-${id.slice(-1)}`) {
  return { number: 1, email: managedSetupTokenEmail(id), kind: 'oauth', credentialType: 'setup_token', managedAccountId: id, displayName,
    credentialGeneration: generation, credentials: { claudeAiOauth: { accessToken: token, scopes: ['user:inference'] } },
    config: { oauthAccount: { emailAddress: managedSetupTokenEmail(id) } } }
}
const payload = (...accounts: Array<Record<string, unknown>>) => JSON.stringify({ version: 1, encrypted: false, accounts })
const MANAGED_FIELDS = ['credentialType', 'managedAccountId', 'displayName', 'credentialGeneration'] as const

type Slot = { number: number; email: string; organizationUuid?: string; usageStatus: string; disabled?: boolean; credentials: unknown; config?: unknown } & Record<string, unknown>

// A stateful stand-in for cswap. `marked` keeps managed metadata like the token runtime; an
// unmarked build drops it, as upstream does.
function fakeMachine(initial: Slot[], activeAccountNumber: number | null, options: { windowsSwapIdentity?: () => Promise<string | null>; readSwapRoster?: () => Promise<string>; runtime?: 'marked' | 'unmarked' | 'missing'; ignoreForce?: boolean; tokenRuntimeStatus?: string; files?: Map<string, string>; binding?: false | 'key-unavailable'; env?: Record<string, string | undefined>; capabilities?: Record<string, unknown>; listFails?: boolean; captureFails?: boolean; clock?: { now: number }; advanceOnExport?: number; advanceOnNonceWrite?: number; durability?: 'missing' | 'file-fails' | 'directory-fails'; machineId?: string; machineAuthority?: () => Promise<void>; machineStart?: () => Promise<void>; cswapVersion?: string; noUv?: boolean; noUvPython?: boolean; platform?: NodeJS.Platform; readError?: string; keychain?: Record<string, number>; overlap?: { exportStarted: boolean; listSawExport: boolean[] }; hangingExport?: { cancelled: boolean }; inUse?: () => string[]; sharedChoose?: AiCredentialRuntimeDependencies['sharedChoose'] } = {}) {
  const kind = options.runtime ?? 'marked'
  const state = { slots: [...initial], active: activeAccountNumber }
  const calls: Array<{ command: string; args: string[] }> = []
  const files = options.files ?? new Map<string, string>()
  const syncEvents: string[] = []
  const execFile = vi.fn(async (command: string, args: string[], commandOptions?: { signal?: AbortSignal }): Promise<AiCredentialCommandResult> => {
    calls.push({ command, args })
    if (command === 'cswap' && args[0] === 'export' && options.hangingExport) {
      const hanging = options.hangingExport
      // A helper stuck under endpoint scanning: it ends only when the caller cancels it.
      return new Promise((_, reject) => {
        const cancel = () => { hanging.cancelled = true; reject(Object.assign(new Error('cancelled'), { kind: 'COMMAND_CANCELLED' })) }
        if (commandOptions?.signal?.aborted) cancel()
        commandOptions?.signal?.addEventListener('abort', cancel, { once: true })
        setTimeout(() => reject(Object.assign(new Error('timed out'), { kind: 'COMMAND_TIMEOUT' })), 200)
      })
    }
    if (command === 'cswap' && kind === 'missing') throw Object.assign(new Error('not found'), { kind: 'COMMAND_NOT_AVAILABLE' })
    if (command === 'cswap' && args[0] === '--version') return { stdout: `cswap ${options.cswapVersion ?? '0.27.0b1'}`, stderr: '' }
    if (command === 'uv' && options.noUv) throw new AiCredentialRuntimeError('COMMAND_NOT_AVAILABLE')
    if (command === 'uv' && args[0] === 'python' && options.noUvPython) {
      if (args[1] === 'dir') return { stdout: 'C:\\Users\\operator\\AppData\\Roaming\\uv\\python\r\n', stderr: '' }
      throw Object.assign(new Error('No interpreter found for Python >=3.12'), { kind: 'COMMAND_FAILED' })
    }
    if (command === 'cswap' && args[0] === 'token-runtime') {
      if (kind !== 'marked') throw Object.assign(new Error('unknown command'), { kind: 'COMMAND_FAILED' })
      if (args[1] === 'status') return { stdout: options.tokenRuntimeStatus ?? JSON.stringify({ version: 1, artifact: 'saycode-setup-token-runtime-v1', accounts: [] }), stderr: '' }
      return { stdout: options.capabilities ? JSON.stringify(options.capabilities) : MARKER, stderr: '' }
    }
    if (command === 'cswap' && args[0] === 'add' && options.captureFails) throw new AiCredentialRuntimeError('COMMAND_FAILED')
    // `security find-generic-password -s <service>` exit code per service (44 = no such item).
    if (command === '/usr/bin/security' && options.keychain) return { stdout: '', stderr: '', exitCode: options.keychain[args[args.indexOf('-s') + 1]!] ?? 0 }
    if (command === 'cswap' && args[0] === 'list' && options.listFails) throw Object.assign(new Error('list failed'), { kind: 'COMMAND_FAILED' })
    if (command === 'cswap' && args[0] === 'list' && options.overlap) {
      // A slow helper start: give a concurrent export the chance to begin before this read finishes.
      await new Promise(resolve => setTimeout(resolve, 20))
      options.overlap.listSawExport.push(options.overlap.exportStarted)
    }
    if (command === 'cswap' && args[0] === 'export' && options.overlap) options.overlap.exportStarted = true
    // cswap keeps activeAccountNumber when the active slot is removed; it reads as active again once that number exists.
    if (command === 'cswap' && args[0] === 'list') return { stdout: JSON.stringify({ schemaVersion: 1, activeAccountNumber: state.slots.some(slot => slot.number === state.active) ? state.active : null,
      accounts: state.slots.map(({ credentials: _c, config: _f, ...row }) => ({ ...row, active: row.number === state.active })) }), stderr: '' }
    if (command === 'cswap' && args[0] === 'export' && options.clock && options.advanceOnExport) options.clock.now += options.advanceOnExport
    if (command === 'cswap' && args[0] === 'export') return { stdout: JSON.stringify({ version: 1, encrypted: false, accounts: state.slots }), stderr: '' }
    if (command === 'cswap' && args[0] === 'oauth-owner' && args[1] === 'capabilities') return { stdout: JSON.stringify({ version: 1, claudeRefreshOwnerVersion: 1 }), stderr: '' }
    if (command === 'cswap' && args[0] === 'oauth-owner' && args[1] === 'active') {
      // Like cswap oauth_owner.active_snapshot: only an owner-managed active slot leaves the command.
      const active = state.slots.find(slot => slot.number === state.active)
      const owned = active && (active.credentials as { claudeAiOauth?: { saycodeRefreshOwnerVersion?: unknown } } | undefined)?.claudeAiOauth?.saycodeRefreshOwnerVersion === 1
      return { stdout: JSON.stringify({ version: 1, encrypted: false, activeAccountNumber: owned ? active.number : null, accounts: owned ? [active] : [] }), stderr: '' }
    }
    if (command === 'cswap' && args[0] === 'import') {
      const envelope = JSON.parse(files.get(args[1]!)!)
      for (const account of envelope.accounts) {
        const index = state.slots.findIndex(slot => slot.email === account.email)
        const metadata = kind === 'marked' ? Object.fromEntries(MANAGED_FIELDS.filter(key => key in account).map(key => [key, account[key]])) : {}
        // Like cswap (transfer.py), --force included: an import never changes whether a slot of that email is managed.
        if (kind === 'marked' && index >= 0 && state.slots[index]!.managedAccountId !== metadata.managedAccountId
          && (state.slots[index]!.managedAccountId || metadata.managedAccountId)) throw Object.assign(new Error('managed identity conflict'), { kind: 'COMMAND_FAILED' })
        const free = (n: number) => !state.slots.some(slot => slot.number === n)
        const slot = { number: index >= 0 ? state.slots[index]!.number : free(account.number) ? account.number : Math.max(0, ...state.slots.map(row => row.number)) + 1, email: account.email, organizationUuid: '',
          usageStatus: 'unavailable', credentials: account.credentials, config: account.config, ...metadata }
        // Like cswap, --force rewrites the account record and so drops its disabled flag.
        if (index < 0) state.slots.push(slot); else if (args.includes('--force') && !options.ignoreForce) state.slots[index] = slot
      }
      return { stdout: '', stderr: '' }
    }
    if (command === 'cswap' && args[0] === 'remove') {
      state.slots = state.slots.filter(slot => slot.number !== Number(args[1]))
      return { stdout: '', stderr: '' }
    }
    if (command === 'cswap' && args[0] === 'disable') { state.slots.find(slot => slot.number === Number(args[1]))!.disabled = true; return { stdout: '', stderr: '' } }
    if (command === 'cswap' && args[0] === 'switch') { state.active = Number(args[1]); return { stdout: '', stderr: '' } }
    return { stdout: '', stderr: '' }
  })
  const runtime = createAiCredentialRuntime({
    windowsSwapIdentity: options.windowsSwapIdentity,
    readSwapRoster: options.readSwapRoster,
    machineSetupTokenStart: options.machineStart ?? (async () => {}),
    machineSetupTokenAuthority: options.machineAuthority ?? (async () => {}),
    lockCredentialFile: (_path, work) => work(),
    homeDir: join('/home', 'operator'), platform: options.platform, machineId: options.machineId ?? 'machine-1', now: () => options.clock?.now ?? NOW, env: options.env ?? {}, execFile,
    ...(options.binding === false ? {} : { setupTokenBinding: options.binding === 'key-unavailable' ? { available: async () => false, verify: async () => null } : studioVerifier(options.machineId) }),
    ...(options.inUse ? { setupTokenAccountsInUse: options.inUse } : {}),
    ...(options.sharedChoose ? { sharedChoose: options.sharedChoose } : {}),
    ...(options.durability === 'missing' ? {} : {
      syncFile: async (path: string) => { syncEvents.push('file:' + path); if (options.durability === 'file-fails') throw new Error('sync failed') },
      syncDirectory: async (path: string) => { syncEvents.push('directory:' + path); if (options.durability === 'directory-fails') throw new Error('sync failed') },
    }),
    readFile: vi.fn(async (path: string) => { if (options.readError && path.endsWith('.credentials.json')) throw Object.assign(new Error('unreadable'), { code: options.readError }); return files.get(path) ?? Promise.reject(Object.assign(new Error('missing'), { code: 'ENOENT' })); }),
    writeFile: vi.fn(async (path: string, content: string) => {
      if (path.includes('setup-token-binding-nonces') && options.clock && options.advanceOnNonceWrite) options.clock.now += options.advanceOnNonceWrite
      files.set(path, content)
    }),
    readdir: vi.fn(async () => { if (options.noUvPython) throw Object.assign(new Error('ENOENT: no such file or directory, scandir'), { code: 'ENOENT' }); return [] }), mkdir: vi.fn(async () => undefined),
    rename: vi.fn(async (from: string, to: string) => { if (to.includes('setup-token-binding-nonces')) syncEvents.push('rename:' + to); files.set(to, files.get(from)!); files.delete(from) }),
    chmod: vi.fn(async () => undefined), rm: vi.fn(async (path: string) => { files.delete(path) }),
    makeTempDir: vi.fn(async () => '/tmp/happy-setup-token-fixed'),
    supervisor: { enable: vi.fn(async () => undefined), stop: vi.fn(async () => undefined), status: vi.fn(() => ({ state: 'running' as const, lastErrorKind: null })) },
  })
  return { runtime, calls, state, files, syncEvents, execFile }
}
const inference = (calls: Array<{ command: string; args: string[] }>) => calls.filter(call => call.command === 'claude')
const installs = (calls: Array<{ command: string; args: string[] }>) => calls.filter(call => call.command === 'uv' && call.args[0] === 'tool')
const sync = (generation: number, body: string | null) => ({ version: 1 as const, scope: 'company-1', userId: 'user-1', provider: 'claude' as const,
  generation, fingerprint: String(generation).padStart(64, '0'), payload: body })
const stored = (id: string, generation: number, token: string, extra: Partial<Slot> = {}): Slot => {
  const { number: _n, ...account } = managed(id, generation, token)
  return { number: 2, usageStatus: 'unavailable', ...account, ...extra }
}

describe('sealed setup-token group assignment', () => {
  it('opens a real sealed assignment, records correlation, and rejects a mismatched outer context', async () => {
    const machine = fakeMachine([], null)
    const recipient = createSetupTokenAssignmentRecipient()
    const assignment = {
      version: 1 as const,
      scope: 'company-1',
      userId: 'user-1',
      machineId: 'machine-1',
      provider: 'claude' as const,
      generation: 1,
      fingerprint: '1'.padStart(64, '0'),
      leaseId: 'lease-1',
      expiresAt: NOW + 10_000,
      payload: payload(managed(A, 1, fakeToken('sealed'))),
    }
    const sealedPayload = sealSetupTokenAssignment(assignment, recipient.publicKey)
    const receipt = await machine.runtime.setupTokenGroupSync({
      version: 1, scope: assignment.scope, userId: assignment.userId, provider: assignment.provider,
      credentialType: 'setup_token', machineId: assignment.machineId, generation: assignment.generation,
      fingerprint: assignment.fingerprint, payload: null, sealedPayload,
    }, 'machine-1', recipient)
    expect(receipt).toMatchObject({ assignmentGeneration: 1, leaseId: 'lease-1', appliedCredentials: [{ managedAccountId: A, credentialGeneration: 1 }] })
    await expect(machine.runtime.setupTokenGroupSync({
      version: 1, scope: 'other-company', userId: assignment.userId, provider: assignment.provider,
      credentialType: 'setup_token', machineId: assignment.machineId, generation: assignment.generation,
      fingerprint: assignment.fingerprint, payload: null, sealedPayload,
    }, 'machine-1', recipient)).rejects.toThrow('AI_GROUP_CONTEXT_CONFLICT')
  })

  it('treats a replayed sealed assignment as idempotent and refuses an older generation or a different lease', async () => {
    const machine = fakeMachine([], null)
    const recipient = createSetupTokenAssignmentRecipient()
    const assignment = (generation: number, leaseId: string) => ({
      version: 1 as const, scope: 'company-1', userId: 'user-1', machineId: 'machine-1', provider: 'claude' as const,
      generation, fingerprint: '1'.padStart(64, '0'), leaseId, expiresAt: NOW + 10_000,
      payload: payload(managed(A, 1, fakeToken('replay'))),
    })
    const relay = (value: ReturnType<typeof assignment>) => machine.runtime.setupTokenGroupSync({
      version: 1, scope: value.scope, userId: value.userId, provider: value.provider, credentialType: 'setup_token',
      machineId: value.machineId, generation: value.generation, fingerprint: value.fingerprint, payload: null,
      sealedPayload: sealSetupTokenAssignment(value, recipient.publicKey),
    }, 'machine-1', recipient)
    const first = await relay(assignment(2, 'lease-1'))
    expect(first).toMatchObject({ reconciled: true, assignmentGeneration: 2, leaseId: 'lease-1', appliedCredentials: [{ managedAccountId: A, credentialGeneration: 1 }] })
    // Same snapshot, same lease: Desktop may retry after a lost response.
    expect(await relay(assignment(2, 'lease-1'))).toMatchObject({ reconciled: true, assignmentGeneration: 2, leaseId: 'lease-1' })
    // The journal's own code reaches Desktop (no longer masked as AI_GROUP_SYNC_FAILED), and
    // neither attempt may import or rewrite a cswap credential.
    const cswapWrites = () => machine.calls.filter(call => call.command === 'cswap' && !['--version', 'token-runtime', 'list', 'export'].includes(call.args[0]!)).length
    const writesBefore = cswapWrites()
    expect(writesBefore).toBeGreaterThan(0) // the first relay really imported, so the counter can see a write
    await expect(relay(assignment(2, 'lease-2'))).rejects.toThrow('AI_GROUP_LEASE_CONFLICT')
    await expect(relay(assignment(1, 'lease-0'))).rejects.toThrow('AI_GROUP_GENERATION_STALE')
    expect(cswapWrites()).toBe(writesBefore)
    // The daemon's recorded receipt is still the first lease's, so Studio's status check cannot be satisfied by a stale lease.
    expect(await machine.runtime.groupReceipt('company-1', 'claude')).toMatchObject({ assignmentGeneration: 2, leaseId: 'lease-1' })
  })

  it('installs a shared machine assignment under the machine principal and refuses a relabelled principal', async () => {
    const machine = fakeMachine([], null, { machineId: 'machine-1' })
    const recipient = createSetupTokenAssignmentRecipient()
    const context = (principal: 'machine' | 'user') => ({
      version: 1 as const, scope: 'company-1', userId: principal === 'machine' ? 'machine-1' : 'user-1', machineId: 'machine-1',
      provider: 'claude' as const, generation: 1, fingerprint: '1'.padStart(64, '0'), leaseId: 'lease-1', expiresAt: NOW + 10_000,
      payload: payload(managed(A, 1, fakeToken('shared'))), ...(principal === 'machine' ? { principalType: 'machine' as const } : {}),
    })
    const outer = (principal: 'machine' | 'user') => ({
      version: 1, scope: 'company-1', provider: 'claude', credentialType: 'setup_token', machineId: 'machine-1', generation: 1,
      fingerprint: '1'.padStart(64, '0'), payload: null, ...(principal === 'machine' ? { principalType: 'machine' } : { userId: 'user-1' }),
    })
    await expect(machine.runtime.setupTokenGroupSync({ ...outer('user'), sealedPayload: sealSetupTokenAssignment(context('machine'), recipient.publicKey) },
      'machine-1', recipient)).rejects.toThrow('AI_GROUP_CONTEXT_CONFLICT')
    await expect(machine.runtime.setupTokenGroupSync({ ...outer('machine'), sealedPayload: sealSetupTokenAssignment(context('user'), recipient.publicKey) },
      'machine-1', recipient)).rejects.toThrow('AI_GROUP_CONTEXT_CONFLICT')

    const receipt = await machine.runtime.setupTokenGroupSync({ ...outer('machine'), sealedPayload: sealSetupTokenAssignment(context('machine'), recipient.publicKey) },
      'machine-1', recipient)
    expect(receipt).toMatchObject({ principalType: 'machine', machineId: 'machine-1', reconciled: true, leaseId: 'lease-1',
      appliedCredentials: [{ managedAccountId: A, credentialGeneration: 1 }] })
    expect(await machine.runtime.groupReceipt('company-1', 'claude', { principalType: 'machine', machineId: 'machine-1' })).toMatchObject({ leaseId: 'lease-1' })
    expect(await machine.runtime.groupReceipt('company-1', 'claude')).toBeNull()
  })

  it('fails closed on the assignment kill switch before probing or changing credentials', async () => {
    const machine = fakeMachine([], null, { env: { APLUS_SETUP_TOKEN_ASSIGNMENT_KILL_SWITCH: 'on' } })
    const recipient = createSetupTokenAssignmentRecipient()
    const assignment = {
      version: 1 as const, scope: 'company-1', userId: 'user-1', machineId: 'machine-1', provider: 'claude' as const,
      generation: 1, fingerprint: '1'.padStart(64, '0'), leaseId: 'lease-1', expiresAt: NOW + 10_000,
      payload: payload(managed(A, 1, fakeToken('disabled'))),
    }
    await expect(machine.runtime.setupTokenGroupSync({
      version: 1, scope: assignment.scope, userId: assignment.userId, provider: assignment.provider,
      credentialType: 'setup_token', machineId: assignment.machineId, generation: assignment.generation,
      fingerprint: assignment.fingerprint, payload: null, sealedPayload: sealSetupTokenAssignment(assignment, recipient.publicKey),
    }, 'machine-1', recipient)).rejects.toThrow('CLAUDE_SETUP_TOKEN_ASSIGNMENT_DISABLED')
    expect(machine.calls).toEqual([])
  })
})

describe('managed Claude setup-token runtime', () => {
  it.each(['plain', 'tmux'] as const)('refuses a default Claude %s launch when assignment arrives during preparation', async (adapter) => {
    const { runtime } = fakeMachine([], null)
    const env = await runtime.sessionEnvironment('claude')
    expect(env).toEqual({})
    let release!: () => void
    const prepared = new Promise<void>(resolve => { release = resolve })
    const spawn = vi.fn(() => spawnHappyCLI(['claude'], { env }))
    const tmux = new TmuxUtilities('fixture')
    const command = vi.spyOn(tmux, 'executeTmuxCommand').mockResolvedValue({ returncode: 0, stdout: '123', stderr: '', command: [] })
    vi.spyOn(tmux, 'ensureSessionExists').mockImplementation(async () => { await prepared; return true })
    const launching = adapter === 'plain'
      ? (async () => { await prepared; return runtime.launchSession(env, spawn) })()
      : tmux.spawnInTmux(['synthetic-claude'], { sessionName: 'fixture' }, env, start => runtime.launchSession(env, start))
    await runtime.groupSync(sync(1, payload(managed(A, 1, fakeToken('a')))))
    const result = adapter === 'plain'
      ? expect(launching).rejects.toThrow('CLAUDE_SETUP_TOKEN_SELECTION_REQUIRED')
      : expect(launching).resolves.toMatchObject({ success: false, error: expect.stringContaining('CLAUDE_SETUP_TOKEN_SELECTION_REQUIRED') })
    release()
    await result
    expect(spawn).not.toHaveBeenCalled()
    expect(command.mock.calls.some(([args]) => args[0] === 'new-window')).toBe(false)
    await expect(runtime.launchSession(env, spawn)).rejects.toThrow('CLAUDE_SETUP_TOKEN_SELECTION_REQUIRED')
  })

  it('prepares a machine-v2 binding only against its exact machine receipt and rechecks custody at launch', async () => {
    let failStart = true;
    const marker = vi.fn(async () => { if (failStart) throw new Error('journal sync failed') });
    const { runtime } = fakeMachine([], null, { machineId: 'machine-1', machineStart: marker })
    await runtime.groupSync({ version: 1, scope: 'company-1', principalType: 'machine', machineId: 'machine-1', provider: 'claude',
      generation: 1, assignmentGeneration: 1, fingerprint: '1'.padStart(64, '0'), payload: payload(managed(A, 1, fakeToken('shared'))) })
    const record = { version: 2, type: 'claude-setup-token-binding', audience: 'saycode-daemon', principalType: 'machine',
      companyId: 'company-1', machineId: 'machine-1', groupScope: 'company-1', assignmentGeneration: 1, assignmentFingerprint: '1'.padStart(64, '0'),
      managedAccountId: A, credentialGeneration: 1, approvalId: 'approved', deviceKeyId: 'd'.repeat(64), launchId: 'launch', bindingRevision: 1,
      nonce: Buffer.alloc(32, 1).toString('base64url'), previousNonce: null, issuedAt: NOW, expiresAt: NOW + 60000, keyId: 'e'.repeat(64),
      execution: { sessionId: 'session', initialNonce: Buffer.alloc(32, 1).toString('base64url'), issueOperationId: 'issue', sessionOwnerAccountId: 'personal', machineOwnerAccountId: 'company' } }
    const parsed = readSetupTokenResumeSelection({ HAPPY_AI_AUTH_SETUP_TOKEN_BINDING: JSON.stringify(record) })!
    expect(parsed.binding).not.toHaveProperty('userId')
    const env = await runtime.sessionEnvironment('claude', parsed.selection, parsed.binding)
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe(fakeToken('shared'))
    if (!isMachineSetupTokenBinding(parsed.binding)) throw new Error('machine expected');
    await expect(runtime.sessionEnvironment('claude', parsed.selection, { ...parsed.binding, assignmentFingerprint: 'f'.repeat(64) })).rejects.toThrow('BINDING_UNAVAILABLE');
    await expect(runtime.sessionEnvironment('claude', parsed.selection, { ...parsed.binding, assignmentGeneration: 2 })).rejects.toThrow('BINDING_UNAVAILABLE');
    expect(() => readSetupTokenResumeSelection({ HAPPY_AI_AUTH_SETUP_TOKEN_BINDING: JSON.stringify({ ...parsed.binding, userId: 'machine-1' }) })).toThrow();
    const acceptedStart = vi.fn(() => 'provider');
    await expect(runtime.launchSession(env, acceptedStart)).rejects.toThrow('CLAUDE_SETUP_TOKEN_BINDING_UNAVAILABLE');
    expect(acceptedStart).not.toHaveBeenCalled(); failStart = false;
    await expect(runtime.launchSession(env, acceptedStart)).resolves.toBe('provider');
    expect(marker).toHaveBeenCalledTimes(2);
    const stale = await runtime.sessionEnvironment('claude', parsed.selection, parsed.binding);
    const start = vi.fn(() => 'provider')
    await runtime.groupSync({ version: 1, scope: 'company-1', principalType: 'machine', machineId: 'machine-1', provider: 'claude',
      generation: 2, fingerprint: '2'.padStart(64, '0'), payload: null })
    await expect(runtime.launchSession(stale, start)).rejects.toThrow('CLAUDE_SETUP_TOKEN_BINDING_UNAVAILABLE')
    expect(start).not.toHaveBeenCalled()
  })

  it('rejects an externally supplied machine principal grant through the existing user-v1 launch consumer', async () => {
    const { runtime } = fakeMachine([], null, { machineId: 'machine-1' });
    await expect(runtime.sessionEnvironment('claude', { kind: 'claude-setup-token', managedAccountId: A, groupScope: 'company-1', credentialGeneration: 1,
      bindingGrant: bindingGrant({ principalType: 'machine' }) })).rejects.toThrow('CLAUDE_SETUP_TOKEN_BINDING_UNAVAILABLE');
    await expect(runtime.sessionEnvironment('claude', { kind: 'claude-setup-token', managedAccountId: A, groupScope: 'company-1', credentialGeneration: 1,
      bindingGrant: JSON.stringify({ version: 2, principalType: 'machine' }) })).rejects.toThrow('CLAUDE_SETUP_TOKEN_BINDING_UNAVAILABLE');
  });

  it('launches an unbound session on a shared machine with the setup-token assigned to that machine', async () => {
    const { runtime } = fakeMachine([], null, { machineId: 'machine-1' })
    const shared = (generation: number, token: string) => runtime.groupSync({ version: 1, scope: 'company-1', principalType: 'machine', machineId: 'machine-1',
      provider: 'claude', generation, fingerprint: String(generation).padStart(64, '0'), payload: payload(managed(A, generation, token)) })
    await shared(1, fakeToken('shared-1'))

    const env = await runtime.sessionEnvironment('claude')
    expect(env).toMatchObject({ CLAUDE_CODE_OAUTH_TOKEN: fakeToken('shared-1'), HAPPY_AI_AUTH_SOURCE: 'org-bundle', ANTHROPIC_API_KEY: '' })
    expect(env).not.toHaveProperty('HAPPY_AI_AUTH_SETUP_TOKEN_BINDING')
    const spawn = vi.fn(() => 'started')
    await expect(runtime.launchSession(env, spawn)).resolves.toBe('started')

    // The token replaced between preparation and launch is a different credential.
    const stale = await runtime.sessionEnvironment('claude')
    await shared(2, fakeToken('shared-2'))
    await expect(runtime.launchSession(stale, spawn)).rejects.toThrow('CLAUDE_SETUP_TOKEN_BINDING_STALE')
    expect(spawn).toHaveBeenCalledTimes(1)
  })

  // Saycode specs/shared-pc-session-account-continuation — a shared PC moves its sessions within its own assignment.
  it('moves a shared machine session off a used-up account and keeps later launches off it until it resets', async () => {
    const clock = { now: NOW }
    const { runtime } = fakeMachine([], null, { machineId: 'machine-1', clock })
    await runtime.groupSync({ version: 1, scope: 'company-1', principalType: 'machine', machineId: 'machine-1', provider: 'claude',
      generation: 1, fingerprint: '1'.padStart(64, '0'), payload: payload(managed(A, 1, fakeToken('a')), managed(B, 1, fakeToken('b'))) })
    const first = await runtime.sessionEnvironment('claude')
    expect(first).toMatchObject({ CLAUDE_CODE_OAUTH_TOKEN: fakeToken('a'), HAPPY_AI_AUTH_SETUP_TOKEN_SHARED_ACCOUNT: A, HAPPY_AI_AUTH_SETUP_TOKEN_LEGACY_SHARED: '1' })

    const resetsAt = NOW + 3_600_000
    const refused = { observedAt: NOW, reason: 'rate-limited' as const, retryAt: resetsAt, windows: [{ kind: 'unified5h' as const, pct: 100, resetsAt }] }
    const moved = await runtime.sharedMachineRebind(A, refused)
    expect(moved).toMatchObject({ CLAUDE_CODE_OAUTH_TOKEN: fakeToken('b'), HAPPY_AI_AUTH_SETUP_TOKEN_SHARED_ACCOUNT: B, HAPPY_AI_AUTH_SOURCE: 'org-bundle', HAPPY_AI_AUTH_SETUP_TOKEN_LEGACY_SHARED: '1' })
    // A launch prepared on the used-up account still starts on it: the account, not the choice, is rechecked.
    await expect(runtime.launchSession(first, () => 'started')).resolves.toBe('started')
    // New launches and resumes skip the used-up account; with no other usable account a session stays put.
    expect(await runtime.sessionEnvironment('claude')).toMatchObject({ HAPPY_AI_AUTH_SETUP_TOKEN_SHARED_ACCOUNT: B })
    await runtime.sharedMachineUsage(B, { ...refused, reason: 'ok', retryAt: null, windows: [{ kind: 'unified7d', pct: 98, resetsAt: NOW + 7_200_000 }] })
    expect(await runtime.sharedMachineRebind(B, refused)).toBeNull()
    // Everything used up: a launch keeps the machine default rather than refusing to start.
    expect(await runtime.sessionEnvironment('claude')).toMatchObject({ HAPPY_AI_AUTH_SETUP_TOKEN_SHARED_ACCOUNT: A })

    clock.now = resetsAt
    expect(await runtime.sharedMachineRebind(B, refused)).toMatchObject({ HAPPY_AI_AUTH_SETUP_TOKEN_SHARED_ACCOUNT: A })
    // B's weekly window outlasts the 5-hour refusal it was later asked to leave: a shorter reason never shortens it.
    expect(await runtime.sharedMachineRebind(A, { ...refused, observedAt: resetsAt, retryAt: resetsAt + 3_600_000 })).toBeNull()
  })

  // Saycode specs/setup-token-switch-usage-check Phase 4 — Studio chooses among the accounts this PC holds.
  describe('choice through Studio', () => {
    const assign = (runtime: ReturnType<typeof fakeMachine>['runtime']) => runtime.groupSync({ version: 1, scope: 'company-1', principalType: 'machine', machineId: 'machine-1', provider: 'claude',
      generation: 1, fingerprint: '1'.padStart(64, '0'), payload: payload(managed(A, 1, fakeToken('a')), managed(B, 1, fakeToken('b'))) })
    const held = [{ managedAccountId: A, credentialGeneration: 1 }, { managedAccountId: B, credentialGeneration: 1 }]
    const refused = { observedAt: NOW, reason: 'rate-limited' as const, retryAt: NOW + 3_600_000, windows: [] }

    it('moves a session to the account Studio chose, checking candidates first', async () => {
      const sharedChoose = vi.fn(async () => B)
      const { runtime } = fakeMachine([], null, { machineId: 'machine-1', sharedChoose })
      await assign(runtime)
      expect(await runtime.sharedMachineRebind(A, refused)).toMatchObject({ CLAUDE_CODE_OAUTH_TOKEN: fakeToken('b'), HAPPY_AI_AUTH_SETUP_TOKEN_SHARED_ACCOUNT: B })
      expect(sharedChoose).toHaveBeenCalledWith({ companyId: 'company-1', candidates: held, exclude: [A], measure: true })
    })

    it('launches on the account Studio chose without measuring', async () => {
      const sharedChoose = vi.fn(async () => B)
      const { runtime } = fakeMachine([], null, { machineId: 'machine-1', sharedChoose })
      await assign(runtime)
      expect(await runtime.sessionEnvironment('claude')).toMatchObject({ HAPPY_AI_AUTH_SETUP_TOKEN_SHARED_ACCOUNT: B })
      expect(sharedChoose).toHaveBeenCalledWith({ companyId: 'company-1', candidates: held, exclude: [], measure: false })
    })

    it('stays put when Studio has no usable account, but still launches on the machine default', async () => {
      const { runtime } = fakeMachine([], null, { machineId: 'machine-1', sharedChoose: vi.fn(async () => null) })
      await assign(runtime)
      expect(await runtime.sharedMachineRebind(A, refused)).toBeNull()
      expect(await runtime.sessionEnvironment('claude')).toMatchObject({ HAPPY_AI_AUTH_SETUP_TOKEN_SHARED_ACCOUNT: B })
    })

    it('chooses on this PC when Studio cannot answer, or names an account this PC does not hold', async () => {
      for (const answer of [undefined, '00000000-0000-4000-8000-0000000000ff']) {
        const { runtime } = fakeMachine([], null, { machineId: 'machine-1', sharedChoose: vi.fn(async () => answer) })
        await assign(runtime)
        expect(await runtime.sharedMachineRebind(A, refused)).toMatchObject({ HAPPY_AI_AUTH_SETUP_TOKEN_SHARED_ACCOUNT: B })
      }
    })

    it('never takes back an account this PC holds as used up, which Studio cannot know', async () => {
      const sharedChoose = vi.fn(async () => A)
      const { runtime } = fakeMachine([], null, { machineId: 'machine-1', sharedChoose })
      await assign(runtime)
      await runtime.sharedMachineUsage(A, refused)
      expect(await runtime.sessionEnvironment('claude')).toMatchObject({ HAPPY_AI_AUTH_SETUP_TOKEN_SHARED_ACCOUNT: B })
      expect(sharedChoose).toHaveBeenLastCalledWith({ companyId: 'company-1', candidates: held, exclude: [A], measure: false })
      expect(await runtime.sharedMachineRebind(B, refused)).toBeNull()
      expect(sharedChoose).toHaveBeenLastCalledWith({ companyId: 'company-1', candidates: held, exclude: [B, A], measure: true })
    })

    it('does not ask Studio, or read the roster, for a launch on a Z.AI lease', async () => {
      const sharedChoose = vi.fn(async () => B)
      const { runtime, files, calls } = fakeMachine([], null, { machineId: 'machine-1', sharedChoose })
      await assign(runtime)
      files.set(join('/home', 'operator', '.happy', 'trial-ai-credential-leases.json'), JSON.stringify({ version: 1,
        leases: { zai: { leaseId: 'synthetic', contentHash: 'a'.repeat(64), bundleVersion: 1 } } }))
      files.set(join('/home', 'operator', '.happy', 'zai-claude-env.json'), JSON.stringify({ ANTHROPIC_AUTH_TOKEN: 'synthetic-zai',
        ANTHROPIC_BASE_URL: 'https://api.z.ai/api/anthropic', API_TIMEOUT_MS: '3000000',
        ANTHROPIC_DEFAULT_OPUS_MODEL: 'glm-5.3', ANTHROPIC_DEFAULT_SONNET_MODEL: 'glm-4.7', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'glm-4.7' }))
      const before = calls.length
      expect(await runtime.sessionEnvironment('claude')).toMatchObject({ ANTHROPIC_AUTH_TOKEN: 'synthetic-zai' })
      expect(sharedChoose).not.toHaveBeenCalled()
      expect(calls.slice(before)).toEqual([])
    })
  })

  it('keeps a used-up window through readings that do not mention it or are older, until a newer one frees it', async () => {
    const { runtime } = fakeMachine([], null, { machineId: 'machine-1' })
    await runtime.groupSync({ version: 1, scope: 'company-1', principalType: 'machine', machineId: 'machine-1', provider: 'claude',
      generation: 1, fingerprint: '1'.padStart(64, '0'), payload: payload(managed(A, 1, fakeToken('a')), managed(B, 1, fakeToken('b'))) })
    const reading = (observedAt: number, kind: 'unified5h' | 'unified7d', pct: number) =>
      ({ observedAt, reason: 'ok' as const, retryAt: null, windows: [{ kind, pct, resetsAt: NOW + 7_200_000 }] })
    await runtime.sharedMachineUsage(B, reading(NOW, 'unified7d', 98))
    // Another session on B reads only its 5-hour window; an older weekly reading arrives late.
    await runtime.sharedMachineUsage(B, reading(NOW + 1, 'unified5h', 10))
    await runtime.sharedMachineUsage(B, reading(NOW - 1_000, 'unified7d', 20))
    const refusedA = { observedAt: NOW, reason: 'rate-limited' as const, retryAt: NOW + 3_600_000, windows: [] }
    expect(await runtime.sharedMachineRebind(A, refusedA)).toBeNull()
    await runtime.sharedMachineUsage(B, reading(NOW + 2, 'unified7d', 50))
    expect(await runtime.sharedMachineRebind(A, refusedA)).toMatchObject({ HAPPY_AI_AUTH_SETUP_TOKEN_SHARED_ACCOUNT: B })
  })

  it('proves a held shared account for a start request from a short-lived roster read (Saycode specs/shared-pc-start-budget)', async () => {
    const clock = { now: NOW }
    const { runtime, calls } = fakeMachine([], null, { machineId: 'machine-1', clock })
    await runtime.groupSync({ version: 1, scope: 'company-1', principalType: 'machine', machineId: 'machine-1', provider: 'claude',
      generation: 1, fingerprint: '1'.padStart(64, '0'), payload: payload(managed(A, 1, fakeToken('a')), managed(B, 2, fakeToken('b'))) })
    const exports = () => calls.filter(call => call.command === 'cswap' && call.args[0] === 'export').length
    const before = exports()
    expect(await runtime.sharedMachineStartProof(A)).toEqual({ companyId: 'company-1', credentialGeneration: 1 })
    expect(await runtime.sharedMachineStartProof(B)).toEqual({ companyId: 'company-1', credentialGeneration: 2 })
    expect(await runtime.sharedMachineStartProof('00000000-0000-4000-8000-0000000000ff')).toBeNull()
    // Every turn asks: the roster is read once a minute, not per turn.
    expect(exports() - before).toBe(1)
    clock.now += 60_001
    expect(await runtime.sharedMachineStartProof(A)).toEqual({ companyId: 'company-1', credentialGeneration: 1 })
    expect(exports() - before).toBe(2)
  })

  /** The slot file cswap writes for these slots: no secrets in it, `disabled` only when set. */
  const slotFile = (slots: Slot[]) => JSON.stringify({ sequence: slots.map(slot => slot.number),
    accounts: Object.fromEntries(slots.map(({ number, credentials: _c, config: _f, usageStatus: _u, ...row }) => [number, row])) })
  const sharedAssignment = (generation: number, credentialGeneration: number) => ({ version: 1 as const, scope: 'company-1', principalType: 'machine' as const, machineId: 'machine-1',
    provider: 'claude' as const, generation, fingerprint: String(generation).padStart(64, '0'), payload: payload(managed(A, credentialGeneration, fakeToken(`a${credentialGeneration}`))) })

  it('proves a shared account without running cswap while the slot file shows it unchanged, and rereads the roster behind a turn', async () => {
    const clock = { now: NOW }
    const machine: ReturnType<typeof fakeMachine> = fakeMachine([], null, { machineId: 'machine-1', clock, readSwapRoster: async () => slotFile(machine.state.slots) })
    const { runtime, calls } = machine
    await runtime.groupSync(sharedAssignment(1, 1))
    const cswap = (subcommand?: string) => calls.filter(call => call.command === 'cswap' && (!subcommand || call.args[0] === subcommand)).length
    const held = { companyId: 'company-1', credentialGeneration: 1 }
    const accounts = [{ managedAccountId: A, disabled: false }]
    expect(await runtime.sharedMachineStartProof(A)).toEqual(held)
    const before = cswap()
    clock.now += 240_000
    expect(await runtime.sharedMachineStartProof(A)).toEqual(held)
    expect(await runtime.setupTokenAccounts()).toEqual(accounts)
    expect(cswap()).toBe(before)

    clock.now += 60_000
    const exports = cswap('export'), lists = cswap('list')
    let release!: () => void
    machine.execFile.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve({ stdout: MARKER, stderr: '' }) }))
    // The refresh now holds the credential queue, and neither of this turn's two reads waits for it.
    expect(await runtime.sharedMachineStartProof(A)).toEqual(held)
    expect(await runtime.setupTokenAccounts()).toEqual(accounts)
    expect(cswap('export')).toBe(exports)
    release()
    await vi.waitFor(() => expect(cswap('export')).toBe(exports + 1))
    await new Promise(resolve => setImmediate(resolve))
    expect(cswap('list')).toBe(lists + 1)
  })

  it('does not answer a turn with the list a launch read before the account change the turn waited for', async () => {
    const machine: ReturnType<typeof fakeMachine> = fakeMachine([], null, { readSwapRoster: async () => slotFile(machine.state.slots) })
    const { runtime } = machine
    await runtime.groupSync(sync(1, payload(managed(A, 1, fakeToken('a')))))
    const launch = runtime.sessionEnvironment('claude', { kind: 'claude-setup-token', managedAccountId: A,
      groupScope: 'company-1', credentialGeneration: 1, bindingGrant: bindingGrant() })
    const change = runtime.groupSync(sync(2, payload(managed(B, 1, fakeToken('b')))))
    const turn = runtime.setupTokenAccounts()
    await Promise.all([launch, change])
    expect(await turn).toEqual([{ managedAccountId: B, disabled: false }])
  })

  it('does not answer a turn with the list a launch read while an account change queued behind it is still pending', async () => {
    const machine: ReturnType<typeof fakeMachine> = fakeMachine([], null, { readSwapRoster: async () => slotFile(machine.state.slots) })
    const { runtime } = machine
    await runtime.groupSync(sync(1, payload(managed(A, 1, fakeToken('a')))))
    const cswap = machine.execFile.getMockImplementation()!
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    // The change has been accepted but has not yet written the slots when the turn arrives.
    machine.execFile.mockImplementation(async (command, args, options) => {
      if (command === 'cswap' && args[0] === 'import') await held
      return cswap(command, args, options)
    })
    const launch = runtime.sessionEnvironment('claude', { kind: 'claude-setup-token', managedAccountId: A,
      groupScope: 'company-1', credentialGeneration: 1, bindingGrant: bindingGrant() })
    const change = runtime.groupSync(sync(2, payload(managed(B, 1, fakeToken('b')))))
    await launch
    const turn = runtime.setupTokenAccounts()
    const first = await Promise.race([turn, new Promise(resolve => setTimeout(() => resolve('waited-for-change'), 50))])
    release()
    await change
    expect(first).toBe('waited-for-change')
    expect(await turn).toEqual([{ managedAccountId: B, disabled: false }])
  })

  it.each([
    ['another generation', (slot: Slot) => { slot.credentialGeneration = 2 }, { companyId: 'company-1', credentialGeneration: 2 }],
    ['a disabled account', (slot: Slot) => { slot.disabled = true }, null],
    ['an unmanaged account', (slot: Slot) => { delete slot.managedAccountId }, null],
  ] as const)('reads the shared roster before a start when the slot file shows %s', async (_change, change, expected) => {
    const clock = { now: NOW }
    const machine: ReturnType<typeof fakeMachine> = fakeMachine([], null, { machineId: 'machine-1', clock, readSwapRoster: async () => slotFile(machine.state.slots) })
    await machine.runtime.groupSync(sharedAssignment(1, 1))
    await machine.runtime.sharedMachineStartProof(A)
    change(machine.state.slots[0]!)
    clock.now += 60_001
    expect(await machine.runtime.sharedMachineStartProof(A)).toEqual(expected)
  })

  it('reads the shared roster before a start after this daemon changed the accounts, whatever the slot file shows', async () => {
    const clock = { now: NOW }
    let frozen = ''
    const machine: ReturnType<typeof fakeMachine> = fakeMachine([], null, { machineId: 'machine-1', clock, readSwapRoster: async () => frozen })
    await machine.runtime.groupSync(sharedAssignment(1, 1))
    frozen = slotFile(machine.state.slots)
    expect(await machine.runtime.sharedMachineStartProof(A)).toEqual({ companyId: 'company-1', credentialGeneration: 1 })
    await machine.runtime.groupSync(sharedAssignment(2, 2))
    clock.now += 60_001
    expect(await machine.runtime.sharedMachineStartProof(A)).toEqual({ companyId: 'company-1', credentialGeneration: 2 })
  })

  it('waits for the roster again once a refresh behind a turn failed', async () => {
    const clock = { now: NOW }
    const options = { machineId: 'machine-1', clock, listFails: false, readSwapRoster: async () => slotFile(machine.state.slots) }
    const machine: ReturnType<typeof fakeMachine> = fakeMachine([], null, options)
    await machine.runtime.groupSync(sharedAssignment(1, 1))
    await machine.runtime.sharedMachineStartProof(A)
    clock.now += 300_000
    options.listFails = true
    expect(await machine.runtime.sharedMachineStartProof(A)).toEqual({ companyId: 'company-1', credentialGeneration: 1 })
    await vi.waitFor(() => expect(machine.calls.at(-1)).toEqual({ command: 'cswap', args: ['export', '-'] }))
    await new Promise(resolve => setImmediate(resolve))
    await expect(machine.runtime.sharedMachineStartProof(A)).rejects.toThrow()
    options.listFails = false
    expect(await machine.runtime.sharedMachineStartProof(A)).toEqual({ companyId: 'company-1', credentialGeneration: 1 })
  })

  it.each(['cold', 'expired'] as const)('shares one roster refresh across simultaneous starts with a %s cache', async (cache) => {
    const clock = { now: NOW }
    const { runtime, calls } = fakeMachine([], null, { machineId: 'machine-1', clock })
    await runtime.groupSync({ version: 1, scope: 'company-1', principalType: 'machine', machineId: 'machine-1', provider: 'claude',
      generation: 1, fingerprint: '1'.padStart(64, '0'), payload: payload(managed(A, 1, fakeToken('a')), managed(B, 2, fakeToken('b'))) })
    if (cache === 'expired') {
      await runtime.sharedMachineStartProof(A)
      clock.now += 60_001
    }
    const before = calls.length
    const proofs = await Promise.all(Array.from({ length: 20 }, (_, index) => runtime.sharedMachineStartProof(index % 2 ? B : A)))
    expect(proofs).toEqual(Array.from({ length: 20 }, (_, index) => ({ companyId: 'company-1', credentialGeneration: index % 2 ? 2 : 1 })))
    const reads = calls.slice(before).filter(call => call.command === 'cswap')
    expect(reads.filter(call => call.args[0] === 'export')).toHaveLength(1)
    expect(reads.filter(call => call.args[0] === 'list')).toHaveLength(1)
  })

  it.each(['cold', 'expired'] as const)('retries a failed shared roster refresh with a %s cache', async (cache) => {
    const clock = { now: NOW }
    const options = { machineId: 'machine-1', clock, listFails: false }
    const { runtime, calls } = fakeMachine([], null, options)
    await runtime.groupSync({ version: 1, scope: 'company-1', principalType: 'machine', machineId: 'machine-1', provider: 'claude',
      generation: 1, fingerprint: '1'.padStart(64, '0'), payload: payload(managed(A, 1, fakeToken('a'))) })
    if (cache === 'expired') {
      await runtime.sharedMachineStartProof(A)
      clock.now += 60_001
    }
    options.listFails = true
    const before = calls.length
    const results = await Promise.allSettled(Array.from({ length: 20 }, () => runtime.sharedMachineStartProof(A)))
    expect(results.every(result => result.status === 'rejected')).toBe(true)
    expect(calls.slice(before).filter(call => call.command === 'cswap' && call.args[0] === 'export')).toHaveLength(1)
    options.listFails = false
    expect(await runtime.sharedMachineStartProof(A)).toEqual({ companyId: 'company-1', credentialGeneration: 1 })
    expect(calls.slice(before).filter(call => call.command === 'cswap' && call.args[0] === 'export')).toHaveLength(2)
  })

  it('reads the shared start roster after an already queued assignment finishes', async () => {
    const { runtime } = fakeMachine([], null, { machineId: 'machine-1' })
    const assignment = runtime.groupSync({ version: 1, scope: 'company-1', principalType: 'machine', machineId: 'machine-1', provider: 'claude',
      generation: 1, fingerprint: '1'.padStart(64, '0'), payload: payload(managed(A, 1, fakeToken('a'))) })
    const proof = runtime.sharedMachineStartProof(A)
    await assignment
    expect(await proof).toEqual({ companyId: 'company-1', credentialGeneration: 1 })
  })

  it('moves a start-budget-waiting shared session only onto a held, usable account Studio named (Saycode specs/shared-pc-start-budget)', async () => {
    const { runtime } = fakeMachine([], null, { machineId: 'machine-1' })
    await runtime.groupSync({ version: 1, scope: 'company-1', principalType: 'machine', machineId: 'machine-1', provider: 'claude',
      generation: 1, fingerprint: '1'.padStart(64, '0'), payload: payload(managed(A, 1, fakeToken('a')), managed(B, 1, fakeToken('b'))) })
    const unknown = '00000000-0000-4000-8000-0000000000ff'
    expect(await runtime.sharedMachineStartBudgetMove(A, [unknown, B])).toMatchObject({ CLAUDE_CODE_OAUTH_TOKEN: fakeToken('b'), HAPPY_AI_AUTH_SETUP_TOKEN_SHARED_ACCOUNT: B })
    // Never back onto the account it leaves, nor onto one this PC does not hold.
    expect(await runtime.sharedMachineStartBudgetMove(A, [A, unknown])).toBeNull()
    // Nor onto one this PC holds as used up.
    await runtime.sharedMachineUsage(B, { observedAt: NOW, reason: 'rate-limited', retryAt: NOW + 3_600_000, windows: [] })
    expect(await runtime.sharedMachineStartBudgetMove(A, [B])).toBeNull()
  })

  it('proves no account on a machine without a shared assignment', async () => {
    const { runtime } = fakeMachine([], null, { machineId: 'machine-1' })
    expect(await runtime.sharedMachineStartProof(A)).toBeNull()
  })

  it('moves a shared session to an account at 97% of its weekly window but not at 98% (five-hour stays at 95%)', async () => {
    const { runtime } = fakeMachine([], null, { machineId: 'machine-1' })
    await runtime.groupSync({ version: 1, scope: 'company-1', principalType: 'machine', machineId: 'machine-1', provider: 'claude',
      generation: 1, fingerprint: '1'.padStart(64, '0'), payload: payload(managed(A, 1, fakeToken('a')), managed(B, 1, fakeToken('b'))) })
    const reading = (observedAt: number, kind: 'unified5h' | 'unified7d', pct: number) =>
      ({ observedAt, reason: 'ok' as const, retryAt: null, windows: [{ kind, pct, resetsAt: NOW + 7_200_000 }] })
    const refusedA = { observedAt: NOW, reason: 'rate-limited' as const, retryAt: NOW + 3_600_000, windows: [] }
    await runtime.sharedMachineUsage(B, reading(NOW, 'unified7d', 97))
    expect(await runtime.sharedMachineRebind(A, refusedA)).toMatchObject({ HAPPY_AI_AUTH_SETUP_TOKEN_SHARED_ACCOUNT: B })
    await runtime.sharedMachineUsage(B, reading(NOW + 1, 'unified7d', 98))
    expect(await runtime.sharedMachineRebind(A, refusedA)).toBeNull()
    await runtime.sharedMachineUsage(B, reading(NOW + 2, 'unified7d', 50))
    await runtime.sharedMachineUsage(B, reading(NOW + 3, 'unified5h', 95))
    expect(await runtime.sharedMachineRebind(A, refusedA)).toBeNull()
  })

  it('keeps refusing an unbound session while a user assignment desires a setup-token, even on a shared machine', async () => {
    const { runtime } = fakeMachine([], null, { machineId: 'machine-1' })
    await runtime.groupSync({ version: 1, scope: 'company-1', principalType: 'machine', machineId: 'machine-1', provider: 'claude',
      generation: 1, fingerprint: '1'.padStart(64, '0'), payload: payload(managed(A, 1, fakeToken('shared'))) })
    await runtime.groupSync(sync(1, payload(managed(B, 1, fakeToken('user')))))
    await expect(runtime.sessionEnvironment('claude')).rejects.toThrow('CLAUDE_SETUP_TOKEN_SELECTION_REQUIRED')
  })

  it('does not refuse an unbound launch for a setup-token another daemon on the same OS home applied', async () => {
    const files = new Map<string, string>()
    const other = fakeMachine([], null, { files, machineId: 'other-pc' })
    await other.runtime.groupSync(sync(1, payload(managed(A, 1, fakeToken('other')))))
    const { runtime } = fakeMachine([], null, { files, machineId: 'machine-1' })
    await expect(runtime.sessionEnvironment('claude')).resolves.toEqual({})
    await expect(other.runtime.sessionEnvironment('claude')).rejects.toThrow('CLAUDE_SETUP_TOKEN_SELECTION_REQUIRED')
  })

  it('preserves machine-personal, non-Claude and prepared ZAI bypasses at final launch', async () => {
    const { runtime, files } = fakeMachine([], null)
    // The production machine-personal path intentionally skips sessionEnvironment.
    const personal = honorsManagedAiCredentials({ kind: 'machine-personal' }) ? await runtime.sessionEnvironment('claude') : {}
    const codex = await runtime.sessionEnvironment('codex')
    files.set(join('/home', 'operator', '.happy', 'trial-ai-credential-leases.json'), JSON.stringify({ version: 1,
      leases: { zai: { leaseId: 'synthetic', contentHash: 'a'.repeat(64), bundleVersion: 1 } } }))
    files.set(join('/home', 'operator', '.happy', 'zai-claude-env.json'), JSON.stringify({ ANTHROPIC_AUTH_TOKEN: 'synthetic-zai',
      ANTHROPIC_BASE_URL: 'https://api.z.ai/api/anthropic', API_TIMEOUT_MS: '3000000',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'glm-5.3', ANTHROPIC_DEFAULT_SONNET_MODEL: 'glm-4.7', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'glm-4.7' }))
    const zai = await runtime.sessionEnvironment('claude')
    // The lease is removed before the organization assignment is installed.
    files.delete(join('/home', 'operator', '.happy', 'trial-ai-credential-leases.json'))
    await runtime.groupSync(sync(1, payload(managed(A, 1, fakeToken('a')))))
    for (const env of [personal, codex, zai]) {
      await runtime.launchSession(env, () => spawnHappyCLI(['claude'], { env }))
      expect(crossSpawn).toHaveBeenLastCalledWith(expect.any(String), expect.any(Array), expect.objectContaining({ env }))
    }
  })

  it.each(['revoke', 'generation', 'expiry'] as const)('refuses %s after preparation before the child spawn', async (change) => {
    const clock = { now: NOW }
    const { runtime } = fakeMachine([], null, { clock })
    await runtime.groupSync(sync(1, payload(managed(A, 1, fakeToken('a')))))
    const selection = { kind: 'claude-setup-token' as const, managedAccountId: A, groupScope: 'company-1', credentialGeneration: 1, bindingGrant: bindingGrant() }
    const env = await runtime.sessionEnvironment('claude', selection)
    let release!: () => void
    const prepared = new Promise<void>(resolve => { release = resolve })
    const spawn = vi.fn(() => spawnHappyCLI(['claude'], { env }))
    const launching = (async () => { await prepared; return runtime.launchSession(env, spawn) })()
    if (change === 'revoke') await runtime.groupSync(sync(2, null))
    if (change === 'generation') await runtime.groupSync(sync(2, payload(managed(A, 2, fakeToken('b')))))
    if (change === 'expiry') clock.now += 60_000
    const result = expect(launching).rejects.toThrow(/CLAUDE_SETUP_TOKEN_BINDING/)
    release()
    await result
    expect(spawn).not.toHaveBeenCalled()
  })

  it.each(['revoke', 'generation', 'expiry'] as const)('rechecks %s after actual tmux preparation', async (change) => {
    const clock = { now: NOW }
    const { runtime } = fakeMachine([], null, { clock })
    await runtime.groupSync(sync(1, payload(managed(A, 1, fakeToken('a')))))
    const env = await runtime.sessionEnvironment('claude', { kind: 'claude-setup-token', managedAccountId: A,
      groupScope: 'company-1', credentialGeneration: 1, bindingGrant: bindingGrant() })
    const tmux = new TmuxUtilities('fixture')
    const command = vi.spyOn(tmux, 'executeTmuxCommand').mockResolvedValue({ returncode: 0, stdout: '123', stderr: '', command: [] })
    let release!: () => void
    const preparation = new Promise<boolean>(resolve => { release = () => resolve(true) })
    vi.spyOn(tmux, 'ensureSessionExists').mockReturnValue(preparation)
    const launching = tmux.spawnInTmux(['synthetic-claude'], { sessionName: 'fixture' }, env, start => runtime.launchSession(env, start))
    await vi.waitFor(() => expect(tmux.ensureSessionExists).toHaveBeenCalled())
    if (change === 'revoke') await runtime.groupSync(sync(2, null))
    if (change === 'generation') await runtime.groupSync(sync(2, payload(managed(A, 2, fakeToken('b')))))
    if (change === 'expiry') clock.now += 60_000
    release()
    expect(await launching).toMatchObject({ success: false })
    expect(command.mock.calls.some(([args]) => args[0] === 'new-window')).toBe(false)
    await expect(runtime.launchSession(env, () => spawnHappyCLI(['claude'], { env }))).rejects.toThrow(/CLAUDE_SETUP_TOKEN_BINDING/)
  })

  it('permits a guarded plain fallback when tmux preparation fails before submission', async () => {
    const { runtime } = fakeMachine([], null)
    await runtime.groupSync(sync(1, payload(managed(A, 1, fakeToken('a')))))
    const env = await runtime.sessionEnvironment('claude', { kind: 'claude-setup-token', managedAccountId: A,
      groupScope: 'company-1', credentialGeneration: 1, bindingGrant: bindingGrant() })
    const tmux = new TmuxUtilities('fixture')
    vi.spyOn(tmux, 'executeTmuxCommand').mockResolvedValue({ returncode: 0, stdout: '123', stderr: '', command: [] })
    vi.spyOn(tmux, 'ensureSessionExists').mockRejectedValue(new Error('synthetic tmux unavailable'))
    expect(await tmux.spawnInTmux(['synthetic'], { sessionName: 'fixture' }, env, start => runtime.launchSession(env, start)))
      .toMatchObject({ success: false })
    await runtime.launchSession(env, () => spawnHappyCLI(['claude'], { env }))
    expect(crossSpawn).toHaveBeenLastCalledWith(expect.any(String), expect.any(Array), expect.objectContaining({ env }))
  })

  it.each(['spawn', 'resume'])('keeps a blocked status read off the bound %s path while fencing writes', async action => {
    const { runtime, execFile } = fakeMachine([], null)
    await runtime.groupSync(sync(1, payload(managed(A, 1, fakeToken('a')))))
    const choice = () => ({ kind: 'claude-setup-token' as const, managedAccountId: A,
      groupScope: 'company-1', credentialGeneration: 1, bindingGrant: bindingGrant() })
    const resume = action === 'resume'
      ? readSetupTokenResumeSelection(captureSaycodeAgentEnvironment(await runtime.sessionEnvironment('claude', choice())))!
      : undefined
    const run = execFile.getMockImplementation()!
    let release!: () => void
    const blocked = new Promise<void>(resolve => { release = resolve })
    execFile.mockClear().mockImplementationOnce(async (...args) => { await blocked; return run(...args) })
    const status = runtime.status({ provider: 'claude' })
    const duplicate = runtime.status({ provider: 'claude' })
    const start = vi.fn(() => 'started')
    const launch = runtime.sessionEnvironment('claude', resume?.selection ?? choice(), resume?.binding)
      .then(env => runtime.launchSession(env, start))
    try {
      await vi.waitFor(() => expect(start).toHaveBeenCalledOnce())
      expect(await launch).toBe('started')
      const lists = () => execFile.mock.calls.filter(([, args]) => args[0] === 'list').length
      expect(lists()).toBe(3) // One status read plus independent prepare and launch checks.
      let changed = false
      const write = runtime.groupSync(sync(2, payload(managed(A, 2, fakeToken('b'))))).then(() => { changed = true })
      await new Promise(resolve => setImmediate(resolve))
      expect(changed).toBe(false)
      const stale = runtime.sessionEnvironment('claude', resume?.selection ?? choice(), resume?.binding)
      const refused = expect(stale).rejects.toThrow()
      release()
      await Promise.all([status, duplicate, write, refused])
      expect(changed).toBe(true)
    } finally {
      release()
      await Promise.allSettled([status, duplicate, launch])
    }
  })

  it('reuses Windows feature metadata at launch, but rejects a disabled slot after preparation', async () => {
    const { runtime, calls, state } = fakeMachine([], null, { windowsSwapIdentity: async () => '윈도우 & 작업 PC' })
    await runtime.groupSync(sync(1, payload(managed(A, 1, fakeToken('a')))))
    await runtime.capabilities()
    calls.length = 0
    const env = await runtime.sessionEnvironment('claude', { kind: 'claude-setup-token', managedAccountId: A,
      groupScope: 'company-1', credentialGeneration: 1, bindingGrant: bindingGrant() })
    state.slots[0]!.disabled = true
    const start = vi.fn()
    await expect(runtime.launchSession(env, start)).rejects.toThrow('CLAUDE_SETUP_TOKEN_BINDING_UNAVAILABLE')
    expect(start).not.toHaveBeenCalled()
    expect(calls.filter(row => row.command === 'cswap').map(row => row.args[0])).toEqual(['list', 'export', 'list', 'export'])
  })

  it('reads the slot roster and token export together for a launch, each helper start being expensive on Windows', async () => {
    const overlap = { exportStarted: false, listSawExport: [] as boolean[] }
    const readSwapRoster = async () => JSON.stringify({ sequence: [1], accounts: {
      1: { email: managedSetupTokenEmail(A), managedAccountId: A, credentialType: 'setup_token' },
    } })
    const { runtime } = fakeMachine([], null, { overlap, readSwapRoster })
    await runtime.groupSync(sync(1, payload(managed(A, 1, fakeToken('a')))))
    overlap.exportStarted = false
    overlap.listSawExport.length = 0
    const env = await runtime.sessionEnvironment('claude', { kind: 'claude-setup-token', managedAccountId: A,
      groupScope: 'company-1', credentialGeneration: 1, bindingGrant: bindingGrant() })
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe(fakeToken('a'))
    overlap.exportStarted = false
    await runtime.launchSession(env, () => undefined)
    expect(overlap.listSawExport).toEqual([true, true])
    expect(await runtime.setupTokenAccounts()).toEqual([{ managedAccountId: A, disabled: false }])
    expect(overlap.listSawExport).toHaveLength(2)
  })

  it('cancels the token export still running when the roster read fails', async () => {
    const hangingExport = { cancelled: false }
    const options: Parameters<typeof fakeMachine>[2] = {}
    const { runtime } = fakeMachine([], null, options)
    await runtime.groupSync(sync(1, payload(managed(A, 1, fakeToken('a')))))
    options.listFails = true
    options.hangingExport = hangingExport

    await expect(runtime.sessionEnvironment('claude', { kind: 'claude-setup-token', managedAccountId: A,
      groupScope: 'company-1', credentialGeneration: 1, bindingGrant: bindingGrant() })).rejects.toThrow()

    expect(hangingExport.cancelled).toBe(true)
  })

  it('checks expiry after the final provider read and permits only one submitted spawn', async () => {
    const options = { clock: { now: NOW }, advanceOnExport: 0 }
    const { runtime } = fakeMachine([], null, options)
    await runtime.groupSync(sync(1, payload(managed(A, 1, fakeToken('a')))))
    const selection = { kind: 'claude-setup-token' as const, managedAccountId: A, groupScope: 'company-1', credentialGeneration: 1, bindingGrant: bindingGrant() }
    const env = await runtime.sessionEnvironment('claude', selection)
    const spawn = vi.fn(() => spawnHappyCLI(['claude'], { env }))
    options.advanceOnExport = 60_000
    await expect(runtime.launchSession(env, spawn)).rejects.toThrow('CLAUDE_SETUP_TOKEN_BINDING_EXPIRED')
    expect(spawn).not.toHaveBeenCalled()
    // Resume has no fresh-grant expiry, but a prepared resume still has one spawn.
    options.advanceOnExport = 0
    const resume = readSetupTokenResumeSelection(captureSaycodeAgentEnvironment(env))!
    const resumed = await runtime.sessionEnvironment('claude', resume.selection, resume.binding)
    await runtime.launchSession(resumed, () => spawnHappyCLI(['claude'], { env: resumed }))
    expect(crossSpawn).toHaveBeenLastCalledWith(expect.any(String), expect.any(Array), expect.objectContaining({ env: resumed }))
    await expect(runtime.launchSession(resumed, spawn)).rejects.toThrow('CLAUDE_SETUP_TOKEN_BINDING_REPLAYED')
  })

  it('uses the server synthetic email and company-scoped group identity', () => {
    expect(managedSetupTokenEmail(A)).toBe(`managed-${A}@setup-token.local`)
    expect(managedSetupTokenId(managedSetupTokenEmail(A))).toBe(A)
    expect(managedSetupTokenId('setup-token-1@token.local')).toBeNull()
    expect(groupAccountIdentity('claude', managed(A, 1, fakeToken('a')))).toBe(setupTokenGroupIdentity(A))
    // cswap list rows carry only the email; they must map to the same identity.
    expect(groupAccountIdentity('claude', { email: managedSetupTokenEmail(A) })).toBe(setupTokenGroupIdentity(A))
  })

  it('installs setup-token accounts on an empty machine without inference or usage gating', async () => {
    const { runtime, calls, state } = fakeMachine([], null)
    const receipt = await runtime.groupSync(sync(1, payload(managed(A, 1, fakeToken('a')), { ...managed(B, 1, fakeToken('b')), number: 2 })))
    expect(receipt.reconciled).toBe(true)
    expect(receipt.appliedCredentials).toEqual([
      { managedAccountId: A, credentialGeneration: 1 },
      { managedAccountId: B, credentialGeneration: 1 },
    ])
    expect(state.slots.map(slot => [slot.managedAccountId, slot.credentialGeneration])).toEqual([[A, 1], [B, 1]])
    expect(state.active).toBe(1)
    expect(inference(calls)).toEqual([])
  })

  it('keeps the personal active account and replaces a group-owned slot on token and on rename-only changes', async () => {
    const personal: Slot = { number: 1, email: 'me@example.com', usageStatus: 'ok', credentials: { claudeAiOauth: { accessToken: 'personal', refreshToken: 'r' } } }
    const { runtime, calls, state } = fakeMachine([personal], 1)
    await runtime.groupSync(sync(1, payload(managed(A, 1, fakeToken('old')))))
    state.slots[1]!.disabled = true
    await runtime.groupSync(sync(2, payload(managed(A, 2, fakeToken('new')))))
    await runtime.groupSync(sync(3, payload(managed(A, 3, fakeToken('new'), 'renamed'))))
    expect(state.active).toBe(1)
    expect(state.slots[0]).toEqual(personal)
    expect(state.slots[1]).toMatchObject({ number: 2, disabled: true, displayName: 'renamed', credentialGeneration: 3,
      credentials: { claudeAiOauth: { accessToken: fakeToken('new') } } })
    expect(inference(calls)).toEqual([])
    expect(calls.filter(call => call.args[0] === 'import').map(call => call.args.includes('--force'))).toEqual([false, true, true])
  })

  // 2026-10-12 hmrepo: the live Claude login was a managed account whose cswap slot was gone; the personal capture
  // re-added it without managed metadata and every later group apply refused it as managed-id-mismatch.
  it('does not capture a live managed login as a personal account; the group installs it as managed', async () => {
    const files = new Map<string, string>([[join('/home', 'operator', '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: managedSetupTokenEmail(A) } })],
      [join('/home', 'operator', '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: fakeToken('live') } })]])
    const { runtime, state, calls } = fakeMachine([], null, { files })
    await runtime.groupSync(sync(1, payload(managed(A, 1, fakeToken('org')))))
    expect(calls.some(call => call.command === 'cswap' && call.args[0] === 'add')).toBe(false)
    expect(state.slots).toEqual([expect.objectContaining({ email: managedSetupTokenEmail(A), managedAccountId: A, credentialGeneration: 1 })])
  })

  it('applies a Windows organization account despite an orphaned personal identity, without deleting settings', async () => {
    const config = JSON.stringify({ oauthAccount: { emailAddress: 'old@example.com' }, theme: 'dark' })
    const files = new Map([[join('/home', 'operator', '.claude.json'), config]])
    const { runtime, state, calls } = fakeMachine([], null, { files, platform: 'win32' })
    await expect(runtime.groupSync(sync(1, payload(managed(A, 1, fakeToken('org')))))).resolves.toMatchObject({ reconciled: true })
    expect(state.slots).toEqual([expect.objectContaining({ managedAccountId: A })])
    expect(calls.some(call => call.command === 'cswap' && call.args[0] === 'add')).toBe(false)
    expect(files.get(join('/home', 'operator', '.claude.json'))).toBe(config)
  })

  // A Mac keeps Claude Code's login in the Keychain: only "no such item" for both of its default services
  // proves a leftover identity, which otherwise blocked every apply at the personal capture (2026-11-09).
  const emptyKeychain = { 'Claude Code-credentials': 44, 'Claude Code': 44 }
  it('applies a macOS organization account when the Keychain proves the personal identity is stale', async () => {
    const config = JSON.stringify({ oauthAccount: { emailAddress: 'old@example.com' }, theme: 'dark' })
    const files = new Map([[join('/home', 'operator', '.claude.json'), config]])
    const { runtime, state, calls } = fakeMachine([], null, { files, platform: 'darwin', keychain: emptyKeychain })
    await expect(runtime.groupSync(sync(1, payload(managed(A, 1, fakeToken('org')))))).resolves.toMatchObject({ reconciled: true })
    expect(state.slots).toEqual([expect.objectContaining({ managedAccountId: A })])
    expect(calls.some(call => call.command === 'cswap' && call.args[0] === 'add')).toBe(false)
    // Attribute-only lookups: no -w, so no secret is read and no Keychain prompt can appear.
    expect(calls.filter(call => call.command === '/usr/bin/security').map(call => call.args)).toEqual([
      ['find-generic-password', '-s', 'Claude Code-credentials'], ['find-generic-password', '-s', 'Claude Code']])
    expect(files.get(join('/home', 'operator', '.claude.json'))).toBe(config)
  })

  it.each([
    { platform: 'darwin' as const },
    { platform: 'darwin' as const, keychain: { ...emptyKeychain, 'Claude Code-credentials': 0 } },
    { platform: 'darwin' as const, keychain: { ...emptyKeychain, 'Claude Code': 0 } },
    { platform: 'darwin' as const, keychain: { ...emptyKeychain, 'Claude Code-credentials': 51 } },
    { platform: 'darwin' as const, keychain: emptyKeychain, env: { CLAUDE_SECURESTORAGE_CONFIG_DIR: join('/secure') } },
    { platform: 'darwin' as const, keychain: emptyKeychain, env: { ANTHROPIC_API_KEY: 'test-key' } },
    { platform: 'darwin' as const, keychain: emptyKeychain, primaryApiKey: 'test-key' },
    { platform: 'linux' as const, keychain: emptyKeychain },
    { platform: 'win32' as const, env: { ANTHROPIC_API_KEY: 'test-key' } },
    { platform: 'win32' as const, credential: JSON.stringify({ claudeAiOauth: { accessToken: 'personal' } }) },
    { platform: 'win32' as const, credential: '{}' },
    { platform: 'win32' as const, env: { CLAUDE_SECURESTORAGE_CONFIG_DIR: join('/secure') }, secureCredential: '{}' },
  ])('still requires personal capture when absence is not proven: %j', async options => {
    const files = new Map([[join('/home', 'operator', '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'old@example.com' },
      ...(options.primaryApiKey ? { primaryApiKey: options.primaryApiKey } : {}) })]])
    if (options.credential) files.set(join('/home', 'operator', '.claude', '.credentials.json'), options.credential)
    if (options.secureCredential) files.set(join('/secure', '.credentials.json'), options.secureCredential)
    const { runtime, calls, state } = fakeMachine([], null, { files, ...options })
    // The fake add cannot save the personal account: applying must stop before importing.
    await expect(runtime.groupSync(sync(1, payload(managed(A, 1, fakeToken('org')))))).rejects.toThrow('AI_CREDENTIAL_PERSONAL_CAPTURE_REQUIRED')
    expect(calls.some(call => call.command === 'cswap' && call.args[0] === 'add')).toBe(true)
    expect(state.slots).toEqual([])
  })

  it('retries a shared Linux assignment after the operator preserves an environment-only token in cswap', async () => {
    const configPath = join('/home', 'operator', '.claude.json')
    const credentialsPath = join('/home', 'operator', '.claude', '.credentials.json')
    const files = new Map([[configPath, JSON.stringify({ oauthAccount: { emailAddress: 'old@example.com' }, theme: 'dark' })]])
    const personalToken = fakeToken('personal-environment')
    const { runtime, calls, state } = fakeMachine([], null, { files, platform: 'linux', captureFails: true,
      env: { CLAUDE_CODE_OAUTH_TOKEN: personalToken } })
    const principal = { principalType: 'machine' as const, machineId: 'machine-1' }
    const assignment = { version: 1 as const, scope: 'company-1', ...principal, provider: 'claude' as const,
      generation: 1, fingerprint: '1'.padStart(64, '0'), payload: payload(managed(A, 1, fakeToken('shared'))) }

    // The live Linux case had an identity, no credential file, and an empty cswap roster.
    // Ordinary add cannot capture that environment token: no successful receipt may be written.
    await expect(runtime.groupSync(assignment)).rejects.toMatchObject({ kind: 'AI_CREDENTIAL_PERSONAL_CAPTURE_REQUIRED', failureCause: 'COMMAND_FAILED' })
    expect(calls.some(call => call.command === 'cswap' && call.args[0] === 'add')).toBe(true)
    expect(calls.some(call => call.command === 'cswap' && call.args[0] === 'import')).toBe(false)
    expect(await runtime.groupReceipt('company-1', 'claude', principal)).toMatchObject({ reconciled: false, appliedCredentials: [] })
    expect(state.slots).toEqual([])
    expect(files.has(credentialsPath)).toBe(false)

    // State left by the operator's add-token - and switch 1 --force (not an automatic fallback).
    const personal: Slot = { number: 1, email: 'setup-token-1@token.local', usageStatus: 'unavailable',
      credentials: { claudeAiOauth: { accessToken: personalToken, scopes: ['user:inference'] } } }
    state.slots.push(personal)
    state.active = 1
    files.set(configPath, JSON.stringify({ oauthAccount: { emailAddress: personal.email }, theme: 'dark' }))
    files.set(credentialsPath, JSON.stringify(personal.credentials))
    const savedConfig = files.get(configPath)
    calls.length = 0

    await expect(runtime.groupSync(assignment)).resolves.toMatchObject({ ...principal, reconciled: true,
      appliedCredentials: [{ managedAccountId: A, credentialGeneration: 1 }] })
    expect(await runtime.groupReceipt('company-1', 'claude', principal)).toMatchObject({ ...principal, reconciled: true })
    expect(calls.some(call => call.command === 'cswap' && call.args[0] === 'add')).toBe(false)
    expect(state.slots.find(slot => slot.number === 1)).toEqual(personal)
    expect(state.active).toBe(1)
    expect(files.get(configPath)).toBe(savedConfig)
    expect(files.get(credentialsPath)).toBe(JSON.stringify(personal.credentials))

    // The retained personal default must not leak into a shared-machine Claude launch.
    const env = await runtime.sessionEnvironment('claude')
    expect(env).toMatchObject({ CLAUDE_CODE_OAUTH_TOKEN: fakeToken('shared'), HAPPY_AI_AUTH_SOURCE: 'org-bundle' })
    const start = vi.fn(() => 'started')
    await expect(runtime.launchSession(env, start)).resolves.toBe('started')
    expect(start).toHaveBeenCalledTimes(1)
    expect(inference(calls)).toEqual([])
  })

  it('respects an explicitly default secure store without deleting a custom profile', async () => {
    const config = JSON.stringify({ oauthAccount: { emailAddress: 'old@example.com' } })
    const files = new Map([[join('/profile', '.claude.json'), config], [join('/profile', '.credentials.json'), '{}']])
    const { runtime, calls } = fakeMachine([], null, { files, platform: 'win32',
      env: { CLAUDE_CONFIG_DIR: join('/profile'), CLAUDE_SECURESTORAGE_CONFIG_DIR: '' } })
    await expect(runtime.groupSync(sync(1, payload(managed(A, 1, fakeToken('org')))))).resolves.toMatchObject({ reconciled: true })
    expect(calls.some(call => call.args[0] === 'add')).toBe(false)
    expect(files.get(join('/profile', '.credentials.json'))).toBe('{}')
    expect(files.get(join('/profile', '.claude.json'))).toBe(config)
  })

  it('does not treat malformed credentials as absent', async () => {
    const files = new Map([[join('/home', 'operator', '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'old@example.com' } })],
      [join('/home', 'operator', '.claude', '.credentials.json'), '{broken']])
    const { runtime, state } = fakeMachine([], null, { files, platform: 'win32' })
    await expect(runtime.groupSync(sync(1, payload(managed(A, 1, fakeToken('org')))))).rejects.toThrow()
    expect(state.slots).toEqual([])
  })

  it.each(['EACCES', 'EPERM'])('does not treat unreadable credentials as absent (%s)', async readError => {
    const files = new Map([[join('/home', 'operator', '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'old@example.com' } })]])
    const { runtime, state } = fakeMachine([], null, { files, platform: 'win32', readError })
    await expect(runtime.groupSync(sync(1, payload(managed(A, 1, fakeToken('org')))))).rejects.toThrow()
    expect(state.slots).toEqual([])
  })

  it('restores its own managed slot that lost its managed metadata instead of refusing it', async () => {
    const { runtime, state } = fakeMachine([], null)
    await runtime.groupSync(sync(1, payload(managed(A, 1, fakeToken('a')))))
    const { credentialType: _t, managedAccountId: _m, displayName: _d, credentialGeneration: _g, ...bare } = state.slots[0]!
    state.slots[0] = bare as typeof state.slots[0]
    await runtime.groupSync(sync(2, payload(managed(A, 2, fakeToken('b')))))
    expect(state.slots[0]).toMatchObject({ email: managedSetupTokenEmail(A), managedAccountId: A, credentialGeneration: 2,
      credentials: { claudeAiOauth: { accessToken: fakeToken('b') } } })
  })

  // 2026-10-12 hmrepo: the restore above used `import --force`, which cswap refuses for a bare slot of a managed email
  // ('managed identity conflict') — COMMAND_FAILED on every apply. The bare slot is removed and imported again.
  it('restores the active bare slot of its own managed account by removing and importing it, and keeps it active', async () => {
    const personal: Slot = { number: 1, email: 'me@example.com', usageStatus: 'ok', credentials: { claudeAiOauth: { accessToken: 'personal', refreshToken: 'r' } } }
    const { runtime, state, calls } = fakeMachine([personal], 1)
    await runtime.groupSync(sync(1, payload(managed(A, 1, fakeToken('a')))))
    state.active = 2
    state.slots[1]!.disabled = true
    const { credentialType: _t, managedAccountId: _m, displayName: _d, credentialGeneration: _g, ...bare } = state.slots[1]!
    state.slots[1] = bare as typeof state.slots[1]
    calls.length = 0
    await runtime.groupSync(sync(2, payload(managed(A, 2, fakeToken('b')))))
    const restoredSlot = state.slots.find(slot => slot.email === managedSetupTokenEmail(A))!
    expect(restoredSlot).toMatchObject({ managedAccountId: A, credentialGeneration: 2, disabled: true, credentials: { claudeAiOauth: { accessToken: fakeToken('b') } } })
    expect(state.active).toBe(restoredSlot.number)
    expect(state.slots.find(slot => slot.number === 1)).toEqual(personal)
    expect(calls.filter(call => call.command === 'cswap' && ['remove', 'import'].includes(call.args[0]!)).map(call => [call.args[0], call.args.includes('--force')]))
      .toEqual([['remove', false], ['import', false]])
  })

  // 2026-10-12 hmrepo: Desktop installed cswap on its own pinned Python, which uv cannot discover. The daemon still looked
  // for a uv Python before every apply and failed on the missing uv python folder (AI_GROUP_SYNC_FAILED, Error:ENOENT).
  it('applies with an installed current claude-swap without needing a Python that uv can find', async () => {
    const { runtime, state, calls } = fakeMachine([], null, { cswapVersion: '0.27.0b2', noUvPython: true })
    await runtime.groupSync(sync(1, payload(managed(A, 1, fakeToken('a')))))
    expect(state.slots).toEqual([expect.objectContaining({ managedAccountId: A, credentialGeneration: 1 })])
    expect(installs(calls)).toEqual([])
    expect(calls.some(call => call.command === 'uv' && call.args[0] === 'python')).toBe(false)
  })

  it('reports a missing uv Python folder as the original lookup failure when claude-swap must be installed', async () => {
    const { runtime, calls } = fakeMachine([], null, { cswapVersion: '0.26.0', noUvPython: true })
    await expect(runtime.groupSync(sync(1, payload(managed(A, 1, fakeToken('a')))))).rejects.not.toMatchObject({ failureCause: 'Error:ENOENT' })
    expect(installs(calls)).toEqual([])
  })

  // 2026-12-14 sean: Desktop installed cswap with its own uv, which the daemon cannot find. The daemon still ran
  // `uv --version` before every apply, so each new assignment failed with COMMAND_NOT_AVAILABLE.
  it('applies with an installed current claude-swap when uv itself is missing', async () => {
    const { runtime, state, calls } = fakeMachine([], null, { cswapVersion: '0.27.0b2', noUv: true })
    await runtime.groupSync(sync(1, payload(managed(A, 1, fakeToken('a')))))
    expect(state.slots).toEqual([expect.objectContaining({ managedAccountId: A, credentialGeneration: 1 })])
    expect(calls.some(call => call.command === 'uv')).toBe(false)
  })

  it('still needs uv when claude-swap must be installed', async () => {
    const { runtime, state, calls } = fakeMachine([], null, { cswapVersion: '0.26.0', noUv: true })
    await expect(runtime.groupSync(sync(1, payload(managed(A, 1, fakeToken('a')))))).rejects.toMatchObject({ kind: 'COMMAND_NOT_AVAILABLE' })
    expect(state.slots).toEqual([])
    // The daemon log names the missing uv itself, not a later Python lookup.
    expect(calls.filter(call => call.command === 'uv').map(call => call.args)).toEqual([['--version']])
  })

  it('never takes over a personally imported slot with the same synthetic email but no managed metadata', async () => {
    const { credentialType: _t, managedAccountId: _m, displayName: _d, credentialGeneration: _g, ...bare } = stored(A, 1, fakeToken('personal'))
    const { runtime, state, calls } = fakeMachine([bare as Slot], 2)
    // 2026-10-12 hmrepo: the conflict did not say which check refused, so the daemon log could not tell a takeover from a stale journal.
    await expect(runtime.groupSync(sync(1, payload(managed(A, 2, fakeToken('org')))))).rejects.toMatchObject({ message: expect.stringContaining('AI_GROUP_CREDENTIAL_CONFLICT'), failureCause: 'not-owned' })
    expect(state.slots[0]!.credentials).toEqual(managed(A, 1, fakeToken('personal')).credentials)
    expect(calls.some(call => call.args[0] === 'import')).toBe(false)
  })

  // Saycode specs/claude-setup-token-managed-sync R1/R2: a slot in the managed format is organization material, not personal:
  // the assignment that desires it owns it again after its journal was lost, and replaces it by generation.
  it('re-acquires a managed-format slot after the group journal was lost and replaces it by generation', async () => {
    const personal: Slot = { number: 1, email: 'me@example.com', usageStatus: 'ok', credentials: { claudeAiOauth: { accessToken: 'personal', refreshToken: 'r' } } }
    const { runtime, state, files } = fakeMachine([personal], 1)
    await runtime.groupSync(sync(1, payload(managed(A, 1, fakeToken('one')))))
    files.delete(join('/home', 'operator', '.happy', 'ai-credential-groups.json'))
    await expect(runtime.groupSync(sync(2, payload(managed(A, 2, fakeToken('two')))))).resolves.toMatchObject({ reconciled: true,
      appliedCredentials: [{ managedAccountId: A, credentialGeneration: 2 }] })
    expect(state.slots).toEqual([personal, expect.objectContaining({ managedAccountId: A, credentialGeneration: 2, credentials: managed(A, 2, fakeToken('two')).credentials })])
    // Owned again: the next assignment change replaces it.
    await runtime.groupSync(sync(3, payload({ ...managed(B, 1, fakeToken('b')), number: 3 })))
    expect(state.slots.map(slot => slot.managedAccountId ?? slot.email)).toEqual(['me@example.com', B])
  })

  // PR #874 review: the same assignment again finds its slot without managed metadata; it must restore it, not reuse the receipt.
  it('restores a slot that lost its managed metadata when the same assignment is synced again', async () => {
    const { runtime, state } = fakeMachine([], null)
    const request = sync(1, payload(managed(A, 1, fakeToken('a'))))
    await runtime.groupSync(request)
    const { credentialType: _t, managedAccountId: _m, displayName: _d, credentialGeneration: _g, ...bare } = state.slots[0]!
    state.slots[0] = bare as typeof state.slots[0]
    await expect(runtime.groupSync(request)).resolves.toMatchObject({ reconciled: true, appliedCredentials: [{ managedAccountId: A, credentialGeneration: 1 }] })
    expect(state.slots).toEqual([expect.objectContaining({ email: managedSetupTokenEmail(A), credentialType: 'setup_token', managedAccountId: A, credentialGeneration: 1 })])
  })

  it('removes orphaned managed-format slots after a setup-token apply but keeps personal and bare synthetic slots', async () => {
    const C = '0b6f2c1e-1111-4a2b-8c3d-000000000003'
    const personal: Slot = { number: 1, email: 'me@example.com', usageStatus: 'ok', credentials: { claudeAiOauth: { accessToken: 'personal', refreshToken: 'r' } } }
    const { credentialType: _t, managedAccountId: _m, displayName: _d, credentialGeneration: _g, ...bare } = stored(C, 1, fakeToken('bare'), { number: 3 })
    const { runtime, state, calls } = fakeMachine([personal, stored(B, 4, fakeToken('orphan')), bare as Slot], 1)
    await expect(runtime.groupSync(sync(1, payload({ ...managed(A, 1, fakeToken('a')), number: 4 })))).resolves.toMatchObject({ reconciled: true })
    expect(state.slots.map(slot => slot.managedAccountId ?? slot.email)).toEqual(['me@example.com', managedSetupTokenEmail(C), A])
    expect(state.active).toBe(1)
    expect(calls.filter(call => call.args[0] === 'remove').map(call => call.args[1])).toEqual(['2'])
  })

  it('leaves an orphaned slot a running session is bound to for a later sync', async () => {
    const inUse = vi.fn(() => [B])
    const { runtime, state } = fakeMachine([stored(B, 4, fakeToken('orphan'))], null, { inUse })
    await expect(runtime.groupSync(sync(1, payload({ ...managed(A, 1, fakeToken('a')), number: 4 })))).resolves.toMatchObject({ reconciled: true })
    expect(state.slots.map(slot => slot.managedAccountId)).toEqual([B, A])
    inUse.mockReturnValue([])
    await expect(runtime.groupSync(sync(1, payload({ ...managed(A, 1, fakeToken('a')), number: 4 })))).resolves.toMatchObject({ reconciled: true })
    expect(state.slots.map(slot => slot.managedAccountId)).toEqual([A])
  })

  // PR #874 review: Desktop sees a complete receipt and never syncs again, so the session's end retries the removal.
  it('removes a slot kept for a running session once that session ended, leaving personal slots and the receipt alone', async () => {
    const personal: Slot = { number: 1, email: 'me@example.com', usageStatus: 'ok', credentials: { claudeAiOauth: { accessToken: 'personal', refreshToken: 'r' } } }
    const inUse = vi.fn(() => [A])
    const { runtime, state } = fakeMachine([personal], 1, { inUse })
    await runtime.groupSync(sync(1, payload({ ...managed(A, 1, fakeToken('a')), number: 2 })))
    await runtime.groupSync(sync(2, payload({ ...managed(B, 1, fakeToken('b')), number: 3 })))
    expect(state.slots.map(slot => slot.managedAccountId ?? slot.email)).toEqual(['me@example.com', A, B])
    inUse.mockReturnValue([])
    await runtime.releaseSetupTokenAccounts([A])
    expect(state.slots.map(slot => slot.managedAccountId ?? slot.email)).toEqual(['me@example.com', B])
    expect(state.active).toBe(1)
    await expect(runtime.groupReceipt('company-1', 'claude')).resolves.toMatchObject({ reconciled: true, generation: 2 })
  })

  it('does not reclaim on a session end while the assignment kill switch is on', async () => {
    const inUse = vi.fn(() => [A])
    const { runtime, state } = fakeMachine([], null, { inUse, env: { APLUS_SETUP_TOKEN_ASSIGNMENT_KILL_SWITCH: '1' } })
    await runtime.groupSync(sync(1, payload(managed(A, 1, fakeToken('a')))))
    await runtime.groupSync(sync(2, payload({ ...managed(B, 1, fakeToken('b')), number: 3 })))
    inUse.mockReturnValue([])
    await runtime.releaseSetupTokenAccounts([A])
    expect(state.slots.map(slot => slot.managedAccountId)).toEqual([A, B])
  })

  it.each(['replace', 'merge'] as const)('keeps its managed setup-tokens owned through a manual OAuth %s apply and still revokes them', async applyMode => {
    const personal: Slot = { number: 1, email: 'me@example.com', usageStatus: 'ok', credentials: { claudeAiOauth: { accessToken: 'personal', refreshToken: 'r' } } }
    const { runtime, state } = fakeMachine([personal], 1)
    await runtime.groupSync(sync(1, payload(managed(A, 1, fakeToken('one')))))
    // The manual apply invalidates the group journal first; whether its own import then succeeds does not matter here.
    await runtime.apply({ provider: 'claude', applyMode, payload: payload() }).catch(() => undefined)
    await expect(runtime.groupSync(sync(2, null))).resolves.toMatchObject({ reconciled: true })
    expect(state.slots.map(slot => slot.managedAccountId ?? slot.email)).toEqual(['me@example.com'])
  })

  // Saycode specs/claude-setup-token-managed-sync R3: a refused apply must not have imported its new accounts first.
  it('refuses an unowned managed slot before importing any new account of the same payload', async () => {
    const { credentialType: _t, managedAccountId: _m, displayName: _d, credentialGeneration: _g, ...bare } = stored(A, 1, fakeToken('personal'))
    const { runtime, state, calls } = fakeMachine([bare as Slot], 2)
    const before = structuredClone(state.slots)
    await expect(runtime.groupSync(sync(1, payload(managed(A, 2, fakeToken('org')), { ...managed(B, 1, fakeToken('b')), number: 3 }))))
      .rejects.toMatchObject({ message: expect.stringContaining('AI_GROUP_CREDENTIAL_CONFLICT'), failureCause: 'not-owned' })
    expect(state.slots).toEqual(before)
    expect(calls.some(call => call.args[0] === 'import')).toBe(false)
  })

  it('refuses a stale managed generation before importing any new account of the same payload', async () => {
    const { runtime, state, calls } = fakeMachine([], null)
    await runtime.groupSync(sync(2, payload(managed(A, 2, fakeToken('two')))))
    const before = structuredClone(state.slots)
    calls.length = 0
    await expect(runtime.groupSync(sync(3, payload(managed(A, 1, fakeToken('one')), { ...managed(B, 1, fakeToken('b')), number: 3 }))))
      .rejects.toThrow('AI_GROUP_GENERATION_STALE')
    expect(state.slots).toEqual(before)
    expect(calls.some(call => call.args[0] === 'import')).toBe(false)
  })

  it('fences stale and conflicting generations against stored metadata', async () => {
    const { runtime, state } = fakeMachine([], null)
    await runtime.groupSync(sync(2, payload(managed(A, 2, fakeToken('two')))))
    await expect(runtime.groupSync(sync(3, payload(managed(A, 1, fakeToken('one')))))).rejects.toThrow('AI_GROUP_GENERATION_STALE')
    await expect(runtime.groupSync(sync(4, payload(managed(A, 2, fakeToken('other')))))).rejects.toThrow('AI_GROUP_GENERATION_CONFLICT')
    expect(state.slots[0]!.credentials).toEqual(managed(A, 2, fakeToken('two')).credentials)
  })

  it('does not acknowledge a replacement whose stored credential is still the old one', async () => {
    const { runtime, state } = fakeMachine([], null, { ignoreForce: true })
    await runtime.groupSync(sync(1, payload(managed(A, 1, fakeToken('old')))))
    await expect(runtime.groupSync(sync(2, payload(managed(A, 2, fakeToken('new')))))).rejects.toThrow('CLAUDE_APPLY_VERIFICATION_FAILED')
    expect(state.slots[0]!.credentials).toEqual(managed(A, 1, fakeToken('old')).credentials)
    expect(await runtime.groupReceipt('company-1', 'claude')).toMatchObject({ generation: 2, reconciled: false })
  })

  it.each(['unmarked', 'missing'] as const)('needs action on an %s runtime before any install or write', async runtimeKind => {
    const { runtime, calls, state } = fakeMachine([], null, { runtime: runtimeKind })
    await expect(runtime.groupSync(sync(1, payload(managed(A, 1, fakeToken('a')))))).rejects.toThrow('CLAUDE_SETUP_TOKEN_UNSUPPORTED')
    expect(installs(calls)).toEqual([])
    expect(state.slots).toEqual([])
    const capabilities = await runtime.capabilities()
    expect(capabilities).toMatchObject({ groupAssignmentVersion: 1, newSessionProfileBinding: false })
    expect(capabilities).not.toHaveProperty('setupTokenSessionBindingVersion')
    expect(capabilities).not.toHaveProperty('setupTokenVersion')
  })

  it('advertises setup-token capability only for the marked runtime', async () => {
    expect(await fakeMachine([], null).runtime.capabilities()).toMatchObject({ setupTokenVersion: 1, setupTokenStatusVersion: 1 })
  })

  it('advertises shared-machine capability and binds machine group sync to this daemon', async () => {
    const { runtime } = fakeMachine([], null, { machineId: 'machine-1' })
    expect(await runtime.capabilities('machine-1')).toHaveProperty('sharedMachineAssignmentVersion', 1)
    const { userId: _userId, ...userSync } = sync(1, payload(managed(A, 1, fakeToken('machine'))))
    const machineSync = { ...userSync, principalType: 'machine' as const, machineId: 'machine-1' }
    await expect(runtime.groupSync(machineSync)).resolves.toMatchObject({ principalType: 'machine', machineId: 'machine-1', reconciled: true })
    await expect(runtime.groupReceipt('company-1', 'claude', { principalType: 'machine', machineId: 'machine-1' })).resolves.toMatchObject({ principalType: 'machine', machineId: 'machine-1', reconciled: true })
    await expect(runtime.groupSync({ ...machineSync, machineId: 'other-machine' })).rejects.toThrow('AI_GROUP_MACHINE_MISMATCH')
  })

  it('reports secret-free setup-token status separately from usage', async () => {
    const { runtime } = fakeMachine([stored(A, 1, fakeToken('a'), { number: 1, usageStatus: 'relogin_required' })], 1)
    const status = await runtime.status({ provider: 'claude' }) as Record<string, unknown>
    expect(status.setupToken).toEqual(setupTokenRuntimeStatus([{ number: 1, email: managedSetupTokenEmail(A), usageStatus: 'relogin_required' }], 1))
    expect(status).toMatchObject({ activeAccountStatus: 'unknown', reloginRequiredAccountCount: 0 })
    expect(JSON.stringify(status)).not.toContain('sk-ant-oat01')
  })

  it('gates personal CAS and signed collector capabilities on the actual provider and trusted context', async () => {
    const capabilities={version:1,artifact:'saycode-setup-token-runtime-v1',managedAccountMetadata:true,setupTokenObservation:true,durableProbeBudget:true,personalProbeVersion:1,organizationCollectorVersion:1}
    const env={HAPPY_APLUS_STUDIO_ORIGIN:'https://studio.test'}
    const der=generateKeyPairSync('ed25519').publicKey.export({type:'spki',format:'der'}) as Buffer
    const key={version:1,type:'claude-collector-v1',algorithm:'Ed25519',keyId:createHash('sha256').update(der).digest('hex'),publicKeyBase64:der.toString('base64'),audience:'claude-collector-v1@https://studio.test'}
    const fetcher=vi.spyOn(globalThis,'fetch').mockResolvedValue(new Response(JSON.stringify(key)))
    try {
      const supported=await fakeMachine([],null,{env,capabilities,binding:false}).runtime.capabilities('machine')
      expect(supported).toMatchObject({tokenProbeVersion:1,collectorProbeVersion:1,newSessionProfileBinding:false})
      expect(String(fetcher.mock.calls[0][0])).toBe('https://studio.test/api/claude-collector/public-key')
      expect(fetcher.mock.calls[0][1]).not.toHaveProperty('headers')
      const noConfig=await fakeMachine([],null,{capabilities}).runtime.capabilities('machine')
      expect(noConfig).toHaveProperty('tokenProbeVersion',1)
      expect(noConfig).not.toHaveProperty('collectorProbeVersion')
      const old=await fakeMachine([],null).runtime.capabilities('machine')
      expect(old).not.toHaveProperty('tokenProbeVersion')
      fetcher.mockResolvedValue(new Response('{}',{status:503}))
      expect(await fakeMachine([],null,{env,capabilities}).runtime.capabilities('machine')).not.toHaveProperty('collectorProbeVersion')
    }finally{fetcher.mockRestore()}
  })

  it.each(['https://user:pass@studio.test', 'https://studio.test/path', 'https://studio.test?tenant=other', 'https://studio.test#fragment'])(
    'refuses malformed configured collector origin %s before fetching keys', async (origin) => {
      const fetcher = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected key request'))
      try {
        const capabilities = { version: 1, artifact: 'saycode-setup-token-runtime-v1', organizationCollectorVersion: 1 }
        const { runtime } = fakeMachine([], null, { env: { HAPPY_APLUS_STUDIO_ORIGIN: origin }, capabilities, binding: false })
        expect(await runtime.capabilities('machine')).not.toHaveProperty('collectorProbeVersion')
        expect(fetcher).not.toHaveBeenCalled()
      } finally { fetcher.mockRestore() }
    },
  )

  describe('new-session binding', () => {
    const selection = (overrides: Record<string, unknown> = {}) => ({ kind: 'claude-setup-token' as const, managedAccountId: A,
      groupScope: 'company-1', credentialGeneration: 1, bindingGrant: bindingGrant(overrides) })
    // The slot is installed by this scope's group-sync for user-1, so the journal proves ownership.
    async function assigned(options: Parameters<typeof fakeMachine>[2] = {}, initial: Slot[] = [], active: number | null = null) {
      const machine = fakeMachine(initial, active, options)
      await machine.runtime.groupSync(sync(1, payload(managed(A, 1, fakeToken('a')))))
      return machine
    }

    function provenSelection(token = fakeToken('a'), credentialGeneration = 1, machineId = 'machine-1') {
      const nonce = randomUUID()
      const tokenProof = createHmac('sha256', token).update(JSON.stringify([
        'claude-setup-token-credential-proof-v1', 'company-1', 'user-1', machineId, A, nonce,
      ])).digest('hex')
      return { ...selection({ nonce, tokenProof, credentialGeneration, machineId }), credentialGeneration, credentialProofVersion: 1 as const }
    }

    it('allows a newly registered current PC with its own grant and the same token despite the prior applying PC', async () => {
      const original = await assigned({ machineId: 'machine-1' })
      const originalEnv = await original.runtime.sessionEnvironment('claude', provenSelection())
      const oldResume = readSetupTokenResumeSelection(captureSaycodeAgentEnvironment(originalEnv))!
      const registered = fakeMachine(original.state.slots, original.state.active, { files: original.files, machineId: 'machine-new' })
      const current = provenSelection(fakeToken('a'), 1, 'machine-new')
      await expect(registered.runtime.sessionEnvironment('claude', provenSelection(fakeToken('wrong'), 1, 'machine-new'))).rejects.toThrow('CLAUDE_SETUP_TOKEN_BINDING_TOKEN_MISMATCH')
      const env = await registered.runtime.sessionEnvironment('claude', current)
      expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe(fakeToken('a'))
      const resume = readSetupTokenResumeSelection(captureSaycodeAgentEnvironment(env))!
      expect(resume.binding.machineId).toBe('machine-new')
      expect(await registered.runtime.sessionEnvironment('claude', resume.selection, resume.binding)).toHaveProperty('CLAUDE_CODE_OAUTH_TOKEN', fakeToken('a'))
      await expect(registered.runtime.sessionEnvironment('claude', provenSelection())).rejects.toThrow('CLAUDE_SETUP_TOKEN_BINDING_UNAVAILABLE')
      await expect(registered.runtime.sessionEnvironment('claude', oldResume.selection, oldResume.binding)).rejects.toThrow('CLAUDE_SETUP_TOKEN_BINDING_UNAVAILABLE')
      const journal = JSON.parse(original.files.get(join('/home', 'operator', '.happy', 'ai-credential-groups.json'))!)
      expect(journal.entries[0].appliedMachineId).toBe('machine-1')
      await registered.runtime.groupSync(sync(2, null))
      await expect(registered.runtime.sessionEnvironment('claude', resume.selection, resume.binding)).rejects.toThrow('CLAUDE_SETUP_TOKEN_BINDING_UNAVAILABLE')
    })

    it.each(['another-user', 'another-company', 'revoked'] as const)('keeps %s slots excluded even with a current-PC proof and an old applying PC', async kind => {
      const { runtime, files } = await assigned()
      const path = join('/home', 'operator', '.happy', 'ai-credential-groups.json')
      const journal = JSON.parse(files.get(path)!)
      journal.entries[0].appliedMachineId = 'previous-machine'
      if (kind === 'another-user') journal.entries[0].userId = 'another-user'
      if (kind === 'another-company') journal.entries[0].scope = 'another-company'
      if (kind === 'revoked') journal.entries[0].desired = []
      files.set(path, JSON.stringify(journal))
      await expect(runtime.sessionEnvironment('claude', provenSelection())).rejects.toThrow('CLAUDE_SETUP_TOKEN_BINDING_UNAVAILABLE')
    })

    it('rejects a proof on a daemon whose current PC identity differs, including a recorded resume', async () => {
      const { runtime } = await assigned()
      const env = await runtime.sessionEnvironment('claude', provenSelection())
      const resume = readSetupTokenResumeSelection(captureSaycodeAgentEnvironment(env))!
      await expect(runtime.sessionEnvironment('claude', resume.selection, { ...resume.binding, machineId: 'machine-other' })).rejects.toThrow('CLAUDE_SETUP_TOKEN_BINDING_UNAVAILABLE')
    })

    it('uses the same actual token despite a metadata-only generation difference and preserves its proof on resume', async () => {
      const { runtime } = await assigned()
      const environment = await runtime.sessionEnvironment('claude', provenSelection(fakeToken('a'), 2))
      expect(environment.CLAUDE_CODE_OAUTH_TOKEN).toBe(fakeToken('a'))
      const resume = readSetupTokenResumeSelection(captureSaycodeAgentEnvironment(environment))!
      expect(resume.binding).toHaveProperty('tokenProof')
      expect(await runtime.sessionEnvironment('claude', resume.selection, resume.binding)).toHaveProperty('CLAUDE_CODE_OAUTH_TOKEN', fakeToken('a'))
    })
    it('recognizes the same token already held by this scope when a new credential set gives it another managed id', async () => {
      const { runtime } = await assigned()
      const nonce = randomUUID()
      const tokenProof = createHmac('sha256', fakeToken('a')).update(JSON.stringify([
        'claude-setup-token-credential-proof-v1', 'company-1', 'user-1', 'machine-1', B, nonce,
      ])).digest('hex')
      const chosen = { ...selection({ managedAccountId: B, tokenProof, nonce }), managedAccountId: B, credentialProofVersion: 1 as const }
      const environment = await runtime.sessionEnvironment('claude', chosen)
      expect(environment.CLAUDE_CODE_OAUTH_TOKEN).toBe(fakeToken('a'))
      const resume = readSetupTokenResumeSelection(captureSaycodeAgentEnvironment(environment))!
      expect(await runtime.sessionEnvironment('claude', resume.selection, resume.binding)).toHaveProperty('CLAUDE_CODE_OAUTH_TOKEN', fakeToken('a'))
      await runtime.groupSync(sync(2, payload(managed(B, 1, fakeToken('different')))))
      await expect(runtime.sessionEnvironment('claude', resume.selection, resume.binding)).rejects.toThrow('CLAUDE_SETUP_TOKEN_BINDING_TOKEN_MISMATCH')
    })

    it('accepts the current token while metadata reconciliation remains pending', async () => {
      const { runtime, files } = await assigned()
      const path = join('/home', 'operator', '.happy', 'ai-credential-groups.json')
      const journal = JSON.parse(files.get(path)!)
      journal.entries[0].pending = true
      files.set(path, JSON.stringify(journal))
      expect(await runtime.sessionEnvironment('claude', provenSelection())).toHaveProperty('CLAUDE_CODE_OAUTH_TOKEN', fakeToken('a'))
    })

    it('excludes a revoked token retained by an active session from the current desired candidates', async () => {
      const { runtime, state } = await assigned({ inUse: () => [A] })
      await runtime.groupSync(sync(2, payload(managed(B, 1, fakeToken('b')))))
      expect(state.slots.some(slot => slot.managedAccountId === A)).toBe(true)
      await expect(runtime.sessionEnvironment('claude', provenSelection())).rejects.toThrow('CLAUDE_SETUP_TOKEN_BINDING_TOKEN_MISMATCH')
    })

    // Saycode specs/managed-account-session-continuation: a proven binding's removed account surfaces as TOKEN_MISMATCH, not UNAVAILABLE.
    it('moves a proven session whose account a group sync removed onto an assigned account at resume', async () => {
      const { runtime } = await assigned()
      const environment = await runtime.sessionEnvironment('claude', provenSelection())
      const recorded = environment.HAPPY_AI_AUTH_SETUP_TOKEN_BINDING
      const resume = readSetupTokenResumeSelection(captureSaycodeAgentEnvironment(environment))!
      expect(resume.binding).toHaveProperty('tokenProof')
      await runtime.groupSync(sync(2, payload(managed(B, 1, fakeToken('b')))))
      const next = { CLAUDE_CODE_OAUTH_TOKEN: fakeToken('b') }
      const rebind = vi.fn(async () => ({ ok: true as const, environment: next }))
      expect(await resumeSetupTokenEnvironment({ sessionId: 's', recorded, resolve: () => runtime.sessionEnvironment('claude', resume.selection, resume.binding), rebind }))
        .toEqual({ environment: next, rebound: true })
      expect(rebind).toHaveBeenCalledWith('s', recorded)
    })

    it('rejects a different actual token even when its managed id and generation still match the server', async () => {
      const { runtime, state } = await assigned()
      state.slots[0]!.credentials = { claudeAiOauth: { accessToken: fakeToken('tampered') } }
      await expect(runtime.sessionEnvironment('claude', provenSelection())).rejects.toThrow('CLAUDE_SETUP_TOKEN_BINDING_TOKEN_MISMATCH')
    })

    it('does not silently accept an old grant when the caller requires token-value verification', async () => {
      const { runtime } = await assigned()
      await expect(runtime.sessionEnvironment('claude', { ...selection(), credentialProofVersion: 1 } as never)).rejects.toThrow('CLAUDE_SETUP_TOKEN_BINDING_UNAVAILABLE')
    })
    it('rechecks a proven token at actual launch and refuses replacement without starting the process', async () => {
      const { runtime, state } = await assigned()
      const environment = await runtime.sessionEnvironment('claude', provenSelection())
      state.slots[0]!.credentials = { claudeAiOauth: { accessToken: fakeToken('changed-after-prepare') } }
      const start = vi.fn()
      await expect(runtime.launchSession(environment, start)).rejects.toThrow('CLAUDE_SETUP_TOKEN_BINDING_TOKEN_MISMATCH')
      expect(start).not.toHaveBeenCalled()
    })

    it('does not let proof bypass disabled accounts or revoked group ownership', async () => {
      const { runtime, state } = await assigned()
      state.slots[0]!.disabled = true
      await expect(runtime.sessionEnvironment('claude', provenSelection())).rejects.toThrow('CLAUDE_SETUP_TOKEN_BINDING_UNAVAILABLE')
      state.slots[0]!.disabled = false
      await runtime.groupSync(sync(2, null))
      await expect(runtime.sessionEnvironment('claude', provenSelection())).rejects.toThrow('CLAUDE_SETUP_TOKEN_BINDING_UNAVAILABLE')
    })

    it('binds a verified grant to only that token, records signed provenance without secrets, and never switches', async () => {
      const personal: Slot = { number: 1, email: 'me@example.com', usageStatus: 'ok', credentials: { claudeAiOauth: { accessToken: 'personal' } } }
      const { runtime, state, calls, files } = await assigned({}, [personal], 1)
      const chosen = selection()
      const env = await runtime.sessionEnvironment('claude', chosen)
      expect(env).toMatchObject({ CLAUDE_CODE_OAUTH_TOKEN: fakeToken('a'), HAPPY_AI_AUTH_SOURCE: 'org-bundle', ANTHROPIC_API_KEY: '', ANTHROPIC_BASE_URL: '' })
      const record = JSON.parse(env.HAPPY_AI_AUTH_SETUP_TOKEN_BINDING!)
      expect(record).toMatchObject({ version: 1, managedAccountId: A, credentialGeneration: 1, groupScope: 'company-1', companyId: 'company-1',
        userId: 'user-1', machineId: 'machine-1', keyId: signing.keyId })
      expect(env.HAPPY_AI_AUTH_SETUP_TOKEN_BINDING).not.toMatch(/sk-ant|\./)
      expect(env.HAPPY_AI_AUTH_SETUP_TOKEN_BINDING).not.toContain(chosen.bindingGrant.split('.')[1]!)
      expect([...files.values()].join('\n')).not.toContain(chosen.bindingGrant)
      expect(state.active).toBe(1)
      expect(calls.some(call => call.args[0] === 'switch')).toBe(false)
      expect(inference(calls)).toEqual([])
    })

    it('lets exactly one of two concurrent spawns consume the same grant; distinct grants for one account both bind', async () => {
      const { runtime } = await assigned()
      const chosen = selection()
      const results = await Promise.allSettled([runtime.sessionEnvironment('claude', chosen), runtime.sessionEnvironment('claude', chosen)])
      expect(results.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected'])
      expect(String((results.find(result => result.status === 'rejected') as PromiseRejectedResult).reason)).toContain('CLAUDE_SETUP_TOKEN_BINDING_REPLAYED')
      const both = await Promise.all([runtime.sessionEnvironment('claude', selection()), runtime.sessionEnvironment('claude', selection())])
      expect(new Set(both.map(env => JSON.parse(env.HAPPY_AI_AUTH_SETUP_TOKEN_BINDING!).nonce)).size).toBe(2)
    })

    it.each([[], { unexpected: NOW + 60_000 }, { [A]: -1 }])('refuses malformed nonce ledger entries: %j', async (nonces) => {
      const { runtime, files } = await assigned()
      const path = join('/home', 'operator', '.happy', 'setup-token-binding-nonces.json')
      const corrupt = JSON.stringify({ version: 1, nonces })
      files.set(path, corrupt)
      await expect(runtime.sessionEnvironment('claude', selection())).rejects.toThrow('CLAUDE_SETUP_TOKEN_BINDING_LEDGER_INVALID')
      expect(files.get(path)).toBe(corrupt)
    })

    it('flushes the nonce file before rename and its directory before returning the token', async () => {
      const { runtime, syncEvents } = await assigned()
      await runtime.sessionEnvironment('claude', selection())
      expect(syncEvents).toEqual([
        'file:' + join('/home', 'operator', '.happy', 'setup-token-binding-nonces.json.happy-tmp'),
        'rename:' + join('/home', 'operator', '.happy', 'setup-token-binding-nonces.json'),
        'directory:' + join('/home', 'operator', '.happy'), 'directory:' + join('/home', 'operator'),
      ])
    })

    it.each(['missing', 'file-fails', 'directory-fails'] as const)('returns no token when nonce durability is %s', async (durability) => {
      const { runtime, files, state } = await assigned({ durability })
      const chosen = selection()
      await expect(runtime.sessionEnvironment('claude', chosen)).rejects.toThrow('CLAUDE_SETUP_TOKEN_BINDING_UNAVAILABLE')
      expect(files.has(join('/home', 'operator', '.happy', 'setup-token-binding-nonces.json.happy-tmp'))).toBe(false)
      const restarted = fakeMachine(state.slots, state.active, { files })
      if (durability === 'directory-fails') {
        await expect(restarted.runtime.sessionEnvironment('claude', chosen)).rejects.toThrow('CLAUDE_SETUP_TOKEN_BINDING_REPLAYED')
      } else {
        expect(files.has(join('/home', 'operator', '.happy', 'setup-token-binding-nonces.json'))).toBe(false)
        await expect(restarted.runtime.sessionEnvironment('claude', chosen)).resolves.toHaveProperty('CLAUDE_CODE_OAUTH_TOKEN')
      }
    })

    it('rejects a grant that expires while the slot is read, before burning its nonce', async () => {
      const clock = { now: NOW }
      const { runtime, files } = await assigned({ clock, advanceOnExport: 60_000 })
      const chosen = selection()
      await expect(runtime.sessionEnvironment('claude', chosen)).rejects.toThrow('CLAUDE_SETUP_TOKEN_BINDING_EXPIRED')
      expect(files.has(join('/home', 'operator', '.happy', 'setup-token-binding-nonces.json'))).toBe(false)
    })

    it('rejects a grant that expires during the nonce write: the nonce is burned and no token env is returned', async () => {
      const clock = { now: NOW }
      const { runtime } = await assigned({ clock, advanceOnNonceWrite: 60_000 })
      const chosen = selection()
      await expect(runtime.sessionEnvironment('claude', chosen)).rejects.toThrow('CLAUDE_SETUP_TOKEN_BINDING_EXPIRED')
      clock.now = NOW
      await expect(runtime.sessionEnvironment('claude', chosen)).rejects.toThrow('CLAUDE_SETUP_TOKEN_BINDING_REPLAYED')
    })

    it('resumes from a record without any fresh-grant lifetime check', async () => {
      const clock = { now: NOW }
      const { runtime } = await assigned({ clock })
      const env = await runtime.sessionEnvironment('claude', selection())
      const resume = readSetupTokenResumeSelection(captureSaycodeAgentEnvironment(env))!
      clock.now = NOW + 24 * 3600_000
      expect((await runtime.sessionEnvironment('claude', resume.selection, resume.binding)).CLAUDE_CODE_OAUTH_TOKEN).toBe(fakeToken('a'))
    })

    it('makes each grant one-use, durably across a daemon restart', async () => {
      const { runtime, files, state } = await assigned()
      const chosen = selection()
      await runtime.sessionEnvironment('claude', chosen)
      await expect(runtime.sessionEnvironment('claude', chosen)).rejects.toThrow('CLAUDE_SETUP_TOKEN_BINDING_REPLAYED')
      const restarted = fakeMachine(state.slots, state.active, { files })
      await expect(restarted.runtime.sessionEnvironment('claude', chosen)).rejects.toThrow('CLAUDE_SETUP_TOKEN_BINDING_REPLAYED')
    })

    it.each([
      ['no grant', { bindingGrant: undefined }, {}],
      ['a grant for another user than the assignment', {}, { userId: 'user-2' }],
      ['a grant for another machine', {}, { machineId: 'machine-2' }],
      ['a grant for another account', {}, { managedAccountId: B }],
      ['a grant for another scope', {}, { groupScope: 'company-2' }],
      ['a grant for another generation', {}, { credentialGeneration: 2 }],
      ['an expired grant', {}, { expiresAt: NOW }],
      ['a collector grant type', {}, { type: 'claude-collector-v1' }],
    ] as const)('refuses %s', async (_label, selectionOverrides, claimOverrides) => {
      const { runtime } = await assigned()
      await expect(runtime.sessionEnvironment('claude', { ...selection(claimOverrides), ...selectionOverrides })).rejects.toThrow('CLAUDE_SETUP_TOKEN_BINDING_UNAVAILABLE')
    })

    it('refuses without a configured trusted origin, for a personal slot, and for another scope', async () => {
      const unconfigured = await assigned({ binding: false })
      await expect(unconfigured.runtime.sessionEnvironment('claude', selection())).rejects.toThrow('CLAUDE_SETUP_TOKEN_BINDING_UNAVAILABLE')
      const personal = fakeMachine([stored(A, 1, fakeToken('a'))], null)
      await expect(personal.runtime.sessionEnvironment('claude', selection())).rejects.toThrow('CLAUDE_SETUP_TOKEN_BINDING_UNAVAILABLE')
      const { runtime } = await assigned()
      await expect(runtime.sessionEnvironment('claude', { ...selection({ groupScope: 'company-2' }), groupScope: 'company-2' })).rejects.toThrow('CLAUDE_SETUP_TOKEN_BINDING_UNAVAILABLE')
    })

    it('refuses once the assignment is revoked or still pending', async () => {
      const revoked = await assigned()
      await revoked.runtime.groupSync({ ...sync(2, null as never), payload: null })
      await expect(revoked.runtime.sessionEnvironment('claude', selection())).rejects.toThrow('CLAUDE_SETUP_TOKEN_BINDING_UNAVAILABLE')
      const pending = await assigned({ ignoreForce: true })
      await expect(pending.runtime.groupSync(sync(2, payload(managed(A, 2, fakeToken('b')))))).rejects.toThrow()
      await expect(pending.runtime.sessionEnvironment('claude', selection())).rejects.toThrow('CLAUDE_SETUP_TOKEN_BINDING_UNAVAILABLE')
    })

    it.each([
      ['a disabled slot', (state: { slots: Slot[]; active: number | null }) => { state.slots[0]!.disabled = true }],
      ['a slot without managed metadata', (state: { slots: Slot[]; active: number | null }) => { delete state.slots[0]!.managedAccountId }],
      ['a removed slot', (state: { slots: Slot[]; active: number | null }) => { state.slots.length = 0; state.active = null }],
    ] as const)('fails closed for %s', async (_label, mutate) => {
      const { runtime, state } = await assigned()
      mutate(state)
      await expect(runtime.sessionEnvironment('claude', selection())).rejects.toThrow('CLAUDE_SETUP_TOKEN_BINDING_UNAVAILABLE')
    })

    it('fails closed on an unmarked runtime and for a non-Claude agent', async () => {
      const { runtime } = fakeMachine([stored(A, 1, fakeToken('a'))], null, { runtime: 'unmarked' })
      await expect(runtime.sessionEnvironment('claude', selection())).rejects.toThrow('CLAUDE_SETUP_TOKEN_UNSUPPORTED')
      const marked = await assigned()
      await expect(marked.runtime.sessionEnvironment('codex', selection())).rejects.toThrow('CLAUDE_SETUP_TOKEN_BINDING_UNAVAILABLE')
    })


    it('wins over inherited and requested credentials on spawn (plain and tmux) and resumes from the record after a restart', async () => {
      const { runtime, state, files } = await assigned()
      const chosen = selection()
      const managedEnv = await runtime.sessionEnvironment('claude', chosen)
      const inherited = { ANTHROPIC_API_KEY: 'sk-ant-api-INHERITED', CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-INHERITED', ANTHROPIC_MODEL: 'opus',
        HAPPY_AI_AUTH_SETUP_TOKEN_BINDING: '{"forged":true}', HAPPY_AI_AUTH_SOURCE: 'personal-subscription' }
      const requested = buildSpawnRequestEnvironment({}, { ANTHROPIC_BASE_URL: 'https://proxy.invalid', ANTHROPIC_AUTH_TOKEN: 'x', HAPPY_AI_AUTH_SETUP_TOKEN_BINDING: '{}' })
      // Both run.ts spawn paths build exactly this env (tmux passes every key with -e, so '' overwrites server values).
      const child = applyAppliedAiAuthSourceEnv(buildManagedSessionSpawnEnvironment(inherited, requested, managedEnv), true)
      expect(child).toMatchObject({ CLAUDE_CODE_OAUTH_TOKEN: fakeToken('a'), ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', ANTHROPIC_BASE_URL: '',
        ANTHROPIC_MODEL: 'opus', HAPPY_AI_AUTH_SOURCE: 'org-bundle' })
      expect(verifyAiAuthSelection(chosen, child).rejection).toBeUndefined()
      // sessions.json keeps only the captured record; a restarted daemon rehydrates and resumes from it, no grant needed.
      const persisted = captureSaycodeAgentEnvironment(child)!
      expect(JSON.stringify(persisted)).not.toMatch(/sk-ant/)
      expect(JSON.stringify(persisted)).not.toContain(chosen.bindingGrant)
      const restored = captureSaycodeAgentEnvironment(JSON.parse(JSON.stringify(persisted)))
      const resume = readSetupTokenResumeSelection(restored)!
      expect(resume.selection).not.toHaveProperty('bindingGrant')
      const restarted = fakeMachine(state.slots, state.active, { files })
      const resumedManaged = await restarted.runtime.sessionEnvironment('claude', resume.selection, resume.binding)
      const resumed = overlayManagedCredentialEnvironment(buildResumedSessionSpawnEnvironment({ inherited, explicit: {},
        runtime: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-REQUESTED', ANTHROPIC_API_KEY: 'k' }, agentEnvironment: restored, sessionId: 's1' }), resumedManaged)
      expect(resumed).toMatchObject({ CLAUDE_CODE_OAUTH_TOKEN: fakeToken('a'), ANTHROPIC_API_KEY: '', HAPPY_AI_AUTH_SETUP_TOKEN_BINDING: persisted.HAPPY_AI_AUTH_SETUP_TOKEN_BINDING })
      // A token replacement makes the same resume stale; a revocation makes it unavailable. Never the default.
      await restarted.runtime.groupSync(sync(2, payload(managed(A, 2, fakeToken('replaced')))))
      await expect(restarted.runtime.sessionEnvironment('claude', resume.selection, resume.binding)).rejects.toThrow('CLAUDE_SETUP_TOKEN_BINDING_STALE')
      await restarted.runtime.groupSync({ ...sync(3, null as never), payload: null })
      await expect(restarted.runtime.sessionEnvironment('claude', resume.selection, resume.binding)).rejects.toThrow('CLAUDE_SETUP_TOKEN_BINDING_UNAVAILABLE')
    })

    it('refuses a resume whose recorded owner no longer holds the assignment', async () => {
      const { runtime } = await assigned()
      const env = await runtime.sessionEnvironment('claude', selection())
      const resume = readSetupTokenResumeSelection(captureSaycodeAgentEnvironment(env))!
      if (isMachineSetupTokenBinding(resume.binding)) throw new Error('expected user binding')
      await expect(runtime.sessionEnvironment('claude', resume.selection, { ...resume.binding, userId: 'user-2' })).rejects.toThrow('CLAUDE_SETUP_TOKEN_BINDING_UNAVAILABLE')
      await expect(runtime.sessionEnvironment('claude', resume.selection, { ...resume.binding, credentialGeneration: 2 })).rejects.toThrow('CLAUDE_SETUP_TOKEN_BINDING_UNAVAILABLE')
    })

    // Saycode specs/claude-org-personal-coexistence I: the daemon enforces the requirement itself, binding support or not.
    it('advertises the organization-only resume requirement on every daemon that enforces it', async () => {
      for (const machine of [fakeMachine([], null), fakeMachine([], null, { binding: false }), fakeMachine([], null, { runtime: 'unmarked' })]) {
        expect(await machine.runtime.capabilities()).toMatchObject({ setupTokenResumeRequirementVersion: 1 })
      }
    })

    // Saycode specs/unbound-session-org-resume: Desktop mints a resume grant only for a daemon that takes one.
    it('advertises that a resume takes a fresh organization grant only where a grant can be verified', async () => {
      expect(await fakeMachine([], null).runtime.capabilities()).toMatchObject({ newSessionProfileBinding: true, setupTokenResumeSelectionVersion: 1 })
      expect(await fakeMachine([], null, { binding: false }).runtime.capabilities()).not.toHaveProperty('setupTokenResumeSelectionVersion')
    })

    it('advertises binding only with the marked runtime and a verifiable Studio key', async () => {
      expect(await fakeMachine([], null).runtime.capabilities()).toMatchObject({ newSessionProfileBinding: true, setupTokenSessionBindingVersion: 1 })
      for (const machine of [fakeMachine([], null, { binding: false }), fakeMachine([], null, { runtime: 'unmarked' })]) {
        const capabilities = await machine.runtime.capabilities()
        expect(capabilities).toMatchObject({ newSessionProfileBinding: false })
        expect(capabilities).not.toHaveProperty('setupTokenSessionBindingVersion')
      }
    })

    // Desktop shows "update the app" for a refusal without a reason; none of these is fixed by an update.
    it.each(['COMMAND_TIMEOUT', 'COMMAND_CANCELLED', 'COMMAND_FAILED'])('reports a failed probe separately and retries after %s', async kind => {
      const { runtime, execFile } = fakeMachine([], null)
      execFile.mockRejectedValueOnce(new AiCredentialRuntimeError(kind))
      expect(await runtime.capabilities()).toMatchObject({
        newSessionProfileBinding: false, newSessionProfileBindingReason: 'TOKEN_RUNTIME_PROBE_FAILED',
      })
      expect(await runtime.capabilities()).toMatchObject({ newSessionProfileBinding: true })
    })

    it('names why it cannot bind a new session', async () => {
      expect(await fakeMachine([], null).runtime.capabilities()).not.toHaveProperty('newSessionProfileBindingReason')
      for (const [options, reason] of [
        [{ runtime: 'missing' }, 'TOKEN_RUNTIME_MISSING'],
        [{ runtime: 'unmarked' }, 'TOKEN_RUNTIME_PROBE_FAILED'], // The command itself fails on this build.
        [{ capabilities: { version: 1 } }, 'TOKEN_RUNTIME_UNSUPPORTED'],
        [{ binding: false }, 'STUDIO_ORIGIN_MISSING'],
        [{ binding: 'key-unavailable' }, 'BINDING_KEY_UNAVAILABLE'],
      ] as const) {
        expect(await fakeMachine([], null, options).runtime.capabilities()).toMatchObject({ newSessionProfileBinding: false, newSessionProfileBindingReason: reason })
      }
    })
  })

  describe('unbound Claude launches and resumes on an org-managed default', () => {
    it('refuses a launch or resume without a binding when the active default is a managed setup-token slot', async () => {
      // An empty machine activates the first managed slot, so the machine default is org material.
      const { runtime, state } = fakeMachine([], null)
      await runtime.groupSync(sync(1, payload(managed(A, 1, fakeToken('a')))))
      expect(state.active).toBe(1)
      // A new launch (Desktop, agent facade, automation, fork) and a resume without a record share this path.
      await expect(runtime.sessionEnvironment('claude')).rejects.toThrow('CLAUDE_SETUP_TOKEN_SELECTION_REQUIRED')
      await expect(runtime.sessionEnvironment(undefined)).rejects.toThrow('CLAUDE_SETUP_TOKEN_SELECTION_REQUIRED')
      // Other agents are unaffected.
      expect(await runtime.sessionEnvironment('codex')).toEqual({})
    })

    it('refuses an unbound launch while a personal account is active if an assignment desires a managed setup-token', async () => {
      const personal: Slot = { number: 1, email: 'me@example.com', usageStatus: 'ok', credentials: { claudeAiOauth: { accessToken: 'personal', refreshToken: 'r' } } }
      const { runtime, state, calls } = fakeMachine([personal], 1)
      await runtime.groupSync(sync(1, payload(managed(A, 1, fakeToken('a')))))
      expect(state.active).toBe(1)
      const before = calls.length
      await expect(runtime.sessionEnvironment('claude')).rejects.toThrow('CLAUDE_SETUP_TOKEN_SELECTION_REQUIRED')
      // The decision comes from the journal alone: no cswap call (and no usage fetch) per launch.
      expect(calls.slice(before)).toEqual([])
      // Revoking the assignment restores the personal default.
      await runtime.groupSync(sync(2, null))
      expect(await runtime.sessionEnvironment('claude')).toEqual({})
    })

    it('leaves ordinary OAuth group assignments and personal defaults unchanged', async () => {
      const personal: Slot = { number: 1, email: 'me@example.com', usageStatus: 'ok', credentials: { claudeAiOauth: { accessToken: 'personal', refreshToken: 'r' } } }
      const { runtime } = fakeMachine([personal], 1)
      // specs/claude-oauth-refresh-owner: a copied refresh grant never reaches a target; the source keeps it.
      await expect(runtime.groupSync(sync(1, payload({ number: 1, email: 'shared@example.com', organizationUuid: '', credentials: { claudeAiOauth: { accessToken: 'oauth', refreshToken: 'r' } }, config: {} }))))
        .rejects.toThrow('CLAUDE_REFRESH_TOKEN_EXPORTED')
      await runtime.groupSync(sync(2, payload({ number: 1, email: 'shared@example.com', organizationUuid: '', config: {},
        credentials: { claudeAiOauth: { accessToken: 'oauth', expiresAt: 9_999_999_999_999, saycodeRefreshOwnerVersion: 1 } } })))
      expect(await runtime.sessionEnvironment('claude')).toEqual({})
    })

    // A journal written before the `managed` projection existed.
    const JOURNAL = join('/home', 'operator', '.happy', 'ai-credential-groups.json')
    const legacyJournal = (desired: string[], pending = false) => new Map([[JOURNAL, JSON.stringify({ version: 1, entries: [{ scope: 'company-1', userId: 'user-1',
      provider: 'claude', generation: 1, fingerprint: '1'.padStart(64, '0'), desired, owned: pending ? [] : desired, pending, payloadDigest: null }] })]])
    const legacyHash = (email: string) => createHash('sha256').update(JSON.stringify(['claude', email, ''])).digest('hex')
    const personalSlot: Slot = { number: 1, email: 'me@example.com', usageStatus: 'ok', credentials: { claudeAiOauth: { accessToken: 'personal', refreshToken: 'r' } } }

    it.each([
      ['the managed-ID identity', setupTokenGroupIdentity(A)],
      ['the pre-projection email identity', legacyHash(managedSetupTokenEmail(A))],
    ])('migrates an old journal that desires a managed slot via %s and refuses the unbound launch', async (_label, identity) => {
      const files = legacyJournal([identity])
      const { runtime, calls } = fakeMachine([personalSlot, stored(A, 1, fakeToken('a'))], 1, { files })
      await expect(runtime.sessionEnvironment('claude')).rejects.toThrow('CLAUDE_SETUP_TOKEN_SELECTION_REQUIRED')
      expect(JSON.parse(files.get(JOURNAL)!).entries[0].managed).toEqual([identity])
      const before = calls.length
      await expect(runtime.sessionEnvironment('claude')).rejects.toThrow('CLAUDE_SETUP_TOKEN_SELECTION_REQUIRED')
      expect(calls.slice(before)).toEqual([])
    })

    it('migrates an old ordinary OAuth journal without blocking it, once', async () => {
      const files = legacyJournal([legacyHash('shared@example.com')])
      const shared: Slot = { number: 2, email: 'shared@example.com', usageStatus: 'ok', credentials: { claudeAiOauth: { accessToken: 'o', refreshToken: 'r' } } }
      const { runtime, calls } = fakeMachine([personalSlot, shared], 1, { files })
      expect(await runtime.sessionEnvironment('claude')).toEqual({})
      expect(JSON.parse(files.get(JOURNAL)!).entries[0].managed).toEqual([])
      const before = calls.length
      expect(await runtime.sessionEnvironment('claude')).toEqual({})
      expect(calls.slice(before)).toEqual([])
    })

    it('refuses an unknown old assignment when the roster cannot be read, even with a personal login, and does not migrate', async () => {
      const files = legacyJournal([legacyHash('shared@example.com')])
      files.set(join('/home', 'operator', '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'me@example.com' } }))
      const { runtime } = fakeMachine([personalSlot], 1, { files, listFails: true })
      await expect(runtime.sessionEnvironment('claude')).rejects.toThrow('CLAUDE_SETUP_TOKEN_ASSIGNMENT_UNRESOLVED')
      expect(JSON.parse(files.get(JOURNAL)!).entries[0]).not.toHaveProperty('managed')
    })

    it('refuses a pending old assignment whose desired slots are not installed yet, and does not mark it unmanaged', async () => {
      const files = legacyJournal([setupTokenGroupIdentity(A)], true)
      const { runtime } = fakeMachine([personalSlot], 1, { files })
      await expect(runtime.sessionEnvironment('claude')).rejects.toThrow('CLAUDE_SETUP_TOKEN_ASSIGNMENT_UNRESOLVED')
      expect(JSON.parse(files.get(JOURNAL)!).entries[0]).not.toHaveProperty('managed')
    })

    it('projects an empty or revoked old assignment without the roster and keeps the personal default', async () => {
      const files = legacyJournal([])
      const { runtime, calls } = fakeMachine([personalSlot], 1, { files, listFails: true })
      expect(await runtime.sessionEnvironment('claude')).toEqual({})
      expect(JSON.parse(files.get(JOURNAL)!).entries[0].managed).toEqual([])
      expect(calls.filter(call => call.args[0] === 'list')).toEqual([])
    })

    it('does not consult cswap at all on a machine without group assignments', async () => {
      const { runtime, calls } = fakeMachine([stored(A, 1, fakeToken('a'), { number: 1 })], 1)
      expect(await runtime.sessionEnvironment('claude')).toEqual({})
      expect(calls.filter(call => call.command === 'cswap')).toEqual([])
    })

    // Saycode specs/org-revoked-personal-continuation: an open conversation leaving a revoked organization account.
    describe('for a conversation whose organization account was revoked', () => {
      const machineSync = (generation: number, body: string | null) => ({ version: 1 as const, scope: 'company-1', principalType: 'machine' as const, machineId: 'machine-1',
        provider: 'claude' as const, generation, fingerprint: String(generation).padStart(64, '0'), payload: body })

      it.each([
        ['assigned to the member', sync],
        ['shared by the PC', machineSync],
      ])('hands over what a new conversation gets only once no account %s is left', async (_label, assign) => {
        const { runtime, calls } = fakeMachine([personalSlot], 1)
        await runtime.groupSync(assign(1, payload(managed(A, 1, fakeToken('a')), managed(B, 1, fakeToken('b')))))
        const before = calls.length
        expect(await runtime.unassignedSessionEnvironment()).toBeNull()
        // Still assigned is read from the journal alone, as for a new conversation.
        expect(calls.slice(before)).toEqual([])
        await runtime.groupSync(assign(2, payload(managed(B, 1, fakeToken('b')))))
        expect(await runtime.unassignedSessionEnvironment()).toBeNull()
        await runtime.groupSync(assign(3, null))
        expect(await runtime.unassignedSessionEnvironment()).toEqual({})
        expect(await runtime.sessionEnvironment('claude')).toEqual({})
      })

      it('refuses while an assignment recorded by an older daemon cannot be read', async () => {
        const files = legacyJournal([legacyHash('shared@example.com')])
        const { runtime } = fakeMachine([personalSlot], 1, { files, listFails: true })
        await expect(runtime.unassignedSessionEnvironment()).rejects.toThrow('CLAUDE_SETUP_TOKEN_ASSIGNMENT_UNRESOLVED')
      })

      it('does not move a conversation onto another organization credential', async () => {
        const { runtime, files } = fakeMachine([personalSlot], 1)
        files.set(join('/home', 'operator', '.happy', 'trial-ai-credential-leases.json'), JSON.stringify({ version: 1,
          leases: { zai: { leaseId: 'synthetic', contentHash: 'a'.repeat(64), bundleVersion: 1 } } }))
        files.set(join('/home', 'operator', '.happy', 'zai-claude-env.json'), JSON.stringify({ ANTHROPIC_AUTH_TOKEN: 'synthetic-zai',
          ANTHROPIC_BASE_URL: 'https://api.z.ai/api/anthropic', API_TIMEOUT_MS: '3000000',
          ANTHROPIC_DEFAULT_OPUS_MODEL: 'glm-5.3', ANTHROPIC_DEFAULT_SONNET_MODEL: 'glm-4.7', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'glm-4.7' }))
        expect(await runtime.unassignedSessionEnvironment()).toBeNull()
      })
    })
  })

  it('keeps ownership per group scope: another scope cannot replace or revoke a slot it did not install', async () => {
    const { runtime, state } = fakeMachine([], null)
    await runtime.groupSync(sync(1, payload(managed(A, 1, fakeToken('a')))))
    const other = { ...sync(1, payload(managed(A, 2, fakeToken('b')))), scope: 'company-2' }
    await expect(runtime.groupSync(other)).rejects.toMatchObject({ message: expect.stringContaining('AI_GROUP_CREDENTIAL_CONFLICT'), failureCause: 'not-owned' })
    // Unassigning the second scope leaves the first scope's slot in place.
    await runtime.groupSync({ ...sync(2, null as never), scope: 'company-2', payload: null })
    expect(state.slots.map(slot => slot.managedAccountId)).toEqual([A])
    expect(state.slots[0]!.credentials).toEqual(managed(A, 1, fakeToken('a')).credentials)
  })

  it('applies a PC assignment whose managed slot another PC identity on the same OS home already installed identically', async () => {
    // A shared PC registration left its slot and journal entry on this home; a newer registration of the same home is the member's PC.
    const former = fakeMachine([], null, { machineId: 'machine-old' })
    await former.runtime.groupSync({ version: 1, scope: 'company-1', principalType: 'machine', machineId: 'machine-old', provider: 'claude',
      generation: 1, fingerprint: '1'.padStart(64, '0'), payload: payload(managed(A, 1, fakeToken('a'))) })
    const current = fakeMachine(former.state.slots, former.state.active, { files: former.files, machineId: 'machine-1' })
    expect(await current.runtime.groupSync(sync(1, payload(managed(A, 1, fakeToken('a'))))))
      .toMatchObject({ reconciled: true, appliedCredentials: [{ managedAccountId: A, credentialGeneration: 1 }] })
    // The slot stays the former entry's to keep: revoking the member's assignment does not remove what it still desires.
    await current.runtime.groupSync(sync(2, null))
    expect(current.state.slots.map(slot => slot.managedAccountId)).toEqual([A])
  })

  it('co-owns a slot another PC identity installed identically: usage reads and token rotation work on the member PC', async () => {
    const env = { HAPPY_APLUS_STUDIO_ORIGIN: STUDIO }
    const key = { version: 1, type: 'claude-collector-v1', algorithm: 'Ed25519', keyId: signing.keyId, publicKeyBase64: signing.publicKeyBase64, audience: `claude-collector-v1@${STUDIO}` }
    const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify(key)))
    const permitId = randomUUID()
    const claims = { v: 1, type: 'claude-collector-v1', aud: `claude-collector-v1@${STUDIO}`, keyId: signing.keyId, companyId: 'company-1', userId: 'user-1', machineId: 'machine-1',
      managedAccountId: A, credentialGeneration: 1, policyRevision: 1, permitId, reservedAt: NOW - 1_000, transportDeadline: NOW + 9_000, expiresAt: NOW + 29_000 }
    const encoded = Buffer.from(JSON.stringify(claims)).toString('base64url')
    const usageRead = { version: 1, companyId: 'company-1', userId: 'user-1', machineId: 'machine-1', managedAccountId: A, accountRef: randomUUID(), permitId,
      credentialGeneration: 1, policyRevision: 1, grant: `${encoded}.${sign(null, Buffer.from(encoded), signing.privateKey).toString('base64url')}` }
    try {
      const former = fakeMachine([], null, { machineId: 'machine-old' })
      await former.runtime.groupSync({ version: 1, scope: 'company-1', principalType: 'machine', machineId: 'machine-old', provider: 'claude',
        generation: 1, fingerprint: '1'.padStart(64, '0'), payload: payload(managed(A, 1, fakeToken('a'))) })
      const current = fakeMachine(former.state.slots, former.state.active, { files: former.files, machineId: 'machine-1', env })
      await current.runtime.groupSync(sync(1, payload(managed(A, 1, fakeToken('a')))))
      // Custody passed: the read stops only at the fake runtime, which has no organization collector.
      expect(await current.runtime.collectorProbe(usageRead, 'machine-1')).toMatchObject({ error: 'COLLECTOR_RUNTIME_UNSUPPORTED' })
      // The former registration never syncs again here, so the member's assignment must be able to rotate the token itself.
      expect(await current.runtime.groupSync(sync(2, payload(managed(A, 2, fakeToken('b'))))))
        .toMatchObject({ reconciled: true, appliedCredentials: [{ managedAccountId: A, credentialGeneration: 2 }] })
      expect(current.state.slots.find(slot => slot.managedAccountId === A)!.credentials).toEqual(managed(A, 2, fakeToken('b')).credentials)
      // Co-owning does not take the slot away: the former entry still desires it, so revoking the member keeps it.
      await current.runtime.groupSync(sync(3, null))
      expect(current.state.slots.map(slot => slot.managedAccountId)).toEqual([A])
    } finally { fetcher.mockRestore() }
  })
})

it.each(['none', 'revoke', 'generation', 'expiry'] as const)('authorizes an exact personal child through the real prepared launch gate (%s)', async change => {
 const clock={now:NOW}, {runtime}=fakeMachine([],null,{clock})
 await runtime.groupSync(sync(1,payload(managed(A,1,fakeToken('a')))))
 const grant=bindingGrant(), issued=JSON.parse(Buffer.from(grant.split('.')[0],'base64url').toString())
 const chosen={version:1 as const,accountRef:'a'.repeat(64),nonce:'b'.repeat(48),launchId:'personal-launch',consentProof:''}
 const claims={type:'claude-personal-selection-v1',purpose:'manual',aud:`claude-collector-v1@${STUDIO}`,keyId:signing.keyId,
  companyId:'company-1',userId:'user-1',machineId:'machine-1',bindingNonce:issued.nonce,sessionId:chosen.launchId,accountRef:chosen.accountRef,nonce:chosen.nonce,issuedAt:NOW,expiresAt:NOW+60000}
 const encoded=Buffer.from(JSON.stringify(claims)).toString('base64url'); chosen.consentProof=`${encoded}.${sign(null,Buffer.from(encoded),signing.privateKey).toString('base64url')}`
 const selection={kind:'claude-setup-token' as const,managedAccountId:A,groupScope:'company-1',credentialGeneration:1,bindingGrant:grant,personalSelection:chosen}
 const authority=await runtime.sessionEnvironment('claude',selection)
 const personal=await createManualPersonalSpawn(STUDIO,'machine-1',{now:()=>clock.now,
  key:async()=>({version:1,type:'claude-collector-v1',algorithm:'Ed25519',keyId:signing.keyId,publicKeyBase64:signing.publicKeyBase64,audience:'n/a'}),
  personal:async()=>({accountRef:chosen.accountRef,label:'synthetic personal',accessToken:'fixture-personal',expiresAt:NOW+900000})})(selection,authority,{...claims,nonce:issued.nonce})
 const spawn=vi.fn(()=>{expect(personal.CLAUDE_CODE_OAUTH_TOKEN).toBe('fixture-personal');return 123})
 if(change==='none') {
  await expect(runtime.launchSession(personal,spawn)).rejects.toThrow('CLAUDE_SETUP_TOKEN_BINDING_UNAVAILABLE')
  expect(await runtime.launchSession(authority,spawn)).toBe(123)
  expect(personal[MANUAL_PERSONAL_ENV]).toBe(chosen.accountRef)
  expect(JSON.stringify(captureSaycodeAgentEnvironment(personal))).not.toContain('fixture-personal')
  await expect(runtime.launchSession(authority,spawn)).rejects.toThrow('REPLAYED')
 } else {
  if(change==='revoke') await runtime.groupSync(sync(2,null))
  if(change==='generation') await runtime.groupSync(sync(2,payload(managed(A,2,fakeToken('b')))))
  if(change==='expiry') clock.now+=60000
  await expect(runtime.launchSession(authority,spawn)).rejects.toThrow(/CLAUDE_SETUP_TOKEN_BINDING/)
  expect(spawn).not.toHaveBeenCalled()
 }
})

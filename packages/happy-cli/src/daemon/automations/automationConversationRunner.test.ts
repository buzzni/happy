import { describe, expect, it, vi } from 'vitest'
import { deliverAutomationConversation } from './automationConversationRunner'
import { buildResumeLaunch } from '@/resume/handleResumeCommand'
const request = { runId: 'r1', claimToken: 'token', sessionId: 's1', directory: '/chat', prompt: 'Report' }
function setup() {
  return { resolveSession: vi.fn(() => ({ directory: '/chat', encryptionKey: new Uint8Array(32), encryptionVariant: 'legacy' as const })), sameDirectory: vi.fn(async () => true), ensureRunning: vi.fn<Parameters<typeof deliverAutomationConversation>[1]['ensureRunning']>(async () => true), readSeq: vi.fn(async () => 4), encryptUserMessage: vi.fn<Parameters<typeof deliverAutomationConversation>[1]['encryptUserMessage']>(() => 'ciphertext'), deliver: vi.fn<Parameters<typeof deliverAutomationConversation>[1]['deliver']>(async () => ({ ok: true })) }
}
describe('ordinary conversation delivery', () => {
  it('delivers the first scheduled prompt to the same unused Happy session after its empty process was reaped', async () => {
    const deps = setup()
    deps.readSeq.mockResolvedValue(0)
    deps.ensureRunning.mockImplementation(async sessionId => {
      const options = { startedBy: 'daemon' as const, emptyCodexSession: { serverSeq: 0, processedSeq: 0 } }
      const launch = buildResumeLaunch({ id: sessionId, active: false, metadata: { path: '/chat', flavor: 'codex' } as never }, options)
      expect(launch.args).toEqual(['codex', '--started-by', 'daemon'])
      return true
    })
    expect(await deliverAutomationConversation(request, deps)).toEqual({ ok: true, sessionId: 's1' })
    expect(deps.deliver).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's1', expectedSeq: 0, runId: 'r1' }))
  })
  it('resumes the fixed ordinary session and appends a normal user envelope', async () => {
    const deps = setup(); expect(await deliverAutomationConversation(request, deps)).toEqual({ ok: true, sessionId: 's1' })
    expect(deps.ensureRunning).toHaveBeenCalledWith('s1', undefined); expect(deps.deliver).toHaveBeenCalledWith({ wireVersion: 1, runId: 'r1', claimToken: 'token', sessionId: 's1', expectedSeq: 4, contentCiphertext: 'ciphertext' })
    expect(deps.encryptUserMessage.mock.calls[0]?.[1]).toMatchObject({ role: 'user', content: { type: 'text', text: 'Report' }, localKey: 'happy-automation:r1', meta: { sentFrom: 'automation' } })
  })
  // Saycode specs/automation-result-channel-delivery R9: only when the app sends the result itself.
  it('marks the turn whose result this machine sends, and only that turn', async () => {
    const deps = { ...setup(), machineId: 'pc-1' }
    await deliverAutomationConversation({ ...request, resultTargetMachineId: 'pc-1' }, deps)
    expect(deps.encryptUserMessage.mock.calls[0]?.[1]).toMatchObject({ meta: { sentFrom: 'automation', automationDelivery: true } })
    // A target on another machine is skipped by the delivery, so the agent is not told the app sends it.
    await deliverAutomationConversation({ ...request, resultTargetMachineId: 'pc-2' }, deps)
    await deliverAutomationConversation(request, deps)
    expect(deps.encryptUserMessage.mock.calls[1]?.[1]).toEqual(expect.objectContaining({ meta: { sentFrom: 'automation' } }))
    expect(deps.encryptUserMessage.mock.calls[2]?.[1]).toEqual(expect.objectContaining({ meta: { sentFrom: 'automation' } }))
  })
  it('resumes a stopped conversation with the connector grant the run exchanged', async () => {
    const deps = setup()
    const mcpSpawnContext = { mcpCallerGrant: 'grant', mcpConfigProjectId: 'chat:c', bindingStatus: 'BOUND' as const, connectorPolicy: 'optional' as const, requiredConnectors: [] }
    expect(await deliverAutomationConversation({ ...request, mcpSpawnContext }, deps)).toEqual({ ok: true, sessionId: 's1' })
    expect(deps.ensureRunning).toHaveBeenCalledWith('s1', mcpSpawnContext)
  })
  it('does not execute without local binding or a matching canonical directory', async () => {
    const deps = setup(); deps.sameDirectory.mockResolvedValue(false)
    expect(await deliverAutomationConversation(request, deps)).toMatchObject({ ok: false }); expect(deps.ensureRunning).not.toHaveBeenCalled(); expect(deps.deliver).not.toHaveBeenCalled()
  })
  it('rechecks a sequence changed by a manual prompt and keeps the same run identity', async () => {
    const deps = setup(); deps.deliver.mockResolvedValueOnce({ ok: false, error: 'session-changed' } as never)
    deps.readSeq.mockResolvedValueOnce(4).mockResolvedValueOnce(6)
    expect(await deliverAutomationConversation(request, deps)).toMatchObject({ ok: true }); expect(deps.deliver.mock.calls.map(([input]) => input.expectedSeq)).toEqual([4, 6])
  })
  it('retries an unknown ACK using the same delivery identity, and stops on a revoked claim', async () => {
    const deps = setup(); deps.deliver.mockRejectedValueOnce(new Error('ack lost'))
    expect(await deliverAutomationConversation(request, deps)).toMatchObject({ ok: true }); expect(deps.deliver).toHaveBeenCalledTimes(2)
    deps.deliver.mockClear().mockResolvedValue({ ok: false, error: 'claim-cancelled' } as never)
    expect(await deliverAutomationConversation(request, deps)).toMatchObject({ ok: false }); expect(deps.deliver).toHaveBeenCalledTimes(1)
  })
  it('waits for a resumed target heartbeat without consuming sequence or ACK retries', async () => {
    vi.useFakeTimers()
    try {
      const deps = setup(), resumedAt = Date.now()
      deps.deliver.mockImplementation(async () => Date.now() - resumedAt < 6000 ? { ok: false, error: 'session-inactive' } : { ok: true })
      const result = deliverAutomationConversation(request, deps)
      await vi.advanceTimersByTimeAsync(0)
      expect(deps.deliver).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(5999)
      expect(deps.deliver).toHaveBeenCalledTimes(3)
      deps.readSeq.mockResolvedValue(6)
      await vi.advanceTimersByTimeAsync(1)
      expect(await result).toEqual({ ok: true, sessionId: 's1' })
      expect(deps.deliver.mock.calls.map(([input]) => input.expectedSeq)).toEqual([4, 4, 4, 6])
      expect(deps.encryptUserMessage).toHaveBeenCalledTimes(1)
      expect(deps.deliver.mock.calls.every(([input]) => input.runId === 'r1' && input.contentCiphertext === 'ciphertext')).toBe(true)
    } finally { vi.useRealTimers() }
  })
  it('bounds waiting for a target that never becomes active', async () => {
    vi.useFakeTimers()
    try {
      const deps = setup(), startedAt = Date.now()
      deps.deliver.mockResolvedValue({ ok: false, error: 'session-inactive' })
      const result = deliverAutomationConversation(request, deps)
      await vi.runAllTimersAsync()
      expect(await result).toEqual({ ok: false, error: 'conversation activation unconfirmed' })
      expect(Date.now() - startedAt).toBe(40_000)
      expect(deps.deliver).toHaveBeenCalledTimes(21)
    } finally { vi.useRealTimers() }
  })
  it('stops waiting when the claim is revoked before activation', async () => {
    vi.useFakeTimers()
    try {
      const deps = setup()
      deps.deliver.mockResolvedValueOnce({ ok: false, error: 'session-inactive' }).mockResolvedValue({ ok: false, error: 'claim-cancelled' })
      const result = deliverAutomationConversation(request, deps)
      await vi.runAllTimersAsync()
      expect(await result).toEqual({ ok: false, error: 'claim-cancelled' })
      expect(deps.deliver).toHaveBeenCalledTimes(2)
    } finally { vi.useRealTimers() }
  })
})

import { createHash } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { createCodexProxyQuotaObservation } from './codexProxyQuotaObservation'

const url = 'https://chatgpt.com/backend-api/codex/responses'
const token = (sub: string) => 'header.' + Buffer.from(JSON.stringify({ sub })).toString('base64url') + '.signature'
const init = (sub: string) => ({
  method: 'POST',
  headers: { 'chatgpt-account-id': 'shared-workspace', authorization: 'Bearer ' + token(sub) },
})
const stream = (id: string) => 'data: ' + JSON.stringify({type: 'response.created', response: {id}}) + '\r\n\r\n'
const rateLimits = { fiveHour: { usedPercent: 15, resetsAt: 1_800_000_000_000 } }

it('joins concurrent proxy responses to their payer, not to the last selected account', async () => {
  const observation = createCodexProxyQuotaObservation(
    () => ({ primary: { usedPercent: 15, windowMinutes: 300, resetAtMs: 1_800_000_000_000 }, secondary: {} }),
    async (_input, options) => new Response(stream(new Headers(options?.headers).get('authorization') === 'Bearer ' + token('first') ? 'first' : 'second'), {
      headers: { 'content-type': 'text/event-stream' },
    }),
  )
  const [first, second] = await Promise.all([observation.fetch(url, init('first')), observation.fetch(url, init('second'))])
  for (const [id, response] of [['first', first], ['second', second]] as const) {
    const reader = response.body!.getReader()
    const chunk = await reader.read()
    expect(new TextDecoder().decode(chunk.value)).toBe(stream(id))
    // The quota must already be registered when the provider can see its first chunk.
    expect(observation.usageForResponse(id)).toEqual({
      accountIdentity: createHash('sha256').update(JSON.stringify(['codex', 'quota', 'shared-workspace', id])).digest('hex'),
      rateLimits: { ...rateLimits, observedAt: expect.any(Number) },
    })
    expect((await reader.read()).done).toBe(true)
  }
  expect(observation.usageForResponse('first')).toBeNull()
})

it('leaves unrelated responses and telemetry parse failures untouched', async () => {
  const observation = createCodexProxyQuotaObservation(() => { throw new Error('malformed quota headers') },
    async () => new Response(stream('ignored'), { headers: { 'content-type': 'text/event-stream' } }))
  expect(await (await observation.fetch(url, init('account'))).text()).toBe(stream('ignored'))
  expect(observation.usageForResponse('ignored')).toBeNull()
})

it('does not attribute a workspace-only payer or duplicate response ID', async () => {
  const observation = createCodexProxyQuotaObservation(
    () => ({ primary: { usedPercent: 15, windowMinutes: 300, resetAtMs: 1_800_000_000_000 }, secondary: {} }),
    async () => new Response(stream('duplicate'), { headers: { 'content-type': 'text/event-stream' } }),
  )
  const missingSubject = { method: 'POST', headers: { 'chatgpt-account-id': 'shared-workspace' } }
  expect(await (await observation.fetch(url, missingSubject)).text()).toBe(stream('duplicate'))
  expect(observation.usageForResponse('duplicate')).toBeNull()
  for (const subject of ['first', 'second']) expect(await (await observation.fetch(url, init(subject))).text()).toBe(stream('duplicate'))
  expect(observation.usageForResponse('duplicate')).toBeNull()
})

it('keeps the header observation time even when the stream is consumed later', async () => {
  const observedAt = Date.parse('2026-12-03T00:00:00Z')
  const now = vi.spyOn(Date, 'now').mockReturnValue(observedAt)
  try {
    const observation = createCodexProxyQuotaObservation(
      () => ({ primary: { usedPercent: 15, windowMinutes: 300, resetAtMs: 1_800_000_000_000 }, secondary: {} }),
      async () => new Response(stream('slow'), { headers: { 'content-type': 'text/event-stream' } }),
    )
    const response = await observation.fetch(url, init('first'))
    now.mockReturnValue(observedAt + 30_000)
    await response.text()
    expect(observation.usageForResponse('slow')?.rateLimits.observedAt).toBe(observedAt)
  } finally {
    now.mockRestore()
  }
})

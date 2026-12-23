import { describe, expect, it, vi } from 'vitest'
import { createMemberAiQuotaSchedule } from './memberAiQuotaSchedule'

const MINUTE = 60_000
const reading = { provider: 'openai' as const, accountEmail: 'lee@example.com', planTier: 'chatgpt:plus', fiveHour: null, weekly: { usedPercent: 83, resetsAt: null }, weeklyShares: [] }

function setup(answers: { due?: () => Response; readers?: Array<() => Promise<typeof reading | null>> } = {}) {
  let now = 0
  const requests: Array<{ url: string; body: Record<string, unknown>; authorization: string | null }> = []
  const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(url), body: JSON.parse(String(init?.body)), authorization: new Headers(init?.headers).get('authorization') })
    if (String(url).endsWith('/due')) return answers.due?.() ?? Response.json({ version: 1, enabled: true, nextCheckMs: 15 * MINUTE })
    return Response.json({ version: 1, recorded: 1 })
  }) as unknown as typeof globalThis.fetch
  const read = vi.fn(async () => reading as typeof reading | null)
  const schedule = createMemberAiQuotaSchedule({ studioOrigin: 'https://studio.test', machineId: 'pc-a', bearer: () => 'machine-token', fetch,
    readers: answers.readers ?? [read], now: () => now })
  return { schedule, requests, read, fetch, advance: (ms: number) => { now += ms } }
}
const paths = (requests: Array<{ url: string }>) => requests.map(request => request.url.split('/daemon/')[1])

describe('member AI quota schedule (aplus specs/member-ai-quota)', () => {
  it('reads and reports when the organization turned it on, then waits as long as Studio says', async () => {
    const { schedule, requests, read, advance } = setup()
    await schedule.tick()
    expect(requests).toEqual([
      { url: 'https://studio.test/api/member-ai-quota/daemon/due', body: { machineId: 'pc-a' }, authorization: 'Bearer machine-token' },
      { url: 'https://studio.test/api/member-ai-quota/daemon/report', body: { machineId: 'pc-a', readings: [reading] }, authorization: 'Bearer machine-token' },
    ])
    advance(14 * MINUTE)
    await schedule.tick()
    expect(read).toHaveBeenCalledTimes(1)
    advance(MINUTE)
    await schedule.tick()
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('starts no reader while the organization has it off', async () => {
    const { schedule, requests, read } = setup({ due: () => Response.json({ version: 1, enabled: false, nextCheckMs: 30 * MINUTE }) })
    await schedule.tick()
    expect(read).not.toHaveBeenCalled()
    expect(paths(requests)).toEqual(['due'])
  })

  it('asks a Studio without this feature once an hour', async () => {
    const { schedule, requests, advance } = setup({ due: () => new Response('not found', { status: 404 }) })
    await schedule.tick()
    advance(59 * MINUTE)
    await schedule.tick()
    expect(requests).toHaveLength(1)
    advance(MINUTE)
    await schedule.tick()
    expect(requests).toHaveLength(2)
  })

  it('reports what it could read when one tool fails, and nothing when none answered', async () => {
    const failing = async () => { throw new Error('not installed') }
    const partial = setup({ readers: [failing, async () => reading] })
    await partial.schedule.tick()
    expect(partial.requests[1].body.readings).toEqual([reading])
    const none = setup({ readers: [failing, async () => null] })
    await none.schedule.tick()
    expect(paths(none.requests)).toEqual(['due'])
  })

  it('does nothing without a trusted Studio origin, runs one cycle at a time and survives a failed request', async () => {
    const fetch = vi.fn(async () => { throw new Error('offline') }) as unknown as typeof globalThis.fetch
    await createMemberAiQuotaSchedule({ studioOrigin: null, machineId: 'pc-a', bearer: () => 't', fetch, readers: [] }).tick()
    expect(fetch).not.toHaveBeenCalled()
    await expect(createMemberAiQuotaSchedule({ studioOrigin: 'https://studio.test', machineId: 'pc-a', bearer: () => 't', fetch, readers: [] }).tick()).resolves.toBeUndefined()
    const { schedule, requests } = setup()
    await Promise.all([schedule.tick(), schedule.tick()])
    expect(paths(requests)).toEqual(['due', 'report'])
  })
})

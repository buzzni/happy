import { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { workflowSchema } from './workflowSchema'
import { WorkflowStore } from './workflowStore'
import { WorkflowSharing } from './workflowSharing'

const pg = new PGlite()
const a = { account: 'A', org: '팀' }
const b = { account: 'B', org: '팀' }
const c = { account: 'C', org: '팀' }
const db = new WorkflowStore(pg)
const members = new Set(['A', 'B', 'C'])
const rules = { mode: 'pr', suggestions: 'ask', weekdays: true, cadence: 'hourly' } as const
const service = new WorkflowSharing(pg, async actor => members.has(actor.account),
  async (_, ref) => ({ ...rules, weekdays: ref === 'private secret' }),
  async actor => 'sealed-for-' + actor.account)
beforeAll(async () => {
  await pg.exec(workflowSchema)
  await db.save(a, 'private', 0, 'private secret')
  await db.save(a, 'private', 1, 'different secret')
}, 30000)
afterAll(async () => { await pg.close() })
it('shares a reviewed revision only, imports once, leaves no schedule and protects local edits', async () => {
  await expect(service.publish(a, 'private', 1, b.account, { ...rules, token: 'unsafe' })).rejects.toThrow()
  const id = await service.publish(a, 'private', 1, b.account, rules)
  expect(await service.list(c)).toEqual([])
  expect(await service.list(b)).toEqual([{ id, version: 1, rules }])
  await expect(service.copy(c, id, 1)).rejects.toThrow()
  const copy = await service.copy(b, id, 1)
  expect(await service.copy(b, id, 1)).toEqual(copy)
  expect((await pg.query('SELECT * FROM wf_binding')).rows).toEqual([])
  await db.save(b, copy, 1, 'local edit')
  await service.publish(a, 'private', 2, b.account, { ...rules, weekdays: false }, id)
  await expect(service.copy(b, id, 1)).rejects.toThrow()
  await expect(service.copy(b, id, 2)).rejects.toThrow('conflict')
  await expect(service.end(c, id)).rejects.toThrow()
  await service.end(a, id)
  expect(await service.list(b)).toEqual([])
  await expect(service.copy(b, id, 2)).rejects.toThrow()
  expect(await db.save(b, copy, 2, 'own')).toBe(3)
})
it('checks current organization membership for list, copy and explicit revision updates', async () => {
  const id = await service.publish(a, 'private', 1, null, rules)
  const copy = await service.copy(c, id, 1)
  await service.publish(a, 'private', 2, null, { ...rules, weekdays: false }, id)
  members.delete('C')
  expect(await service.list(c)).toEqual([])
  await expect(service.copy(c, id, 2)).rejects.toThrow()
  members.add('C')
  await expect(service.copy(c, id, 2)).rejects.toThrow()
  expect(await service.copy(c, id, 2, 1)).toBe(copy)
  expect((await pg.query('SELECT definition FROM wf_version WHERE asset=$1 ORDER BY version', [copy])).rows)
    .toEqual([{ definition: 'sealed-for-C' }, { definition: 'sealed-for-C' }])
})

it('rejects a valid rule set that differs from the requested sealed revision', async () => {
  await expect(service.publish(a, 'private', 1, b.account, { ...rules, cadence: 'weekly' })).rejects.toThrow()
})

it('does not redistribute received copies or let a departed publisher keep offering them', async () => {
  const id = await service.publish(a, 'private', 1, null, rules)
  const copy = await service.copy(b, id, 1)
  await expect(service.publish(b, copy, 1, c.account, rules)).rejects.toThrow('denied')
  members.delete('A')
  try {
    expect(await service.list(c)).toEqual([])
    await expect(service.copy(c, id, 1)).rejects.toThrow('unavailable')
    expect(await db.save(b, copy, 1, 'still mine')).toBe(2)
  } finally {
    members.add('A')
  }
})

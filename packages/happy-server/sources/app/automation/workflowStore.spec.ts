import { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { workflowSchema } from './workflowSchema'
import { WorkflowStore } from './workflowStore'

const pg = new PGlite()
const who = { account: 'A', org: '팀' }
let now = 100
const db = new WorkflowStore(pg, () => now)
const binding = { ...who, id: 'b', asset: 'a', version: 1, machine: 'pc', source: 's', destination: 'r', config: 'sealed' }
beforeAll(async () => {
  await pg.exec(workflowSchema)
  await db.save(who, 'a', 0, 'cipher-v1')
}, 30000)
afterAll(async () => { await pg.close() })

it('pins an immutable version and schedules only after confirmation by its owner', async () => {
  await expect(db.save(who, 'a', 0, 'stale')).rejects.toThrow()
  await db.register(binding)
  await db.save(who, 'a', 1, 'cipher-v2')
  expect(await db.claim(binding)).toBeNull()
  await expect(db.activate({ ...binding, account: 'B' }, now + 3600000)).rejects.toThrow()
  await expect(db.activate({ ...binding, config: 'changed' }, now + 3600000)).rejects.toThrow()
  await db.activate(binding, now + 3600000)
  expect(await db.claim(binding)).toBeNull()
  now += 3600000
  const winners = (await Promise.all([db.claim(binding), db.claim(binding)])).filter(x => x !== null)
  expect(winners).toHaveLength(1)
  const lease = winners[0]!
  expect(lease).toMatchObject({ after: 100, until: now, definition: 'cipher-v1' })
  now += 61000
  const next = await db.claim(binding)
  expect(next?.after).toBe(100)
  await expect(db.commit(binding, lease, ['old'], now + 3600000)).rejects.toThrow()
  await db.commit(binding, next!, ['one', 'one', 'two'], now + 3600000)
  expect((await db.backlog(binding)).map(r => r.item)).toEqual(['one', 'two'])
  expect(await db.claim(binding)).toBeNull()
  await db.pause(binding)
  expect((await db.backlog(binding)).map(r => r.item)).toEqual([])
  await db.activate(binding, now + 3600000)
  now += 3600000
  expect((await db.claim(binding))?.after).toBe(next?.until)
})

it('pins the first route and never silently switches an approved case to another branch', async () => {
  const own = { ...binding, id: 'separate' }
  await db.register(own)
  expect(await db.active(own)).toBeNull()
  await db.activate(own, now + 3600000)
  now += 3600000
  await db.commit(own, (await db.claim(own))!, ['a', 'b'], now + 3600000)
  expect(await db.active(own)).toBe('cipher-v1')
  expect(await db.pin(own, 'a', 'summary')).toBe('summary')
  expect(await db.pin(own, 'a', 'bug')).toBe('summary')
  await db.pin(own, 'b', 'skip')
  expect(await db.backlog(own)).toEqual([{ item: 'a', route: 'summary' }])
  await db.pause(own)
  await expect(db.pin(own, 'a', 'summary')).rejects.toThrow()
})

it('does not wake a weekly job hourly and rejects a past next slot', async () => {
  const weekly = { ...binding, id: 'weekly' }
  await db.register(weekly)
  const week = 7 * 86400000
  await db.activate(weekly, now + week)
  now += 3600000
  expect(await db.claim(weekly)).toBeNull()
  now += week
  const lease = (await db.claim(weekly))!
  await expect(db.commit(weekly, lease, ['old'], now)).rejects.toThrow()
  await db.commit(weekly, lease, ['new'], now + week)
  expect(await db.backlog(weekly)).toEqual([{ item: 'new', route: null }])
})

it('never silently substitutes an hourly schedule if reviewed timing is missing', async () => {
  const target = { ...binding, id: 'missing-slot' }
  await db.register(target)
  await expect(db.activate(target, Number.NaN)).rejects.toThrow()
  await db.activate(target, now + 3600000)
  now += 3600000
  const lease = (await db.claim(target))!
  await expect(db.commit(target, lease, ['1'], undefined as unknown as number)).rejects.toThrow()
})

import { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { workflowSchema } from './workflowSchema'
import { WorkflowStore } from './workflowStore'

const pg = new PGlite()
const who = { account: 'A', org: '팀' }
let now = 100
const db = new WorkflowStore(pg, () => now)
const binding = { ...who, id: 'b', asset: 'a', version: 1, machine: 'pc', source: 's', destination: 'r', config: 'sealed' }
beforeAll(async () => { await pg.exec(workflowSchema) }, 30000)
afterAll(async () => { await pg.close() })

it('pins an immutable version and schedules only after confirmation by its owner', async () => {
  await db.save(who, 'a', 0, 'cipher-v1')
  await expect(db.save(who, 'a', 0, 'stale')).rejects.toThrow()
  await db.register(binding)
  await db.save(who, 'a', 1, 'cipher-v2')
  expect(await db.claim(binding)).toBeNull()
  await expect(db.activate({ ...binding, account: 'B' })).rejects.toThrow()
  await expect(db.activate({ ...binding, config: 'changed' })).rejects.toThrow()
  await db.activate(binding)
  expect(await db.claim(binding)).toBeNull()
  now += 3600000
  const winners = (await Promise.all([db.claim(binding), db.claim(binding)])).filter(x => x !== null)
  expect(winners).toHaveLength(1)
  const lease = winners[0]!
  expect(lease).toMatchObject({ after: 100, until: now, definition: 'cipher-v1' })
  now += 61000
  const next = await db.claim(binding)
  expect(next?.after).toBe(100)
  await expect(db.commit(binding, lease, ['old'])).rejects.toThrow()
  await db.commit(binding, next!, ['one', 'one', 'two'])
  expect(await db.pending(binding)).toEqual(['one', 'two'])
  expect(await db.claim(binding)).toBeNull()
  await db.pause(binding)
  expect(await db.pending(binding)).toEqual([])
  await db.activate(binding)
  now += 3600000
  expect((await db.claim(binding))?.after).toBe(next?.until)
})

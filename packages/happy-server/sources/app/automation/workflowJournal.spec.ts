import { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { workflowSchema, journalSchema } from './workflowSchema'
import { WorkflowStore } from './workflowStore'
import { WorkflowJournal } from './workflowJournal'

const pg = new PGlite()
let now = 1
const db = new WorkflowStore(pg, () => now)
const b = { account: 'A', org: '팀', id: 'one', asset: 'a', version: 1, machine: 'pc', source: 's', destination: 'repo', config: 'sealed' }
const other = { ...b, id: 'two', machine: 'pc2' }
beforeAll(async () => {
  await pg.exec(workflowSchema + journalSchema)
  await db.save(b, 'a', 0, 'v1')
  for (const target of [b, other]) {
    await db.register(target)
    await db.activate(target)
  }
  now += 3600000
  for (const target of [b, other]) await db.commit(target, (await db.claim(target))!, ['한글', 'duplicate'])
}, 30000)
afterAll(async () => { await pg.close() })

it('serializes the same source on one destination across bindings and also locks the issue', async () => {
  const first = new WorkflowJournal(pg, b, '한글', () => now)
  const intent = await first.open('issue', '한글')
  expect(intent.fresh).toBe(true)
  const resume = new WorkflowJournal(pg, b, '한글', () => now)
  expect(await resume.open('issue', '한글')).toMatchObject({ fresh: false, request: intent.request })
  await expect(new WorkflowJournal(pg, other, '한글').open('issue', '한글')).rejects.toThrow('conflict')
  await resume.settle(intent.request, '42')
  await resume.open('delegate', '42')
  const competing = new WorkflowJournal(pg, other, 'duplicate')
  await competing.settle((await competing.open('issue', 'duplicate')).request, '42')
  await expect(competing.open('delegate', '42')).rejects.toThrow('conflict')
  await expect(resume.open('delegate', '43')).rejects.toThrow()
  await db.pause(b)
  await expect(resume.open('issue', '한글')).rejects.toThrow()
})

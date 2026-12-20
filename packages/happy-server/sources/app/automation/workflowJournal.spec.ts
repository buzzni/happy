import { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { workflowSchema } from './workflowSchema'
import { WorkflowStore } from './workflowStore'
import { WorkflowJournal } from './workflowJournal'

const pg = new PGlite()
let now = 1
const db = new WorkflowStore(pg, () => now)
const b = { account: 'A', org: '팀', id: 'one', asset: 'a', version: 1, machine: 'pc', source: 's', destination: 'repo', config: 'sealed' }
const other = { ...b, id: 'two', machine: 'pc2' }
beforeAll(async () => {
  await pg.exec(workflowSchema)
  await db.save(b, 'a', 0, 'v1')
  for (const target of [b, other]) {
    await db.register(target)
    await db.activate(target, now + 3600000)
  }
  now += 3600000
  for (const target of [b, other]) {
    await db.commit(target, (await db.claim(target))!, ['한글', 'duplicate', '승인', '질문', '거절'], now + 3600000)
    for (const item of ['한글', 'duplicate', '승인']) await db.pin(target, item, 'bug')
  }
}, 30000)
afterAll(async () => { await pg.close() })

it('serializes the same source on one destination across bindings and also locks the issue', async () => {
  const unsent = await new WorkflowJournal(pg, b, 'duplicate').open('issue', 'duplicate')
  await unsent.cancelUnsent!()
  const first = new WorkflowJournal(pg, b, '한글', () => now)
  const intent = await first.open('issue', '한글')
  expect(intent.fresh).toBe(true)
  const resume = new WorkflowJournal(pg, b, '한글', () => now)
  expect(await resume.open('issue', '한글')).toMatchObject({ fresh: false, request: intent.request })
  await expect(new WorkflowJournal(pg, other, '한글').open('issue', '한글')).rejects.toThrow('conflict')
  await resume.settle(intent.request, '42')
  const held = await resume.open('delegate', '42')
  const competing = new WorkflowJournal(pg, other, 'duplicate')
  await competing.settle((await competing.open('issue', 'duplicate')).request, '42')
  await expect(competing.open('delegate', '42')).rejects.toThrow('conflict')
  await expect(resume.open('delegate', '43')).rejects.toThrow()
  await held.cancelUnsent!()
  expect((await competing.open('delegate', '42')).fresh).toBe(true)
  await expect(new WorkflowJournal(pg, other, '한글').open('issue', '한글')).rejects.toThrow('conflict')
  await db.pause(b)
  await expect(resume.open('issue', '한글')).rejects.toThrow()
})

it('binds a single publication to owner, verified head, expiry and active binding', async () => {
  const j = new WorkflowJournal(pg, other, '승인', () => now)
  await expect(j.approval('head')).rejects.toThrow()
  let ref = '승인'
  for (const step of ['issue', 'delegate', 'reproduce', 'fix', 'clean', 'review', 'verify']) {
    const { request } = await j.open(step, ref)
    ref = 'head'
    await j.settle(request, ref)
  }
  await expect(j.open('draft', 'head')).rejects.toThrow()
  const pending = await j.approval('head')
  await expect(j.decide({ ...other, account: 'B' }, pending.id, 'head', true)).rejects.toThrow()
  await expect(j.decide(other, pending.id, 'other', true)).rejects.toThrow()
  now += 3600000
  await expect(j.decide(other, pending.id, 'head', true)).rejects.toThrow()
  const renewed = await j.approval('head')
  expect(renewed.id).not.toBe(pending.id)
  await j.decide(other, renewed.id, 'head', true)
  await expect(j.decide(other, renewed.id, 'head', true)).rejects.toThrow()
  await db.pause(other)
  await db.activate(other, now + 3600000)
  await expect(j.open('draft', 'head')).rejects.toThrow()
  const again = await j.approval('head')
  await j.decide(other, again.id, 'head', true)
  await expect(j.open('draft', 'changed')).rejects.toThrow()
  const blocked = await j.open('draft', 'head')
  await blocked.cancelUnsent!()
  await expect(j.open('draft', 'head')).rejects.toThrow()
  const retry = await j.approval('head')
  expect(retry.id).not.toBe(again.id)
  await j.decide(other, retry.id, 'head', true)
  expect((await j.open('draft', 'head')).fresh).toBe(true)
  expect((await j.open('draft', 'head')).fresh).toBe(false)
})

it('does not accept isolated verification without an independently reviewed change', async () => {
  const j = new WorkflowJournal(pg, other, 'duplicate')
  await expect(j.open('verify', 'arbitrary')).rejects.toThrow()
})

it('prevents reporting cases from opening issues and keeps questions scoped to their owner', async () => {
  const j = new WorkflowJournal(pg, other, '질문', () => now)
  await db.pin(other, '질문', 'ask')
  await expect(j.open('issue', '질문')).rejects.toThrow()
  const first = await j.question()
  expect(await j.question()).toBe(first)
  await expect(j.answer({ ...other, account: 'C' }, first, 'summary')).rejects.toThrow()
  now += 3600000
  await expect(j.answer(other, first, 'skip')).rejects.toThrow()
  const renewed = await j.question()
  expect(renewed).not.toBe(first)
  await db.pause(other)
  await db.activate(other, now + 3600000)
  await expect(j.answer(other, renewed, 'skip')).rejects.toThrow()
  const latest = await j.question()
  await expect(j.answer(other, renewed, 'summary')).rejects.toThrow()
  await j.answer(other, latest, 'summary')
  await expect(j.answer(other, latest, 'skip')).rejects.toThrow()
  await expect(j.open('issue', '질문')).rejects.toThrow()
  expect((await j.open('report', '질문')).fresh).toBe(true)
})

it('retires an explicit decline without permitting a draft or reporting success', async () => {
  const j = new WorkflowJournal(pg, other, '거절', () => now)
  await db.pin(other, '거절', 'bug')
  let ref = '거절'
  for (const step of ['issue', 'delegate', 'reproduce', 'fix', 'clean', 'review', 'verify']) {
    const { request } = await j.open(step, ref)
    ref = 'tip'
    await j.settle(request, ref)
  }
  await expect(j.open('report', 'tip')).rejects.toThrow()
  const approval = await j.approval('tip')
  await j.decide(other, approval.id, 'tip', false)
  await expect(j.open('draft', 'tip')).rejects.toThrow()
  expect((await db.backlog(other)).map(row => row.item)).not.toContain('거절')
})

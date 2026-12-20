import { expect, it } from 'vitest'
import { nextWorkflowDue, tickWorkflow, type WorkflowHost } from './workflowTick'

function host(): WorkflowHost {
  return {
    active: async () => 'sealed',
    rules: async () => ({ mode: 'summary', cadence: 'hourly', weekdays: false, suggestions: 'report' }),
    access: async () => true,
    source: 's', dm: false, now: () => 10,
    claim: async () => null,
    read: async () => { throw Error('unexpected read') },
    commit: async () => { throw Error('unexpected commit') },
    pending: async () => [{ item: '글', route: null }],
    classify: async () => 'bug',
    pin: async (_, route) => route,
    execution: () => ({
      journal: {
        question: async () => 'question',
        open: async (step) => {
          expect(step).toBe('report')
          return { fresh: true, request: 'q', cancelUnsent: async () => {} }
        },
        settle: async () => {},
        finish: async () => {},
      },
      execute: async a => ({ ...a, result: 'done' }),
      lookup: async () => null,
    }),
  }
}
it('resumes backlog without another scheduled read and never develops in reporting mode', async () => {
  expect(await tickWorkflow(host())).toEqual([{ item: '글', state: 'done' }])
})
it('rejects a changed binding or a calendar without a reviewed local time', async () => {
  const h = host()
  h.rules = async () => ({ mode: 'pr', cadence: 'daily', weekdays: false, suggestions: 'ask' })
  await expect(tickWorkflow(h)).rejects.toThrow('unsupported')
  const revoked = host()
  revoked.active = async () => null
  await expect(tickWorkflow(revoked)).rejects.toThrow('inactive')
})
it('does not advance after the account changes across a read', async () => {
  const h = host()
  h.claim = async () => ({ due: 10, after: 1, until: 10, ticket: 'slot', definition: 'sealed' })
  h.read = async () => {
    h.access = async () => false
    return { source: 's', next: null, items: [] }
  }
  await expect(tickWorkflow(h)).rejects.toThrow('access')
})

it('keeps the hourly anchor and skips weekends at the reviewed time zone', async () => {
  const rules = await host().rules('sealed')
  const friday = Date.parse('2026-12-18T23:30:00+09:00')
  expect(nextWorkflowDue(rules, friday + 3700000, undefined, friday)).toBe(friday + 7200000)
  expect(nextWorkflowDue({ ...rules, weekdays: true }, friday, { timeZone: 'Asia/Seoul' }))
    .toBe(Date.parse('2026-12-21T00:30:00+09:00'))
})

it('follows a zoned calendar through daylight saving and rejects an unreviewed weekday', async () => {
  const rules = { ...await host().rules('sealed'), cadence: 'daily' }
  const sat = Date.parse('2026-03-07T09:00:00-05:00')
  const calendar = { timeZone: 'America/New_York', hour: 9, minute: 0 }
  expect(nextWorkflowDue(rules, sat, calendar)).toBe(sat + 23 * 3600000)
  expect(nextWorkflowDue({ ...rules, cadence: 'weekly' }, sat, { ...calendar, day: 1 }))
    .toBe(sat + 47 * 3600000)
  expect(() => nextWorkflowDue({ ...rules, cadence: 'weekly', weekdays: true }, sat, { ...calendar, day: 0 }))
    .toThrow()
})

it('leaves a conflicting item for review while continuing unrelated reports', async () => {
  const h = host()
  h.pending = async () => [{ item: '중복', route: 'summary' }, { item: '정상', route: 'summary' }]
  const execution = h.execution
  h.execution = item => {
    const env = execution(item)
    if (item === '중복') env.journal.open = async () => { throw Error('conflict') }
    return env
  }
  expect(await tickWorkflow(h)).toEqual([{ item: '중복', state: 'conflict' }, { item: '정상', state: 'done' }])
})

it('can finish an existing report during a source outage without advancing the failed page', async () => {
  const h = host()
  h.claim = async () => ({ due: 10, after: 1, until: 10, ticket: 'slot', definition: 'sealed' })
  h.read = async () => { throw Error('rate limit') }
  let finished = false
  const exec = h.execution('글')
  exec.journal.finish = async () => { finished = true }
  h.pending = async () => [{ item: '글', route: 'summary' }]
  h.execution = () => exec
  await expect(tickWorkflow(h)).rejects.toThrow('rate limit')
  expect(finished).toBe(true)
})

it('skips overdue collection on a local weekend while resuming a previous report', async () => {
  const h = host()
  h.calendar = { timeZone: 'Asia/Seoul' }
  h.now = () => Date.parse('2026-12-19T00:30:00+09:00')
  h.rules = async () => ({ mode: 'summary', cadence: 'hourly', weekdays: true, suggestions: 'report' })
  h.claim = async () => { throw Error('weekend claim') }
  expect(await tickWorkflow(h)).toEqual([{ item: '글', state: 'done' }])
})

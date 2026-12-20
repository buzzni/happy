import { expect, it } from 'vitest'
import { tickWorkflow, type WorkflowHost } from './workflowTick'

function host(): WorkflowHost {
  return {
    active: async () => 'sealed',
    rules: async () => ({ mode: 'summary', cadence: 'hourly', weekdays: false, suggestions: 'report' }),
    access: async () => true,
    source: 's',
    claim: async () => null,
    read: async () => { throw Error('unexpected read') },
    commit: async () => { throw Error('unexpected commit') },
    pending: async () => [{ item: '글', route: null }],
    classify: async () => 'bug',
    pin: async (_, route) => route,
    execution: () => ({
      journal: {
        open: async (step) => {
          expect(step).toBe('report')
          return { fresh: true, request: 'q' }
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
it('rejects a changed binding or a calendar outside the hourly pilot', async () => {
  const h = host()
  h.rules = async () => ({ mode: 'pr', cadence: 'daily', weekdays: false, suggestions: 'ask' })
  await expect(tickWorkflow(h)).rejects.toThrow('unsupported')
  const revoked = host()
  revoked.active = async () => null
  await expect(tickWorkflow(revoked)).rejects.toThrow('inactive')
})
it('does not advance after the account changes across a read', async () => {
  const h = host()
  h.claim = async () => ({ after: 1, until: 10, ticket: 'slot', definition: 'sealed' })
  h.read = async () => {
    h.access = async () => false
    return { source: 's', next: null, items: [] }
  }
  await expect(tickWorkflow(h)).rejects.toThrow('access')
})

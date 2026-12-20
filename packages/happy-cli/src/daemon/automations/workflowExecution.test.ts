import { expect, it } from 'vitest'
import { runFeedback, type Execution, type Step } from './workflowExecution'

function setup() {
  const calls: Step[] = []
  const entries = new Map<string, { request: string; result?: string }>()
  const env: Execution = {
    access: async () => true,
    journal: {
      async open(step, subject) {
        const request = step + ':' + subject
        const prior = entries.get(request)
        if (prior) return { ...prior, fresh: false }
        entries.set(request, { request })
        return { request, fresh: true }
      },
      async settle(request, result) { entries.get(request)!.result = result },
      async finish() {},
    },
    async execute(action) {
      calls.push(action.step)
      return { ...action, result: action.step + '-ref' }
    },
    lookup: async () => null,
  }
  return { calls, env }
}

it('does not write twice when an issue response is lost and stops on revocation', async () => {
  const { env, calls } = setup()
  const write = env.execute
  env.execute = async action => { await write(action); return null }
  expect(await runFeedback('글', 'bug', env)).toBe('uncertain')
  expect(await runFeedback('글', 'bug', env)).toBe('uncertain')
  env.execute = write
  env.lookup = async a => ({ ...a, result: '42' })
  env.access = async step => step !== 'delegate'
  expect(await runFeedback('글', 'bug', env)).toBe('blocked')
  expect(calls).toEqual(['issue'])
})
it('does not delegate a suggestion or trust a receipt for another request', async () => {
  const { env, calls } = setup()
  expect(await runFeedback('글', 'ask', env)).toBe('needs-owner')
  env.execute = async a => ({ ...a, request: 'different', result: '42' })
  expect(await runFeedback('글', 'bug', env)).toBe('uncertain')
  expect(calls).toEqual([])
})

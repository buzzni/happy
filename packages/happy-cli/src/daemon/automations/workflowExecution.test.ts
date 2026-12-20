import { expect, it } from 'vitest'
import { runFeedback, type Execution, type Step } from './workflowExecution'

function setup() {
  const calls: Step[] = []
  const entries = new Map<string, { request: string; result?: string }>()
  const env: Execution = {
    access: async () => true,
    journal: {
      question: async () => 'question',
      async open(step, subject) {
        const request = step + ':' + subject
        const prior = entries.get(request)
        if (prior) return { ...prior, fresh: false }
        entries.set(request, { request })
        return { request, fresh: true, cancelUnsent: async () => { entries.delete(request) } }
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

it('requires fresh independent evidence and approval, then recovers DM without a new draft', async () => {
  const { env, calls } = setup()
  let approved = false
  let ci = false
  env.journal.approval = async () => ({ state: approved ? 'approved' : 'pending' })
  env.current = async () => true
  env.checks = async () => ci
  env.dm = true
  env.publish = async a => { calls.push(a.step); return { ...a, result: 'draft' } }
  const execute = env.execute
  env.execute = async a => {
    const receipt = (await execute(a))!
    if (a.step === 'dm') return null
    if (a.step === 'reproduce') return { ...receipt, reproduced: true }
    if (a.step === 'review') return { ...receipt, independent: true, unresolved: 0, result: a.subject }
    if (a.step === 'verify') return { ...receipt, passed: true, result: a.subject }
    return receipt
  }
  expect(await runFeedback('글', 'bug', env)).toBe('approval')
  expect(calls).toEqual(['issue', 'delegate', 'reproduce', 'fix', 'clean', 'review', 'verify'])
  approved = true
  expect(await runFeedback('글', 'bug', env)).toBe('checks')
  ci = true
  expect(await runFeedback('글', 'bug', env)).toBe('uncertain')
  env.lookup = async a => ({ ...a, result: 'receipt' })
  expect(await runFeedback('글', 'bug', env)).toBe('done')
  expect(calls.slice(7)).toEqual(['draft', 'report', 'dm'])
})

it('refuses to verify a review on the wrong commit', async () => {
  const { env, calls } = setup()
  const execute = env.execute
  env.execute = async a => ({ ...(await execute(a))!, reproduced: true, independent: true, unresolved: 0 })
  expect(await runFeedback('글', 'bug', env)).toBe('quality')
  expect(calls).not.toContain('verify')
})

it('rechecks the commit after approval before invoking the publisher', async () => {
  const { env, calls } = setup()
  env.current = async () => true
  env.publish = async a => { calls.push(a.step); return { ...a, result: 'draft' } }
  env.journal.approval = async () => {
    env.current = async () => false
    return { state: 'approved' }
  }
  const execute = env.execute
  env.execute = async a => ({ ...(await execute(a))!, result: a.subject, reproduced: true,
    independent: true, unresolved: 0, passed: true })
  expect(await runFeedback('글', 'bug', env)).toBe('blocked')
  expect(calls).not.toContain('draft')
})

it('never falls back to the development transport when a publisher is unavailable', async () => {
  const { env, calls } = setup()
  env.current = async () => true
  env.journal.approval = async () => ({ state: 'approved' })
  const execute = env.execute
  env.execute = async a => ({ ...(await execute(a))!, result: a.subject, reproduced: true,
    independent: true, unresolved: 0, passed: true })
  expect(await runFeedback('글', 'bug', env)).toBe('blocked')
  expect(calls).not.toContain('draft')
})

it('releases a new intent only when access stops before execution', async () => {
  const { env, calls } = setup()
  let count = 0
  env.access = async () => ++count !== 2
  expect(await runFeedback('글', 'summary', env)).toBe('blocked')
  expect(calls).toEqual([])
  expect(await runFeedback('글', 'summary', env)).toBe('done')
  expect(calls).toEqual(['report'])
})

it.each(['report', 'dm'] as const)('rechecks CI after opening a fresh %s intent and retries only the unsent step', async step => {
  const { env, calls } = setup()
  let green = true
  let drop = true
  const open = env.journal.open
  env.journal.open = async (next, subject) => {
    const intent = await open(next, subject)
    if (drop && next === step) green = false
    return intent
  }
  env.current = async () => true
  env.checks = async () => green
  env.journal.approval = async () => ({ state: 'approved' })
  env.dm = true
  env.publish = async a => { calls.push(a.step); return { ...a, result: 'draft' } }
  const execute = env.execute
  env.execute = async a => ({ ...(await execute(a))!, result: a.subject, reproduced: true,
    independent: true, unresolved: 0, passed: true })
  expect(await runFeedback('글', 'bug', env)).toBe('checks')
  expect(calls).not.toContain(step)
  drop = false
  green = true
  expect(await runFeedback('글', 'bug', env)).toBe('done')
  expect(calls.slice(7)).toEqual(['draft', 'report', 'dm'])
})

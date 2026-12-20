import { collectWorkflowItems } from './workflowSource'
import { runFeedback, type Execution } from './workflowExecution'

type Route = 'bug' | 'summary' | 'ask' | 'skip'
type Lease = { ticket: string; after: number; until: number; definition: string }
type Rules = { mode: 'summary' | 'pr'; cadence: string; weekdays: boolean; suggestions: 'ask' | 'report' }

// All ports are bound to one immutable reviewed configuration, never taken from model output.
export type WorkflowHost = {
  source: string
  active(): Promise<string | null>
  rules(sealed: string): Promise<Rules>
  access(): Promise<boolean>
  claim(): Promise<Lease | null>
  read: Parameters<typeof collectWorkflowItems>[2]
  commit(lease: Lease, refs: string[]): Promise<void>
  pending(): Promise<{ item: string; route: Route | null }[]>
  classify(item: string): Promise<'bug' | 'suggestion' | 'uncertain' | 'other'>
  pin(item: string, branch: Route): Promise<Route>
  execution(item: string): Omit<Execution, 'access'>
}

function choose(rules: Rules, kind: string): Route {
  if (kind === 'other') return 'skip'
  if (rules.mode === 'summary') return 'summary'
  if (kind === 'bug') return 'bug'
  if (kind === 'suggestion' && rules.suggestions === 'report') return 'summary'
  return 'ask'
}

// Called by a worker wake-up. Resuming approval and delivery never requires a new source slot.
export async function tickWorkflow(host: WorkflowHost) {
  const definition = await host.active()
  if (!definition) throw Error('inactive')
  const rules = await host.rules(definition)
  if (rules.cadence !== 'hourly' || rules.weekdays !== false ||
      !['pr', 'summary'].includes(rules.mode) || !['ask', 'report'].includes(rules.suggestions) ||
      (rules.mode === 'summary' && rules.suggestions !== 'report')) throw Error('unsupported')
  const access = async () => await host.active() === definition && await host.access() === true
  if (!await access()) throw Error('access')
  const lease = await host.claim()
  if (lease) {
    if (lease.definition !== definition) throw Error('stale')
    const { after, until } = lease
    const refs = await collectWorkflowItems({ after, until, source: host.source }, access, q => host.read(q))
    if (!await access()) throw Error('access')
    await host.commit(lease, refs)
  }

  const results = []
  for (const record of await host.pending()) {
    if (!await access()) throw Error('access')
    const { item } = record
    let route = record.route
    if (!route) {
      const candidate = choose(rules, await host.classify(item))
      if (!await access()) throw Error('access')
      route = await host.pin(item, candidate)
    }
    if (route === 'skip') continue
    if (route === 'bug' && rules.mode !== 'pr') throw Error('inconsistent route')
    const state = await runFeedback(item, route, { ...host.execution(item), access })
    results.push({ item, state })
  }
  return results
}

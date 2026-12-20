import { computeNextRunAt } from './automationDomain'
import { collectWorkflowItems } from './workflowSource'
import { runFeedback, type Execution } from './workflowExecution'

type Route = 'bug' | 'summary' | 'ask' | 'skip'
type Lease = { due: number; ticket: string; after: number; until: number; definition: string }
type Rules = { mode: 'summary' | 'pr'; cadence: string; weekdays: boolean; suggestions: 'ask' | 'report' }

type Calendar = { timeZone: string; hour?: number; minute?: number; day?: number }

function validate(rules: Rules, calendar?: Calendar) {
  if (!['pr', 'summary'].includes(rules.mode) || !['ask', 'report'].includes(rules.suggestions) ||
      (rules.mode === 'summary' && rules.suggestions !== 'report') || typeof rules.weekdays !== 'boolean' ||
      !['hourly', 'daily', 'weekly'].includes(rules.cadence)) throw Error('unsupported')
  if (rules.cadence === 'hourly' && !rules.weekdays) return
  if (!calendar?.timeZone) throw Error('unsupported calendar')
  new Intl.DateTimeFormat('en-US', { timeZone: calendar.timeZone })
  if (rules.cadence === 'hourly') return
  const { hour, minute, day } = calendar
  const valid = (n: number | undefined, max: number) => n !== undefined && Number.isInteger(n) && n >= 0 && n <= max
  if (!valid(hour, 23) || !valid(minute, 59) ||
      (rules.cadence === 'weekly' && (!valid(day, 6) || (rules.weekdays && (day === 0 || day === 6))))) {
    throw Error('unsupported calendar')
  }
}

function weekend(at: number, timeZone: string) {
  const local = new Intl.DateTimeFormat('en-US', { weekday: 'short', timeZone })
  return ['Sat', 'Sun'].includes(local.format(at))
}

export function nextWorkflowDue(rules: Rules, now: number, calendar?: Calendar, anchor = now) {
  validate(rules, calendar)
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(anchor) || anchor > now) throw Error('clock')
  if (rules.cadence === 'hourly') {
    const hour = 3600000
    let next = anchor + (1 + Math.floor((now - anchor) / hour)) * hour
    while (rules.weekdays && weekend(next, calendar!.timeZone)) next += hour
    return next
  }
  const time = { hour: calendar!.hour!, minute: calendar!.minute!, timeZone: calendar!.timeZone }
  const days = rules.cadence === 'weekly' ? [calendar!.day!] : rules.weekdays ? [1, 2, 3, 4, 5] : null
  const next = computeNextRunAt(days
    ? { kind: 'weekly-zoned', days, ...time } : { kind: 'daily-zoned', ...time }, now)
  if (!next || next <= now) throw Error('unsupported calendar')
  return next
}

// All ports are bound to one immutable reviewed configuration, never taken from model output.
export type WorkflowHost = {
  calendar?: Calendar
  source: string
  active(): Promise<string | null>
  rules(sealed: string): Promise<Rules>
  now(): number
  dm: boolean
  access(required: { mode: Rules['mode']; dm: boolean }): Promise<boolean>
  claim(): Promise<Lease | null>
  read: Parameters<typeof collectWorkflowItems>[2]
  commit(lease: Lease, refs: string[], nextDue: number): Promise<void>
  pending(): Promise<{ item: string; route: Route | null }[]>
  classify(item: string): Promise<'bug' | 'suggestion' | 'uncertain' | 'other'>
  pin(item: string, branch: Route): Promise<Route>
  execution(item: string): Omit<Execution, 'access' | 'dm'>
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
  validate(rules, host.calendar)
  const { mode } = rules
  const { dm } = host
  const access = async () => await host.active() === definition && await host.access({ mode, dm }) === true
  if (!await access()) throw Error('access')
  const offDay = rules.weekdays && weekend(host.now(), host.calendar!.timeZone)
  const lease = offDay ? null : await host.claim()
  if (lease) {
    if (lease.definition !== definition) throw Error('stale')
    const { after, until } = lease
    let refs: string[]
    try {
      refs = await collectWorkflowItems({ after, until, source: host.source }, access, q => host.read(q))
    } catch (error) {
      // Keep the failed window uncommitted, but reconcile earlier items if still authorized.
      if (await access()) await resumePending(host, rules, access, dm)
      throw error
    }
    if (!await access()) throw Error('access')
    await host.commit(lease, refs, nextWorkflowDue(rules, until, host.calendar, lease.due))
  }

  return resumePending(host, rules, access, dm)
}

async function resumePending(host: WorkflowHost, rules: Rules, access: () => Promise<boolean>, dm: boolean) {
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
    try {
      const state = await runFeedback(item, route, { ...host.execution(item), access, dm })
      results.push({ item, state })
    } catch (error) {
      // Only a known ownership conflict is item-local. Propagate failures of the host or account.
      if (!(error instanceof Error) || error.message !== 'conflict') throw error
      results.push({ item, state: 'conflict' as const })
    }
  }
  return results
}

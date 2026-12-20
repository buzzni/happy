export type Step = 'issue' | 'delegate' | 'reproduce' | 'fix' | 'clean' | 'review' | 'verify' | 'draft' | 'report' | 'dm'
type Action = { step: Step; subject: string; request: string }
type Receipt = Action & {
  result: string; reproduced?: boolean; independent?: boolean; unresolved?: number; passed?: boolean
}
type Intent =
  | { request: string; fresh: true; cancelUnsent: () => Promise<void> }
  | { request: string; fresh: false; result?: string }
export type Execution = {
  access: (step: Step) => Promise<boolean>
  current?: (head: string) => Promise<boolean>
  checks?: (head: string, draft: string) => Promise<boolean>
  dm?: boolean
  journal: {
    question(): Promise<string>
    approval?: (head: string) => Promise<{ state: string }>
    open(step: Step, subject: string): Promise<Intent>
    settle(request: string, result: string): Promise<void>
    finish(): Promise<void>
  }
  publish?(action: Action & { step: 'draft' }): Promise<Receipt | null>
  execute(action: Action & { step: Exclude<Step, 'draft'> }): Promise<Receipt | null>
  lookup(action: Action): Promise<Receipt | null>
}

async function perform(env: Execution, step: Step, subject: string, ready?: () => Promise<boolean>) {
  if (await env.access(step) !== true) return { stop: 'blocked' } as const
  const intent = await env.journal.open(step, subject)
  if (!intent.fresh && intent.result) return { value: intent.result }
  const { request } = intent
  const action = { request, step, subject }
  // Never release an intent after the transport has been called, even if it threw.
  let permitted = false
  try {
    if (await env.access(step) !== true) return { stop: 'blocked' } as const
    if (intent.fresh && ready && !await ready()) return { stop: 'checks' } as const
    if (intent.fresh && step === 'draft' && (!env.publish || await env.current?.(subject) !== true)) {
      return { stop: 'blocked' } as const
    }
    permitted = true
  } finally {
    if (intent.fresh && !permitted) await intent.cancelUnsent()
  }
  let receipt: Receipt | null
  if (!intent.fresh) receipt = await env.lookup(action)
  else if (step === 'draft') receipt = await env.publish!({ ...action, step })
  else receipt = await env.execute({ ...action, step })
  if (!receipt || receipt.request !== request || receipt.step !== step || receipt.subject !== subject ||
      typeof receipt.result !== 'string' || !receipt.result.trim()) return { stop: 'uncertain' } as const
  if ((step === 'reproduce' && receipt.reproduced !== true) ||
      (step === 'review' && (receipt.independent !== true || receipt.unresolved !== 0 || receipt.result !== subject)) ||
      (step === 'verify' && (receipt.passed !== true || receipt.result !== subject))) return { stop: 'quality' } as const
  await env.journal.settle(request, receipt.result)
  return { value: receipt.result }
}

export async function runFeedback(item: string, route: 'bug' | 'ask' | 'summary', env: Execution) {
  if (route === 'ask') {
    await env.journal.question()
    return 'needs-owner'
  }
  if (route !== 'bug' && route !== 'summary') return 'blocked'
  let reportSubject = item
  let ready = async () => true
  if (route === 'bug') {
    let ref = item
    for (const step of ['issue', 'delegate', 'reproduce', 'fix', 'clean', 'review', 'verify'] as const) {
      const action = await perform(env, step, ref)
      if (action.stop) return action.stop
      ref = action.value
    }
    const head = ref
    if (await env.current?.(head) !== true || await env.access('draft') !== true) return 'blocked'
    const approval = await env.journal.approval?.(head)
    if (approval?.state !== 'approved' && approval?.state !== 'used') return 'approval'
    if (!env.publish || await env.current?.(head) !== true) return 'blocked'
    const draft = await perform(env, 'draft', head)
    if (draft.stop) return draft.stop
    reportSubject = draft.value
    ready = async () => await env.current?.(head) === true && await env.checks?.(head, draft.value) === true
  }
  if (!await ready()) return 'checks'
  const report = await perform(env, 'report', reportSubject, ready)
  if (report.stop) return report.stop
  if (env.dm) {
    if (!await ready()) return 'checks'
    const delivery = await perform(env, 'dm', report.value, ready)
    if (delivery.stop) return delivery.stop
  }
  await env.journal.finish()
  return 'done'
}

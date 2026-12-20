export type Step = 'issue' | 'delegate' | 'report'
type Action = { step: Step; subject: string; request: string }
type Receipt = Action & { result: string }
type Intent = { request: string; fresh: boolean; result?: string }
export type Execution = {
  access: (step: Step) => Promise<boolean>
  journal: {
    open(step: Step, subject: string): Promise<Intent>
    settle(request: string, result: string): Promise<void>
    finish(): Promise<void>
  }
  execute(action: Action): Promise<Receipt | null>
  lookup(action: Action): Promise<Receipt | null>
}

async function perform(env: Execution, step: Step, subject: string) {
  if (await env.access(step) !== true) return { stop: 'blocked' } as const
  const { request, fresh, result } = await env.journal.open(step, subject)
  if (result) return { value: result }
  const action = { request, step, subject }
  // A crash between intent and receipt is ambiguous. Only the first caller may write.
  if (await env.access(step) !== true) return { stop: 'blocked' } as const
  const receipt = fresh ? await env.execute(action) : await env.lookup(action)
  if (!receipt || receipt.request !== request || receipt.step !== step || receipt.subject !== subject ||
      typeof receipt.result !== 'string' || !receipt.result.trim()) return { stop: 'uncertain' } as const
  await env.journal.settle(request, receipt.result)
  return { value: receipt.result }
}

export async function runFeedback(item: string, route: 'bug' | 'ask' | 'summary', env: Execution) {
  if (route === 'ask') return 'needs-owner'
  if (route === 'bug') {
    const issue = await perform(env, 'issue', item)
    if (issue.stop) return issue.stop
    const session = await perform(env, 'delegate', issue.value)
    if (session.stop) return session.stop
    return 'delegated'
  }
  if (route !== 'summary') return 'blocked'
  const report = await perform(env, 'report', item)
  if (report.stop) return report.stop
  await env.journal.finish()
  return 'done'
}

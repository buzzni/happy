import { logger } from '@/ui/logger'

// Never include request/actor identifiers, response text, account labels or error messages. `turn` names its failure by
// a fixed upper-case code only (`result=error code=START_ACCOUNT_EXHAUSTED`).
type Step = 'start' | 'reserve' | 'claim' | 'observe' | 'delivery' | 'turn' | 'roster'
  | 'http-start' | 'http-shared-start' | 'http-reserve' | 'http-claim' | 'http-observe' | 'http-delivery' | 'http-turn'
type PauseReason = 'account' | 'start-budget' | 'capacity' | 'transition' | 'studio-retry' | 'daemon-retry' | 'start-retry'
const states = new Set(['allowed', 'wait', 'off', 'reserved', 'claimed', 'observed', 'attempting', 'unavailable', 'required', 'start_wait', 'unsupported', 'inapplicable', 'invalid'])
const code = (value: unknown) => typeof value === 'string' && /^[A-Z0-9_]{1,64}$/.test(value) ? ` code=${value}` : ''

function record(fields: string, started: number) {
  try {
    logger.debug(`[timing] setup-token-admission ${fields} elapsedMs=${Math.round(performance.now() - started)}`)
  } catch { /* Observability must never change an authorization decision. */ }
}

/** Client request times include local IPC. Daemon http-* times run until response headers. */
export async function timeAdmission<T>(step: Step, request: () => Promise<T>): Promise<T> {
  const started = performance.now()
  let result = 'error'
  try {
    const value = await request()
    const reply = value as { state?: unknown; status?: unknown; retryAfterMs?: unknown; error?: unknown } | undefined
    const state = reply?.state
    const status = reply?.status
    result = step === 'roster' ? 'done'
      : step === 'turn' && state === 'refused' ? `error${code(reply?.error)}`
      : typeof status === 'number' && Number.isInteger(status) && status >= 100 && status < 600 ? String(status)
      : typeof state === 'string' && states.has(state) ? state : 'other'
    if ((state === 'wait' || state === 'start_wait') && typeof reply?.retryAfterMs === 'number' && Number.isFinite(reply.retryAfterMs)) {
      result += ` retryAfterMs=${Math.round(reply.retryAfterMs)}`
    }
    return value
  } catch (error) {
    if (step === 'turn') result = `error${code((error as Error)?.message)}`
    throw error
  } finally {
    record(`step=${step} result=${result}`, started)
  }
}

export async function timeAdmissionPause(reason: PauseReason, ms: number, pause: () => Promise<void>) {
  const started = performance.now()
  let result = 'interrupted'
  try {
    await pause()
    result = 'done'
  } finally {
    record(`step=pause reason=${reason} plannedMs=${Math.round(ms)} result=${result}`, started)
  }
}

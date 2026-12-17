import { logger } from '@/ui/logger'

// Never include request/actor identifiers, response text, account labels or errors.
type Step = 'start' | 'reserve' | 'claim' | 'observe' | 'delivery' | 'turn' | 'roster'
  | 'http-start' | 'http-shared-start' | 'http-reserve' | 'http-claim' | 'http-observe' | 'http-delivery' | 'http-turn'
type PauseReason = 'account' | 'start-budget' | 'capacity' | 'transition' | 'studio-retry' | 'daemon-retry' | 'start-retry'
const states = new Set(['allowed', 'wait', 'off', 'reserved', 'claimed', 'observed', 'attempting', 'unavailable'])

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
    const reply = value as { state?: unknown; status?: unknown; retryAfterMs?: unknown } | undefined
    const state = reply?.state
    const status = reply?.status
    result = step === 'roster' ? 'done'
      : typeof status === 'number' && Number.isInteger(status) && status >= 100 && status < 600 ? String(status)
      : typeof state === 'string' && states.has(state) ? state : 'other'
    if (state === 'wait' && typeof reply?.retryAfterMs === 'number' && Number.isFinite(reply.retryAfterMs)) {
      result += ` retryAfterMs=${Math.round(reply.retryAfterMs)}`
    }
    return value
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

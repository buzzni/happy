import { createHash } from 'node:crypto'
import type { UsageRateLimitsV1 } from '@slopus/happy-wire'
import { codexRateLimits } from '@/usage/aiRateLimits'

type QuotaWindow = { usedPercent?: number; windowMinutes?: number; resetAtMs?: number }
export type ProxyQuotaParser = (headers: Headers, status: number) => {
  primary: QuotaWindow; secondary: QuotaWindow
} | null
export type ProxyQuotaObservation = { accountIdentity: string; rateLimits: UsageRateLimitsV1 }

const MAX_PREFIX_BYTES = 64 * 1024
const MAX_OBSERVATIONS = 256

function responseId(line: string): string | null {
  if (!line.startsWith('data:')) return null
  try {
    const event = JSON.parse(line.slice(5)) as { type?: unknown; response?: { id?: unknown } } | null
    const id = event?.response?.id
    return event?.type === 'response.created' && typeof id === 'string' && id.length > 0 && id.length <= 256 ? id : null
  } catch {
    return null
  }
}

function observeResponseId(body: ReadableStream<Uint8Array>, observe: (id: string) => void) {
  const decoder = new TextDecoder()
  let prefix = '', remaining = MAX_PREFIX_BYTES
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      if (remaining > 0) {
        prefix += decoder.decode(chunk.subarray(0, remaining), { stream: true })
        remaining -= chunk.byteLength
        let newline: number
        while ((newline = prefix.indexOf('\n')) >= 0) {
          const id = responseId(prefix.slice(0, newline))
          prefix = prefix.slice(newline + 1)
          if (!id) continue
          observe(id)
          remaining = 0
          break
        }
        if (remaining <= 0) prefix = ''
      }
      controller.enqueue(chunk)
    },
  }))
}

function payerIdentity(headers: Headers): string | null {
  const workspace = headers.get('chatgpt-account-id')?.trim()
  const token = headers.get('authorization')?.match(/^Bearer ([^ ]+)$/i)?.[1]
  if (!workspace || workspace.length > 256 || !token) return null
  try {
    const subject: unknown = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString())?.sub
    if (typeof subject !== 'string' || !subject.trim()) return null
    // Same namespace as the Studio catalog. Workspace IDs alone can be shared.
    return createHash('sha256').update(JSON.stringify(['codex', 'quota', workspace, subject.trim()])).digest('hex')
  } catch {
    return null
  }
}

export function createCodexProxyQuotaObservation(parseQuota: ProxyQuotaParser, upstreamFetch = fetch) {
  const observations = new Map<string, ProxyQuotaObservation | null>()
  return {
    fetch: (async (input, init) => {
      const response = await upstreamFetch(input, init)
      try {
        const url = new URL(input instanceof Request ? input.url : input)
        if (url.origin !== 'https://chatgpt.com' || !url.pathname.endsWith('/responses') || init?.method !== 'POST'
          || !response.ok || !response.body || !response.headers.get('content-type')?.includes('text/event-stream')) return response
        // The runtime proxy sets both headers after selecting the payer.
        const accountIdentity = payerIdentity(new Headers(init.headers))
        if (!accountIdentity) return response
        const observedAt = Date.now()
        const parsed = parseQuota(response.headers, response.status)
        const window = (value: QuotaWindow) => ({
          usedPercent: value.usedPercent, windowDurationMins: value.windowMinutes, resetsAt: value.resetAtMs,
        })
        const rateLimits = parsed && codexRateLimits({ primary: window(parsed.primary), secondary: window(parsed.secondary) })
        if (!rateLimits) return response
        const body = observeResponseId(response.body, id => {
          // A duplicate identifier cannot establish which response supplied the quota.
          observations.set(id, observations.has(id) ? null : { accountIdentity, rateLimits: { ...rateLimits, observedAt } })
          if (observations.size > MAX_OBSERVATIONS) {
            const oldest = observations.keys().next().value
            if (oldest !== undefined) observations.delete(oldest)
          }
        })
        return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers })
      } catch { /* Quota telemetry may never affect the API response. */ }
      return response
    }) satisfies typeof fetch,
    usageForResponse(id: string): ProxyQuotaObservation | null {
      const observation = observations.get(id) ?? null
      observations.delete(id)
      return observation
    },
  }
}

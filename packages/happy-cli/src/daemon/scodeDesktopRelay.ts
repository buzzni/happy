/**
 * `happy scode` on a PC whose own Saycode Desktop is not there (Saycode Desktop specs/terminal-remote-work-pc).
 *
 * The request waits in this daemon's state, which reaches the account's apps encrypted with this PC's key. The Desktop
 * of this PC's person (its owner, or the member it is assigned to) shows its approval dialog and starts the
 * conversation on this PC through its own new-conversation path. Before it changes anything it claims the request over
 * the `scode-relay` machine RPC, so when that person has two Desktops open the first one to act wins, and only the
 * claimer's answer counts.
 *
 * The daemon does not ask an app directly (`callUserRpc`): a work machine daemon may not send `rpc-call`, and in an
 * organization account every member's Desktop shares the account, so a direct call could land on a colleague's.
 */
import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import type { DaemonState, ScodeRelayRequest } from '@/api/types'
import { scodeRefusalReasonSchema, type ScodeRefusalReason } from '@/commands/scode/brokerClient'

export const SCODE_RELAY_METHOD = 'scode-relay'
const MAX_PENDING = 4
/** The Desktop keeps its approval open five minutes; this leaves it time to start the conversation after. */
export const SCODE_RELAY_TIMEOUT_MS = 6 * 60_000
/** A Desktop of the person says it saw the request almost at once; without that, none is open. */
const DEFAULT_SEEN_WAIT_MS = 20_000

export type ScodeRelayInput = Pick<ScodeRelayRequest, 'request' | 'inspection'>
export type ScodeRelayOutcome =
    | { type: 'ready'; sessionId: string; agent: 'claude' | 'codex' }
    | { type: 'refused'; reason: ScodeRefusalReason }
    | { type: 'no-desktop' }
    | { type: 'timeout' }
    | { type: 'busy' }
    | { type: 'cancelled' }
export type ScodeRelayRpcReply = { ok: true; claimToken?: string } | { ok: false; reason: 'gone' | 'claimed' | 'malformed' }

const id = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/)
const answerSchema = z.discriminatedUnion('type', [
    z.object({ type: z.literal('ready'), sessionId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/), agent: z.enum(['claude', 'codex']) }).strict(),
    z.object({ type: z.literal('refused'), reason: scodeRefusalReasonSchema }).strict(),
])
const rpcSchema = z.discriminatedUnion('op', [
    z.object({ op: z.literal('seen'), id }).strict(),
    z.object({ op: z.literal('claim'), id }).strict(),
    z.object({ op: z.literal('answer'), id, claimToken: z.string().min(1).max(128), result: z.unknown() }).strict(),
])

interface Pending {
    entry: ScodeRelayRequest
    seen: boolean
    claimToken: string | null
    settle(outcome: ScodeRelayOutcome): void
}

export function createScodeDesktopRelay(deps: {
    updateDaemonState(handler: (state: DaemonState | null) => DaemonState): Promise<void>
    now?: () => number
    seenWaitMs?: number
    timeoutMs?: number
    log?: (message: string) => void
}) {
    const now = deps.now ?? Date.now
    const pending = new Map<string, Pending>()
    let writes: Promise<void> = Promise.resolve()

    /** The whole list, from memory: this relay is the only writer of the field. Writes go one after another. */
    const publish = (): Promise<void> => {
        writes = writes.then(() => deps.updateDaemonState((state) => ({
            ...(state ?? { status: 'running' }),
            scodeRequests: [...pending.values()].map((item) => item.entry),
        }))).catch((error: unknown) => deps.log?.(`[scode-relay] daemon state not updated: ${error instanceof Error ? error.message : 'unknown'}`))
        return writes
    }

    return {
        /** Publishes the empty list: Desktop reads its presence as "this daemon serves `happy scode`". */
        advertise: publish,

        request(input: ScodeRelayInput, signal?: AbortSignal): Promise<ScodeRelayOutcome> {
            if (pending.size >= MAX_PENDING) return Promise.resolve({ type: 'busy' })
            if (signal?.aborted) return Promise.resolve({ type: 'cancelled' })
            const createdAt = now()
            const timeoutMs = deps.timeoutMs ?? SCODE_RELAY_TIMEOUT_MS
            const entry: ScodeRelayRequest = {
                v: 1, id: randomBytes(16).toString('base64url'), createdAt, expiresAt: createdAt + timeoutMs,
                request: input.request, ...(input.inspection ? { inspection: input.inspection } : {}),
            }
            return new Promise<ScodeRelayOutcome>((resolve) => {
                const timers: ReturnType<typeof setTimeout>[] = []
                const settle = (outcome: ScodeRelayOutcome) => {
                    if (!pending.delete(entry.id)) return
                    for (const timer of timers) clearTimeout(timer)
                    signal?.removeEventListener('abort', cancel)
                    void publish()
                    resolve(outcome)
                }
                const cancel = () => settle({ type: 'cancelled' })
                pending.set(entry.id, { entry, seen: false, claimToken: null, settle })
                signal?.addEventListener('abort', cancel, { once: true })
                timers.push(setTimeout(() => { if (!pending.get(entry.id)?.seen) settle({ type: 'no-desktop' }) }, deps.seenWaitMs ?? DEFAULT_SEEN_WAIT_MS))
                timers.push(setTimeout(() => settle({ type: 'timeout' }), timeoutMs))
                void publish()
            })
        },

        /** The Desktop's side: `seen` when it starts on a request, `claim` before it changes anything, `answer` once. */
        async rpc(params: unknown): Promise<ScodeRelayRpcReply> {
            const parsed = rpcSchema.safeParse(params)
            if (!parsed.success) return { ok: false, reason: 'malformed' }
            const call = parsed.data
            const item = pending.get(call.id)
            if (!item) return { ok: false, reason: 'gone' }
            if (call.op === 'seen') { item.seen = true; return { ok: true } }
            if (call.op === 'claim') {
                if (item.claimToken) return { ok: false, reason: 'claimed' }
                item.seen = true
                item.claimToken = randomBytes(24).toString('base64url')
                return { ok: true, claimToken: item.claimToken }
            }
            if (item.claimToken !== call.claimToken) return { ok: false, reason: 'claimed' }
            const answer = answerSchema.safeParse(call.result)
            if (!answer.success) return { ok: false, reason: 'malformed' }
            item.settle(answer.data)
            return { ok: true }
        },
    }
}

export type ScodeDesktopRelay = ReturnType<typeof createScodeDesktopRelay>

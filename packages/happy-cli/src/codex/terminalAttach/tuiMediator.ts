/**
 * Stands between a native Codex screen (`codex resume … --remote`) and the runner's app-server connection
 * (Saycode Desktop specs/terminal-native-agent T10·T11·T12·T12a, security invariants S2·S4·S5).
 *
 * The screen never talks to the app-server itself: approval requests reach every client subscribed to a thread, so a
 * direct connection could approve what the Saycode tool policy refused (measured with Codex 0.172.0, see the spec's
 * Phase 0 results). Instead the screen gets a narrow view of this one conversation:
 * - reads it needs are forwarded on the runner's connection, scoped to this thread and stripped of overrides;
 * - its messages, steers and interrupts go through the runner's own input path, so organization plan holds, model
 *   policy, Saycode prompts and usage booking are the same as for a message sent in the app;
 * - it sees only this thread's notifications, and an approval prompt only once the Saycode policy has decided to ask a
 *   person — answered through the same path as the app, first answer wins;
 * - anything else is refused.
 */

import { rewindUserText } from '@/prompt/promptProvenance'

export type PermissionDecision = 'approved' | 'approved_for_session' | 'denied' | 'abort'

export interface TuiMediatorDeps {
    threadId(): string
    /** The runner's own `initialize` answer — the screen must not re-initialize the runner's connection. */
    initializeResult(): unknown
    /** The runner's `thread/start` answer, to resume a conversation that has no history on disk yet. */
    threadStartResult(): Record<string, unknown> | null
    /** Whether a turn has started in this conversation. Before that there is no history to page through, and the
     * app-server refuses to resume or page it (`no rollout found`, `failed to load a bounded thread history page`). */
    hasHistory(): boolean
    /** One allowed request on the runner's app-server connection. */
    forward(method: string, params: unknown): Promise<unknown>
    /** Records the user row and queues the text as the next turn, as a message sent in the app. */
    submitTurn(text: string): Promise<void>
    steer(text: string): Promise<{ ok: true } | { ok: false; error: string }>
    interrupt(): Promise<void>
    answerPermission(callId: string, decision: PermissionDecision): void
    send(message: object): void
    /** The person's own words for an input the runner composed (Saycode guidance, lessons, title request around them). */
    displayInput?(text: string): string
    turnWaitMs?: number
}

const NOT_ALLOWED = -32601
const INVALID_PARAMS = -32602
const INTERNAL = -32603
const DEFAULT_TURN_WAIT_MS = 10 * 60_000

/** Reads of process-wide state the screen asks for at start; none of them changes anything. */
const GLOBAL_READS = new Set([
    'account/read', 'account/rateLimits/read', 'getAuthStatus', 'configRequirements/read', 'collaborationMode/list',
    'model/list', 'hooks/list', 'account/bedrock/checkGovCloudRequirements', 'config/read', 'skills/list',
    'plugin/installed', 'experimentalFeature/list', 'permissionProfile/list', 'modelProvider/list',
])
/** Reads and harmless bookkeeping about this conversation only. */
const THREAD_READS = new Set(['thread/read', 'thread/turns/list', 'thread/items/list', 'thread/goal/get', 'thread/backgroundTerminals/list', 'thread/readState/update'])
const EMPTY_PAGE = { data: [], nextCursor: null, backwardsCursor: null }
const PROMPTS = new Set(['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'])
/** Notifications without a thread that the screen shows. */
const GLOBAL_NOTIFICATIONS = new Set(['account/rateLimits/updated', 'account/updated'])

/** Saycode guidance the app adds to a message for the model; the person did not write it. */
const GUIDANCE_BLOCK = /<!-- saycode:client-turn-prompt:([a-z0-9]+-[a-z0-9]+):start -->\n[\s\S]*?\n<!-- saycode:client-turn-prompt:\1:end -->\n*/g
/** Items that carry user input, wherever they appear in a notification or a history page. */
const USER_INPUT_NOTIFICATIONS = new Set(['item/started', 'item/completed'])

/** Values the screen has no use for and must not hold: MCP headers and env, tokens, keys. */
function redactSecrets(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(redactSecrets)
    if (!value || typeof value !== 'object') return value
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => {
        if (/^(env|headers|http_headers|env_http_headers)$/i.test(key)) return [key, {}]
        if (typeof entry === 'string' && /(token|secret|password|api[_-]?key|authorization|bearer)/i.test(key)) return [key, '[redacted]']
        return [key, redactSecrets(entry)]
    }))
}

function textOf(input: unknown): string | null {
    if (!Array.isArray(input) || input.length === 0) return null
    const parts: string[] = []
    for (const item of input) {
        if (!item || typeof item !== 'object' || (item as { type?: unknown }).type !== 'text') return null
        const text = (item as { text?: unknown }).text
        if (typeof text !== 'string') return null
        parts.push(text)
    }
    const joined = parts.join('\n')
    return joined.trim() ? joined : null
}

function mapDecision(decision: unknown): PermissionDecision {
    if (decision === 'acceptForSession') return 'approved_for_session'
    if (decision === 'decline') return 'denied'
    if (decision === 'cancel') return 'abort'
    // `accept`, and the amendment variants: Saycode keeps its own allow rules, so this approves this one call only.
    return 'approved'
}

export function createTuiMediator(deps: TuiMediatorDeps) {
    const turnWaiters: Array<{ id: unknown; timer: ReturnType<typeof setTimeout> }> = []
    let currentTurnId: string | null = null
    let nextPromptId = 0
    const issuedByCall = new Map<string, string>()
    const callByIssued = new Map<string, string>()
    let closed = false

    const reply = (id: unknown, result: unknown) => { if (!closed) deps.send({ jsonrpc: '2.0', id, result }) }
    const fail = (id: unknown, code: number, message: string) => { if (!closed) deps.send({ jsonrpc: '2.0', id, error: { code, message } }) }
    const ours = (params: unknown) => !!params && typeof params === 'object' && (params as { threadId?: unknown }).threadId === deps.threadId()

    /** The screen shows a message as the person wrote it: what the runner added for the model stays out of it. */
    const shownText = (text: string): string => {
        const known = deps.displayInput?.(text)
        if (known !== undefined && known !== text) return known
        const visible = rewindUserText(text)
        return visible.replace(GUIDANCE_BLOCK, '').trim() || visible
    }
    const showUserInput = (value: unknown): unknown => {
        if (Array.isArray(value)) return value.map(showUserInput)
        if (!value || typeof value !== 'object') return value
        const record = value as { type?: unknown; content?: unknown }
        if (record.type === 'userMessage' && Array.isArray(record.content)) {
            const content = record.content.flatMap((part: any) => {
                if (part?.type !== 'text' || typeof part.text !== 'string') return [part]
                const text = shownText(part.text)
                return !text && part.text ? [] : [{ ...part, text }]
            })
            return { ...record, content }
        }
        return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, showUserInput(entry)]))
    }

    async function forwarded(id: unknown, method: string, params: unknown, transform: (result: any) => unknown = (result) => result) {
        try {
            reply(id, transform(await deps.forward(method, params)))
        } catch (error) {
            fail(id, INTERNAL, error instanceof Error ? error.message : 'request failed')
        }
    }

    async function handleRequest(id: unknown, method: string, params: any): Promise<void> {
        if (method === 'initialize') return reply(id, deps.initializeResult())
        // The screen authenticates through the runner: it sees the runner's login state, never its credential.
        if (method === 'getAuthStatus') return forwarded(id, method, { ...(params ?? {}), includeToken: false, refreshToken: false }, (result) => ({ ...redactSecrets(result) as object, authToken: null }))
        if (GLOBAL_READS.has(method)) return forwarded(id, method, params, method === 'config/read' || method === 'account/read' ? redactSecrets : undefined)
        if (method === 'thread/list') return forwarded(id, method, params, (result) => ({ ...EMPTY_PAGE, data: (result?.data ?? []).filter((thread: { id?: unknown }) => thread?.id === deps.threadId()) }))
        if (method === 'thread/loaded/list') return reply(id, { data: [deps.threadId()], nextCursor: null })
        const threadScoped = THREAD_READS.has(method) || ['thread/resume', 'thread/unsubscribe', 'turn/start', 'turn/steer', 'turn/interrupt'].includes(method)
        if (!threadScoped) return fail(id, NOT_ALLOWED, `${method} is not available from the terminal`)
        if (!ours(params)) return fail(id, INVALID_PARAMS, 'only this conversation is available from the terminal')

        // A conversation with no turn yet has no history: answered here from what the runner already knows.
        const fresh = !deps.hasHistory()
        if (fresh && (method === 'thread/turns/list' || method === 'thread/items/list')) return reply(id, EMPTY_PAGE)
        if (THREAD_READS.has(method)) return forwarded(id, method, params, showUserInput)
        if (method === 'thread/resume') {
            const start = deps.threadStartResult()
            if (fresh && start) return reply(id, { ...start, collaborationMode: null, turnsBackwardsCursor: null, itemsBackwardsCursor: null })
            const page = params.excludeTurns === undefined ? {} : { excludeTurns: params.excludeTurns }
            return forwarded(id, method, { threadId: deps.threadId(), ...page }, showUserInput)
        }
        // Leaving must not unsubscribe the runner's own connection.
        if (method === 'thread/unsubscribe') return reply(id, { status: 'unsubscribed' })
        if (method === 'turn/interrupt') { await deps.interrupt(); return reply(id, {}) }
        const text = textOf(params.input)
        if (!text) return fail(id, INVALID_PARAMS, 'only text can be sent from the terminal; attach files in Saycode')
        if (method === 'turn/steer') {
            const steered = await deps.steer(text)
            return steered.ok ? reply(id, { turnId: params.expectedTurnId ?? currentTurnId }) : fail(id, INTERNAL, steered.error)
        }
        // turn/start: answered with the turn the runner starts for it (its own `turn/started`).
        const timer = setTimeout(() => {
            const index = turnWaiters.findIndex((waiter) => waiter.id === id)
            if (index >= 0) { turnWaiters.splice(index, 1); fail(id, INTERNAL, 'the turn did not start') }
        }, deps.turnWaitMs ?? DEFAULT_TURN_WAIT_MS)
        turnWaiters.push({ id, timer })
        try {
            await deps.submitTurn(text)
        } catch (error) {
            const index = turnWaiters.findIndex((waiter) => waiter.id === id)
            if (index >= 0) { clearTimeout(turnWaiters[index]!.timer); turnWaiters.splice(index, 1) }
            fail(id, INTERNAL, error instanceof Error ? error.message : 'the message was not accepted')
        }
    }

    return {
        handleClientMessage(raw: string): void {
            if (closed) return
            let message: any
            try { message = JSON.parse(raw) } catch { return }
            if (!message || typeof message !== 'object') return
            // An answer to a prompt this mediator showed.
            if (message.method === undefined && message.id !== undefined) {
                const callId = callByIssued.get(String(message.id))
                if (!callId) return
                callByIssued.delete(String(message.id))
                issuedByCall.delete(callId)
                if (message.result && typeof message.result === 'object') deps.answerPermission(callId, mapDecision(message.result.decision))
                return
            }
            if (typeof message.method !== 'string' || message.id === undefined) return
            void handleRequest(message.id, message.method, message.params ?? {}).catch((error: unknown) =>
                fail(message.id, INTERNAL, error instanceof Error ? error.message : 'request failed'))
        },

        onRunnerNotification(method: string, params: any): void {
            if (closed || method === 'serverRequest/resolved') return
            if (ours(params)) {
                if (method === 'turn/started') {
                    currentTurnId = typeof params.turn?.id === 'string' ? params.turn.id : currentTurnId
                    const waiter = turnWaiters.shift()
                    if (waiter) { clearTimeout(waiter.timer); reply(waiter.id, { turn: params.turn }) }
                }
                if (method === 'turn/completed') currentTurnId = null
                deps.send({ jsonrpc: '2.0', method, params: USER_INPUT_NOTIFICATIONS.has(method) ? showUserInput(params) : params })
                return
            }
            if (GLOBAL_NOTIFICATIONS.has(method) && !(params && typeof params === 'object' && 'threadId' in params)) deps.send({ jsonrpc: '2.0', method, params })
        },

        /** The Saycode policy decided to ask a person about this call. */
        onPermissionRaised(callId: string, request: { method: string; params: any }): void {
            if (closed || !PROMPTS.has(request.method) || !ours(request.params) || issuedByCall.has(callId)) return
            const issued = `scode-${++nextPromptId}`
            issuedByCall.set(callId, issued)
            callByIssued.set(issued, callId)
            deps.send({ jsonrpc: '2.0', id: issued, method: request.method, params: request.params })
        },

        /** The prompt was answered elsewhere, expired or was withdrawn. */
        onPermissionSettled(callId: string): void {
            const issued = issuedByCall.get(callId)
            if (!issued) return
            issuedByCall.delete(callId)
            callByIssued.delete(issued)
            if (!closed) deps.send({ jsonrpc: '2.0', method: 'serverRequest/resolved', params: { threadId: deps.threadId(), requestId: issued } })
        },

        close(): void {
            closed = true
            for (const waiter of turnWaiters.splice(0)) clearTimeout(waiter.timer)
        },
    }
}

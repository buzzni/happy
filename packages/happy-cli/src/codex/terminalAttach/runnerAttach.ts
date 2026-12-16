/**
 * Wires a Codex runner to the native-screen attach endpoint (Saycode Desktop specs/terminal-native-agent T10–T12a).
 * Only for a session the Desktop started for `scode` (`HAPPY_TERMINAL_ATTACH=1`).
 *
 * The endpoint opens once the conversation has a thread (the runner opens one before the first message). The runner's own
 * connection feeds it: notifications as they arrive, approval requests kept until the permission handler decides
 * whether a person is asked.
 */
import type { PermissionResponse } from '@/utils/BasePermissionHandler'
import type { PermissionAck } from '@/utils/permissionResolution'
import { startCodexAttachServer, type CodexAttachServer } from './attachServer'
import type { PermissionDecision } from './tuiMediator'

export interface RunnerTerminalAttachInput {
    happyHomeDir: string
    sessionId(): string
    client: {
        readonly threadId: string | null
        readonly terminalAttachSeed: { initializeResult: unknown; threadStartResult: Record<string, unknown> | null }
        forwardForTerminal(method: string, params: unknown): Promise<unknown>
        observeNotifications(listener: (method: string, params: unknown) => void): () => void
        observeServerRequests(listener: (method: string, params: unknown) => void): () => void
    }
    permissions: {
        setTerminalObserver(observer: { raised(callId: string): void; settled(callId: string): void } | null): void
        answerPermission(response: PermissionResponse): PermissionAck
    }
    submitTurn(text: string): Promise<void>
    steer(text: string): Promise<{ ok: true } | { ok: false; error: string }>
    interrupt(): Promise<void>
    /** Whether a person has the native screen open: the session stays remote for it, so the daemon learns it from here. */
    screenAttached(attached: boolean): void
    log(message: string): void
}

const threadIdOf = (params: unknown) => (params && typeof params === 'object' ? (params as { threadId?: unknown }).threadId : undefined)

export function createRunnerTerminalAttach(input: RunnerTerminalAttachInput) {
    let server: CodexAttachServer | null = null
    let starting: Promise<void> | null = null
    const threadsWithTurns = new Set<string>()
    /** Inputs the runner composed for the model, by what the person wrote (the screen shows the latter). Bounded. */
    const personInputs = new Map<string, string>()
    /** Approval requests by call id, until the permission handler settles them or their item or turn ends. */
    const prompts = new Map<string, { method: string; params: unknown }>()

    const offNotifications = input.client.observeNotifications((method, params) => {
        const threadId = threadIdOf(params)
        if (method === 'turn/started' && typeof threadId === 'string') threadsWithTurns.add(threadId)
        // A request the policy decided is never raised or settled here: its record goes with its item, or its turn.
        if (method === 'item/completed') {
            const itemId = (params as { item?: { id?: unknown } } | null)?.item?.id
            if (typeof itemId === 'string') prompts.delete(itemId)
        }
        if (method === 'turn/completed') prompts.clear()
        server?.notify(method, params)
    })
    const offRequests = input.client.observeServerRequests((method, params) => {
        const record = params && typeof params === 'object' ? params as { itemId?: unknown; callId?: unknown } : {}
        const callId = record.itemId ?? record.callId
        if (typeof callId === 'string') prompts.set(callId, { method, params })
    })
    input.permissions.setTerminalObserver({
        raised: (callId) => { const request = prompts.get(callId); if (request) server?.permissionRaised(callId, request) },
        settled: (callId) => { prompts.delete(callId); server?.permissionSettled(callId) },
    })

    return {
        /** Opens the endpoint for this conversation's thread, once. */
        ensureStarted(threadId: string): void {
            if (server || starting) return
            const currentThread = () => input.client.threadId ?? threadId
            starting = startCodexAttachServer({
                happyHomeDir: input.happyHomeDir,
                sessionId: input.sessionId(),
                onScreens: (count) => input.screenAttached(count > 0),
                deps: {
                    threadId: currentThread,
                    initializeResult: () => input.client.terminalAttachSeed.initializeResult,
                    threadStartResult: () => input.client.terminalAttachSeed.threadStartResult,
                    // A thread this process did not start (resumed after a restart) already has its history on disk.
                    hasHistory: () => threadsWithTurns.has(currentThread()) || !input.client.terminalAttachSeed.threadStartResult,
                    forward: (method, params) => input.client.forwardForTerminal(method, params),
                    submitTurn: input.submitTurn,
                    steer: input.steer,
                    interrupt: input.interrupt,
                    displayInput: (text: string) => personInputs.get(text) ?? text,
                    answerPermission: (callId: string, decision: PermissionDecision) => {
                        input.permissions.answerPermission({ id: callId, approved: decision === 'approved' || decision === 'approved_for_session', decision })
                    },
                },
            }).then((started) => { server = started }, (error: unknown) => {
                input.log(`[terminal-attach] endpoint not opened: ${error instanceof Error ? error.message : 'unknown'}`)
            }).finally(() => { starting = null })
        },
        /** A turn's input as sent to Codex, and the person's own words in it. */
        noteTurnInput(composed: string, written: string): void {
            if (composed === written) return
            personInputs.set(composed, written)
            if (personInputs.size > 100) personInputs.delete(personInputs.keys().next().value!)
        },
        async close(): Promise<void> {
            offNotifications()
            offRequests()
            input.permissions.setTerminalObserver(null)
            await starting
            await server?.close()
            server = null
        },
    }
}

/**
 * The endpoint a native Codex screen attaches to (Saycode Desktop specs/terminal-native-agent T10, invariant S3).
 *
 * `codex --remote unix://PATH` speaks WebSocket (`GET /rpc`) over a unix socket and cannot carry a token there, so the
 * guard is the file system: the socket lives in an owner-only directory, reachable by this OS user alone. Each screen
 * that connects gets its own mediator; the runner fans its notifications and prompts out to all of them.
 *
 * `scode` finds the socket through `$HAPPY_HOME_DIR/terminal-attach/<session id>.json`, written once the endpoint
 * listens and removed when it closes.
 */
import { startTerminalAttachEndpoint } from '@/utils/terminalAttachEndpoint'
import { createTuiMediator, type TuiMediatorDeps } from './tuiMediator'

export { terminalAttachDirectory, terminalAttachRecordPath } from '@/utils/terminalAttachEndpoint'

export const TERMINAL_ATTACH_RECORD_VERSION = 1

export type CodexAttachDeps = Omit<TuiMediatorDeps, 'send'>

export async function startCodexAttachServer(input: {
    happyHomeDir: string
    sessionId: string
    deps: CodexAttachDeps
    /** How many screens are attached, each time one comes or goes. */
    onScreens?(count: number): void
}) {
    const mediators = new Set<ReturnType<typeof createTuiMediator>>()
    const endpoint = await startTerminalAttachEndpoint({
        happyHomeDir: input.happyHomeDir, sessionId: input.sessionId, prefix: 'a', path: '/rpc',
        record: { v: TERMINAL_ATTACH_RECORD_VERSION, kind: 'codex', threadId: input.deps.threadId(), pid: process.pid },
        connect(socket) {
            const mediator = createTuiMediator({ ...input.deps, send: (message) => { if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message)) } })
            mediators.add(mediator)
            input.onScreens?.(mediators.size)
            socket.on('message', (data) => mediator.handleClientMessage(data.toString()))
            socket.on('close', () => { mediator.close(); mediators.delete(mediator); input.onScreens?.(mediators.size) })
            socket.on('error', () => socket.close())
        },
    })
    return {
        socketPath: endpoint.socketPath,
        recordPath: endpoint.recordPath,
        screens: () => mediators.size,
        notify: (method: string, params: unknown) => { for (const mediator of mediators) mediator.onRunnerNotification(method, params) },
        permissionRaised: (callId: string, request: { method: string; params: unknown }) => { for (const mediator of mediators) mediator.onPermissionRaised(callId, request) },
        permissionSettled: (callId: string) => { for (const mediator of mediators) mediator.onPermissionSettled(callId) },
        close: async () => {
            for (const mediator of mediators) mediator.close()
            for (const client of endpoint.clients) client.terminate()
            await endpoint.close()
        },
    }
}

export type CodexAttachServer = Awaited<ReturnType<typeof startCodexAttachServer>>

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
import { chmodSync, lstatSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { WebSocketServer, type WebSocket } from 'ws'
import { resolveTerminalAttachSocketPath, writeTerminalAttachRecord } from '@/utils/terminalAttachEndpoint'
import { createTuiMediator, type TuiMediatorDeps } from './tuiMediator'

export { terminalAttachDirectory, terminalAttachRecordPath } from '@/utils/terminalAttachEndpoint'

export const TERMINAL_ATTACH_RECORD_VERSION = 1

export type CodexAttachDeps = Omit<TuiMediatorDeps, 'send'>

export async function startCodexAttachServer(input: { happyHomeDir: string; sessionId: string; deps: CodexAttachDeps }) {
    const socketPath = resolveTerminalAttachSocketPath(input.happyHomeDir, input.sessionId, 'a')
    if (lstatSync(socketPath, { throwIfNoEntry: false })) rmSync(socketPath, { force: true })
    const mediators = new Set<ReturnType<typeof createTuiMediator>>()
    const http = createServer((_request, response) => { response.statusCode = 404; response.end() })
    const sockets = new WebSocketServer({ server: http, path: '/rpc' })
    sockets.on('connection', (socket: WebSocket) => {
        const mediator = createTuiMediator({ ...input.deps, send: (message) => { if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message)) } })
        mediators.add(mediator)
        socket.on('message', (data) => mediator.handleClientMessage(data.toString()))
        socket.on('close', () => { mediator.close(); mediators.delete(mediator) })
        socket.on('error', () => socket.close())
    })
    await new Promise<void>((resolve, reject) => {
        http.once('error', reject)
        http.listen(socketPath, () => { http.off('error', reject); resolve() })
    })
    chmodSync(socketPath, 0o600)
    const recordPath = writeTerminalAttachRecord(input.happyHomeDir, input.sessionId, { v: TERMINAL_ATTACH_RECORD_VERSION, kind: 'codex', socketPath, threadId: input.deps.threadId(), pid: process.pid })
    return {
        socketPath,
        recordPath,
        screens: () => mediators.size,
        notify: (method: string, params: unknown) => { for (const mediator of mediators) mediator.onRunnerNotification(method, params) },
        permissionRaised: (callId: string, request: { method: string; params: unknown }) => { for (const mediator of mediators) mediator.onPermissionRaised(callId, request) },
        permissionSettled: (callId: string) => { for (const mediator of mediators) mediator.onPermissionSettled(callId) },
        close: async () => {
            rmSync(recordPath, { force: true })
            for (const mediator of mediators) mediator.close()
            for (const client of sockets.clients) client.terminate()
            await new Promise<void>((resolve) => sockets.close(() => http.close(() => resolve())))
            rmSync(socketPath, { force: true })
        },
    }
}

export type CodexAttachServer = Awaited<ReturnType<typeof startCodexAttachServer>>

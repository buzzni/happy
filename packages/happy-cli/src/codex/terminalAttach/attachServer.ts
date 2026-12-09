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
import { createHash } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSocketServer, type WebSocket } from 'ws'
import { ensurePrivateDirectory } from '@/daemon/terminalWorker/record'
import { ownerOnlyDirectoryProblem } from '@/daemon/terminalWorker/socketPath'
import { createTuiMediator, type TuiMediatorDeps } from './tuiMediator'

export const TERMINAL_ATTACH_RECORD_VERSION = 1
const SOCKET_PATH_BYTE_BUDGET: Partial<Record<NodeJS.Platform, number>> = { darwin: 103, linux: 107 }

export function terminalAttachDirectory(happyHomeDir: string): string {
    return join(happyHomeDir, 'terminal-attach')
}

export function terminalAttachRecordPath(happyHomeDir: string, sessionId: string): string {
    return join(terminalAttachDirectory(happyHomeDir), `${sessionId}.json`)
}

/** Under the Happy home when it fits `sun_path`, else an owner-only directory under the temp folder. */
function resolveSocketPath(happyHomeDir: string, sessionId: string): string {
    const budget = SOCKET_PATH_BYTE_BUDGET[process.platform] ?? 103
    const name = `a-${createHash('sha256').update(`${happyHomeDir}\0${sessionId}`).digest('hex').slice(0, 16)}.sock`
    const home = join(terminalAttachDirectory(happyHomeDir), name)
    if (Buffer.byteLength(home, 'utf8') <= budget) return home
    const uid = process.getuid?.() ?? 0
    for (const root of [tmpdir(), '/tmp']) {
        const directory = join(root, `happy-${uid}`)
        const path = join(directory, name)
        if (Buffer.byteLength(path, 'utf8') > budget) continue
        try { mkdirSync(directory, { mode: 0o700 }) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
        if (!ownerOnlyDirectoryProblem(directory, uid)) return path
    }
    throw new Error('No owner-only directory fits a terminal attach socket path')
}

export type CodexAttachDeps = Omit<TuiMediatorDeps, 'send'>

export async function startCodexAttachServer(input: { happyHomeDir: string; sessionId: string; deps: CodexAttachDeps }) {
    ensurePrivateDirectory(terminalAttachDirectory(input.happyHomeDir))
    const socketPath = resolveSocketPath(input.happyHomeDir, input.sessionId)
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
    const recordPath = terminalAttachRecordPath(input.happyHomeDir, input.sessionId)
    const temporary = `${recordPath}.${process.pid}.tmp`
    writeFileSync(temporary, JSON.stringify({ v: TERMINAL_ATTACH_RECORD_VERSION, kind: 'codex', socketPath, threadId: input.deps.threadId(), pid: process.pid }), { mode: 0o600 })
    renameSync(temporary, recordPath)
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

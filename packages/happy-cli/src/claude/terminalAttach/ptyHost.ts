/**
 * The terminal a native Claude Code screen runs in, for a session the Desktop started for `scode` (Saycode Desktop
 * specs/terminal-native-agent Phase 3, invariants S2·S3).
 *
 * The runner is spawned by the daemon like any session — same checks, same credentials — but has no terminal of its
 * own. So it runs the native screen in a pseudo-terminal it owns and lends that terminal to `scode` over an owner-only
 * unix socket (WebSocket `/pty`: binary frames are terminal bytes, text frames are JSON control). The screen keeps
 * running when `scode` detaches. While the conversation continues in the app (remote mode) the terminal shows how to
 * come back; two spaces switch back, as in Happy's own terminal.
 */
import { StringDecoder } from 'node:string_decoder'
import type { WebSocket } from 'ws'
import { startTerminalAttachEndpoint, writeTerminalAttachRecord } from '@/utils/terminalAttachEndpoint'

const REPLAY_BYTES = 256 * 1024
const DOUBLE_SPACE_MS = 1_000

/** What the host needs from a pseudo-terminal process (node-pty's `IPty`, narrowed for tests). */
export interface PtyProcess {
    onData(listener: (data: string) => void): { dispose(): void }
    onExit(listener: (event: { exitCode: number; signal?: number }) => void): { dispose(): void }
    write(data: string): void
    resize(cols: number, rows: number): void
    kill(signal?: string): void
}
export type SpawnPty = (command: string, args: string[], options: { cwd: string; env: Record<string, string>; cols: number; rows: number }) => PtyProcess

/** A child as `claudeLocal` handles one: exit and error events, killed by the abort signal. */
export interface PtyChild {
    on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): void
    on(event: 'error', listener: (error: Error) => void): void
}

/**
 * This conversation cannot lend a native screen (a policy keeps it in remote mode). Recorded so `scode` can say why
 * instead of waiting for an endpoint that never opens.
 */
export function recordTerminalAttachRefused(happyHomeDir: string, sessionId: string, reason: 'org-endpoint' | 'agent-plan' | 'remote-only'): string {
    return writeTerminalAttachRecord(happyHomeDir, sessionId, { v: 1, kind: 'refused', reason, pid: process.pid })
}

const SIGNALS: Record<number, NodeJS.Signals> = { 1: 'SIGHUP', 2: 'SIGINT', 9: 'SIGKILL', 15: 'SIGTERM' }
const terminatePty = (child: PtyProcess) => process.platform === 'win32' ? child.kill() : child.kill('SIGTERM')

export async function startClaudePtyHost(input: { happyHomeDir: string; sessionId: string; spawnPty: SpawnPty; remoteNotice: string }) {
    const clients = new Set<WebSocket>()
    let size = { cols: 120, rows: 40 }
    let current: PtyProcess | null = null
    let replay = ''
    /** Said before the next screen starts, and kept for screens that attach later. */
    let pendingNotice = ''
    let mode: 'local' | 'remote' = 'local'
    let lastSpace = 0
    const switchListeners = new Set<() => void>()

    const broadcast = (data: string) => {
        replay = (replay + data).slice(-REPLAY_BYTES)
        for (const client of clients) if (client.readyState === client.OPEN) client.send(Buffer.from(data, 'utf8'))
    }
    const control = (message: object) => { for (const client of clients) if (client.readyState === client.OPEN) client.send(JSON.stringify(message)) }

    function connect(client: WebSocket): void {
        clients.add(client)
        // A character's bytes can arrive in separate frames (one key at a time, a paste, an input method); decoding each
        // frame alone would turn a split Korean character into U+FFFD.
        const keys = new StringDecoder('utf8')
        if (replay) client.send(Buffer.from(replay, 'utf8'))
        client.send(JSON.stringify({ type: 'mode', mode }))
        client.on('message', (data, isBinary) => {
            if (!isBinary) {
                try {
                    const message = JSON.parse(data.toString()) as { type?: unknown; cols?: unknown; rows?: unknown }
                    if (message.type === 'resize' && Number.isInteger(message.cols) && Number.isInteger(message.rows)) {
                        size = { cols: Math.max(20, Math.min(500, message.cols as number)), rows: Math.max(5, Math.min(300, message.rows as number)) }
                        current?.resize(size.cols, size.rows)
                    }
                } catch { /* not control */ }
                return
            }
            const text = keys.write(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer))
            if (!text) return
            if (mode === 'local') { current?.write(text); return }
            // Remote mode: the conversation continues in the app; two spaces bring the native screen back.
            if (text === ' ') {
                const now = Date.now()
                if (now - lastSpace <= DOUBLE_SPACE_MS) { lastSpace = 0; for (const listener of switchListeners) listener() } else lastSpace = now
            }
        })
        client.on('close', () => clients.delete(client))
        client.on('error', () => client.close())
    }
    const endpoint = await startTerminalAttachEndpoint({
        happyHomeDir: input.happyHomeDir, sessionId: input.sessionId, prefix: 'p', path: '/pty', connect,
        record: { v: 1, kind: 'claude-pty', pid: process.pid },
    })

    return {
        socketPath: endpoint.socketPath,
        recordPath: endpoint.recordPath,
        /** Runs the native screen in this terminal; the caller kills it through `abort`. */
        spawn(command: string, args: string[], options: { cwd: string; env: Record<string, string>; abort: AbortSignal }): PtyChild {
            mode = 'local'
            control({ type: 'mode', mode })
            replay = pendingNotice
            pendingNotice = ''
            const exitListeners: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = []
            const errorListeners: Array<(error: Error) => void> = []
            let child: PtyProcess
            try {
                child = input.spawnPty(command, args, { cwd: options.cwd, env: options.env, ...size })
            } catch (error) {
                queueMicrotask(() => { for (const listener of errorListeners) listener(error as Error); for (const listener of exitListeners) listener(1, null) })
                return { on: (event: string, listener: any) => { (event === 'exit' ? exitListeners : errorListeners).push(listener) } } as PtyChild
            }
            current = child
            const data = child.onData(broadcast)
            const onAbort = () => terminatePty(child)
            options.abort.addEventListener('abort', onAbort, { once: true })
            child.onExit(({ exitCode, signal }) => {
                data.dispose()
                options.abort.removeEventListener('abort', onAbort)
                if (current === child) current = null
                const name = signal ? SIGNALS[signal] ?? null : null
                for (const listener of exitListeners) listener(name ? null : exitCode, name)
            })
            // Aborted before the screen started (crossSpawn's `signal` does the same): end it once the caller listens.
            if (options.abort.aborted) queueMicrotask(onAbort)
            return { on: (event: string, listener: any) => { (event === 'exit' ? exitListeners : errorListeners).push(listener) } } as PtyChild
        },
        /** The conversation continues in the app: say so, and how to come back. */
        showRemote(): void {
            mode = 'remote'
            control({ type: 'mode', mode })
            broadcast(`\x1b[2J\x1b[H${input.remoteNotice}`)
        },
        /** One line about why the screen is about to restart (an account change, R16), shown above the next screen. */
        notice(text: string): void {
            const line = `\r\n${text}\r\n`
            pendingNotice += line
            for (const client of clients) if (client.readyState === client.OPEN) client.send(Buffer.from(line, 'utf8'))
        },
        /** One line on the screen running now (what an account switch is doing); the next screen starts without it. */
        say(text: string): void {
            broadcast(`\r\n${text}\r\n`)
        },
        onSwitchToLocal(listener: () => void): () => void {
            switchListeners.add(listener)
            return () => { switchListeners.delete(listener) }
        },
        screens: () => clients.size,
        close: async (): Promise<void> => {
            if (current) terminatePty(current)
            control({ type: 'closed' })
            for (const client of clients) client.close()
            await endpoint.close()
        },
    }
}

export type ClaudePtyHost = Awaited<ReturnType<typeof startClaudePtyHost>>

/** Why a conversation must stay in remote mode instead of lending a native screen, or null when it can lend one. */
export function terminalAttachRefusalFor(input: { orgEndpoint: boolean; agentPlan: boolean; remoteOnly: boolean }): 'org-endpoint' | 'agent-plan' | 'remote-only' | null {
    if (input.orgEndpoint) return 'org-endpoint'
    if (input.agentPlan) return 'agent-plan'
    return input.remoteOnly ? 'remote-only' : null
}

/** node-pty, loaded only by a runner that lends a terminal (it is a native module). */
export async function nodePtySpawner(): Promise<SpawnPty> {
    const pty = await import('node-pty')
    return (command, args, options) => pty.spawn(command, args, { name: 'xterm-256color', cwd: options.cwd, env: { ...options.env, TERM: 'xterm-256color' }, cols: options.cols, rows: options.rows })
}

/** Shown in the lent terminal while the conversation continues in the app (both languages: the runner has no locale of its own). */
export const CLAUDE_TERMINAL_REMOTE_NOTICE = [
    'Saycode 앱에서 대화를 이어가고 있어요.',
    '스페이스를 두 번 누르면 Claude Code 화면으로 돌아와요.',
    '',
    'The conversation continues in the Saycode app.',
    'Press space twice to return to the Claude Code screen.',
    '',
].join('\r\n')

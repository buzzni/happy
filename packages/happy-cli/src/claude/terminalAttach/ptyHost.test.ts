import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import WebSocket from 'ws'
import { decodeTerminalAttachRecord, readTerminalAttachTransport, terminalAttachRecordPath } from '@/utils/terminalAttachEndpoint'
import { nodePtySpawner, recordTerminalAttachRefused, startClaudePtyHost, type PtyProcess, type SpawnPty } from './ptyHost'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

it.skipIf(process.platform !== 'win32')('relays Korean input and output through a real Windows ConPTY', async () => {
    const home = mkdtempSync(join(tmpdir(), '한글 작업 & 자료-'))
    roots.push(home)
    const host = await startClaudePtyHost({ happyHomeDir: home, sessionId: 'win-pty', spawnPty: await nodePtySpawner(), remoteNotice: '앱에서 이어가기' })
    const record = decodeTerminalAttachRecord(readFileSync(host.recordPath, 'utf8'), 'win-pty')
    const transport = record && readTerminalAttachTransport(record, '/pty')
    let socket: WebSocket | undefined
    try {
        if (!transport || !('token' in transport)) throw new Error('Missing Windows PTY transport')
        socket = new WebSocket(transport.url, { headers: { Authorization: `Bearer ${transport.token}` } })
        const connected = socket
        let output = ''
        connected.on('message', (data, binary) => { if (binary) output += data.toString() })
        await new Promise<void>((resolve, reject) => { connected.once('open', resolve); connected.once('error', reject) })
        const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
        host.spawn(process.execPath, ['-e', 'console.log("경로=" + process.cwd()); process.stdin.setEncoding("utf8"); process.stdin.once("data", text => { console.log("입력=" + text.trim()); process.exitCode = 0; process.stdin.pause(); });'],
            { cwd: home, env, abort: new AbortController().signal })
        await vi.waitFor(() => expect(output).toContain('경로='), { timeout: 5_000 })
        expect(output).toContain('한글 작업 & 자료')
        connected.send(Buffer.from('검증 입력\r'))
        await vi.waitFor(() => expect(output).toContain('입력=검증 입력'), { timeout: 5_000 })
    } finally {
        socket?.terminate()
        await host.close()
    }
}, 18_000)

function fakePty() {
    const writes: string[] = []
    const resizes: Array<[number, number]> = []
    let dataListener: (data: string) => void = () => {}
    let exitListener: (event: { exitCode: number; signal?: number }) => void = () => {}
    const pty: PtyProcess = {
        onData: (listener) => { dataListener = listener; return { dispose() {} } },
        onExit: (listener) => { exitListener = listener; return { dispose() {} } },
        write: (data) => { writes.push(data) },
        resize: (cols, rows) => { resizes.push([cols, rows]) },
        kill: vi.fn((signal?: string) => { exitListener({ exitCode: 0, signal: signal === 'SIGTERM' ? 15 : undefined }) }),
    }
    return { pty, writes, resizes, emit: (data: string) => dataListener(data), exit: (code: number) => exitListener({ exitCode: code }) }
}

async function host(spawnPty: SpawnPty) {
    const home = mkdtempSync(join('/tmp', 'ph-'))
    roots.push(home)
    const started = await startClaudePtyHost({ happyHomeDir: home, sessionId: 'cm-1', spawnPty, remoteNotice: 'Saycode 앱에서 이어가는 중 — 스페이스 두 번' })
    return { home, host: started }
}

/** Connects the way scode does: WebSocket `/pty` over the unix socket. */
function screen(socketPath: string) {
    const socket = new WebSocket('ws+unix://' + socketPath + ':/pty')
    const output: string[] = []
    const controls: any[] = []
    socket.on('message', (data, isBinary) => { if (isBinary) output.push(data.toString()); else controls.push(JSON.parse(data.toString())) })
    const opened = new Promise<void>((resolve, reject) => { socket.once('open', () => resolve()); socket.once('error', reject) })
    return { socket, output, controls, opened }
}

describe.skipIf(process.platform === 'win32')('claude pty host (specs/terminal-native-agent Phase 3)', () => {
    it('lendsTheNativeScreenToScodeAndKeepsItWhenScodeDetaches', async () => {
        const fake = fakePty()
        const { home, host: h } = await host(() => fake.pty)
        expect(JSON.parse(readFileSync(terminalAttachRecordPath(home, 'cm-1'), 'utf8'))).toEqual({ v: 1, kind: 'claude-pty', socketPath: h.socketPath, pid: process.pid })
        expect(statSync(terminalAttachRecordPath(home, 'cm-1')).mode & 0o777).toBe(0o600)
        const abort = new AbortController()
        h.spawn('node', ['claude'], { cwd: '/x', env: {}, abort: abort.signal })
        fake.emit('Claude Code 화면')
        const first = screen(h.socketPath)
        await first.opened
        await vi.waitFor(() => expect(first.output.join('')).toContain('Claude Code 화면'))
        first.socket.send(JSON.stringify({ type: 'resize', cols: 150, rows: 50 }))
        first.socket.send(Buffer.from('안녕\r'))
        await vi.waitFor(() => expect(fake.writes).toEqual(['안녕\r']))
        expect(fake.resizes).toEqual([[150, 50]])
        first.socket.close()
        // Detached: the screen keeps running, and a later attach sees what it drew.
        fake.emit(' 이어서')
        const second = screen(h.socketPath)
        await second.opened
        await vi.waitFor(() => expect(second.output.join('')).toContain('Claude Code 화면 이어서'))
        second.socket.close()
        await h.close()
        expect(existsSync(terminalAttachRecordPath(home, 'cm-1'))).toBe(false)
    })

    it('keepsAKoreanCharacterWholeWhenItsBytesArriveInSeparateFrames', async () => {
        const fake = fakePty()
        const { host: h } = await host(() => fake.pty)
        h.spawn('node', ['claude'], { cwd: '/x', env: {}, abort: new AbortController().signal })
        const client = screen(h.socketPath)
        await client.opened
        const bytes = Buffer.from('한글', 'utf8')
        for (const byte of bytes) client.socket.send(Buffer.from([byte]))
        await vi.waitFor(() => expect(fake.writes.join('')).toBe('한글'))
        client.socket.close()
        await h.close()
    })

    it('endsTheNativeScreenWithSigtermWhenTheRunnerAborts', async () => {
        const fake = fakePty()
        const { host: h } = await host(() => fake.pty)
        const abort = new AbortController()
        const child = h.spawn('node', ['claude'], { cwd: '/x', env: {}, abort: abort.signal })
        const exited = new Promise<[number | null, string | null]>((resolve) => child.on('exit', (code, signal) => resolve([code, signal])))
        abort.abort()
        expect(await exited).toEqual([null, 'SIGTERM'])
        await h.close()
    })

    it('endsAScreenStartedAfterTheRunnerAlreadyAborted', async () => {
        const fake = fakePty()
        const { host: h } = await host(() => fake.pty)
        const abort = new AbortController()
        abort.abort()
        const child = h.spawn('node', ['claude'], { cwd: '/x', env: {}, abort: abort.signal })
        const exited = new Promise<[number | null, string | null]>((resolve) => child.on('exit', (code, signal) => resolve([code, signal])))
        expect(await exited).toEqual([null, 'SIGTERM'])
        expect(fake.pty.kill).toHaveBeenCalledWith('SIGTERM')
        await h.close()
    })

    it('saysHowToComeBackWhileTheAppHasTheConversationAndSwitchesOnTwoSpaces', async () => {
        const fake = fakePty()
        const { host: h } = await host(() => fake.pty)
        const switched = vi.fn()
        h.onSwitchToLocal(switched)
        h.showRemote()
        const client = screen(h.socketPath)
        await client.opened
        await vi.waitFor(() => expect(client.output.join('')).toContain('스페이스 두 번'))
        expect(client.controls).toContainEqual({ type: 'mode', mode: 'remote' })
        client.socket.send(Buffer.from(' '))
        client.socket.send(Buffer.from(' '))
        await vi.waitFor(() => expect(switched).toHaveBeenCalledTimes(1))
        // Typing in remote mode never reaches a screen that is not running.
        expect(fake.writes).toEqual([])
        client.socket.close()
        await h.close()
    })

    it('saysWhyTheScreenReopensAboveTheReopenedScreen', async () => {
        const first = fakePty()
        const second = fakePty()
        const spawned = [first.pty, second.pty]
        const { host: h } = await host(() => spawned.shift()!)
        const abort = new AbortController()
        h.spawn('node', ['claude'], { cwd: '/x', env: {}, abort: abort.signal })
        first.emit('예전 화면')
        const client = screen(h.socketPath)
        await client.opened
        h.notice('[Saycode] 다른 조직 계정으로 다시 열었어요')
        abort.abort()
        h.spawn('node', ['claude', '--resume', 'cm-1'], { cwd: '/x', env: {}, abort: new AbortController().signal })
        second.emit('새 화면')
        await vi.waitFor(() => expect(client.output.join('')).toContain('[Saycode] 다른 조직 계정으로 다시 열었어요\r\n새 화면'))
        // A screen attaching later sees it too, but not what the old screen drew.
        const later = screen(h.socketPath)
        await later.opened
        await vi.waitFor(() => expect(later.output.join('')).toContain('[Saycode] 다른 조직 계정으로 다시 열었어요\r\n새 화면'))
        expect(later.output.join('')).not.toContain('예전 화면')
        client.socket.close()
        later.socket.close()
        await h.close()
    })

    it('saysALineOnTheRunningScreenWithoutKeepingItForTheNextOne', async () => {
        const first = fakePty()
        const second = fakePty()
        const spawned = [first.pty, second.pty]
        const { host: h } = await host(() => spawned.shift()!)
        const abort = new AbortController()
        h.spawn('node', ['claude'], { cwd: '/x', env: {}, abort: abort.signal })
        const client = screen(h.socketPath)
        await client.opened
        h.say('[Saycode] 바꾸는 중이에요')
        await vi.waitFor(() => expect(client.output.join('')).toContain('\r\n[Saycode] 바꾸는 중이에요\r\n'))
        abort.abort()
        h.spawn('node', ['claude'], { cwd: '/x', env: {}, abort: new AbortController().signal })
        second.emit('새 화면')
        const later = screen(h.socketPath)
        await later.opened
        await vi.waitFor(() => expect(later.output.join('')).toContain('새 화면'))
        expect(later.output.join('')).not.toContain('바꾸는 중')
        client.socket.close()
        later.socket.close()
        await h.close()
    })

    it('recordsWhyAConversationCannotLendANativeScreen', () => {
        const home = mkdtempSync(join('/tmp', 'ph-'))
        roots.push(home)
        recordTerminalAttachRefused(home, 'cm-2', 'agent-plan')
        expect(JSON.parse(readFileSync(terminalAttachRecordPath(home, 'cm-2'), 'utf8'))).toEqual({ v: 1, kind: 'refused', reason: 'agent-plan', pid: process.pid })
    })
})

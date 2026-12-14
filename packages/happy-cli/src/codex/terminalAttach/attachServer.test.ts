import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import WebSocket from 'ws'
import { decodeTerminalAttachRecord, readTerminalAttachTransport } from '@/utils/terminalAttachEndpoint'
import { startCodexAttachServer, terminalAttachRecordPath, type CodexAttachDeps } from './attachServer'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

it.skipIf(process.platform !== 'win32')('authenticates Codex screens from a protected record in a Korean Windows path', async () => {
    const home = mkdtempSync(join(tmpdir(), '터미널 검수 & 공백-'))
    roots.push(home)
    const server = await startCodexAttachServer({ happyHomeDir: home, sessionId: 'session-win', deps: deps() })
    try {
        const raw = readFileSync(server.recordPath, 'utf8')
        expect(raw).not.toMatch(/127\.0\.0\.1|thread-1|token/)
        expect(decodeTerminalAttachRecord(raw, 'other-session')).toBeNull()
        const record = decodeTerminalAttachRecord(raw, 'session-win')
        const transport = record && readTerminalAttachTransport(record)
        if (!transport || !('token' in transport)) throw new Error('Missing Windows WebSocket transport')
        const rejected = new WebSocket(transport.url)
        await expect(new Promise((resolve, reject) => {
            rejected.once('open', resolve)
            rejected.once('error', reject)
        })).rejects.toThrow('401')
        expect(server.screens()).toBe(0)
        const socket = new WebSocket(transport.url, { headers: { Authorization: `Bearer ${transport.token}` } })
        const reply = new Promise((resolve, reject) => {
            socket.once('error', reject)
            socket.once('open', () => socket.send(JSON.stringify({ id: 1, method: 'initialize', params: {} })))
            socket.once('message', data => resolve(JSON.parse(data.toString())))
        })
        await expect(reply).resolves.toMatchObject({ id: 1, result: { userAgent: 'codex/0.172.0' } })
    } finally {
        await server.close()
    }
}, 15_000)

function deps(): CodexAttachDeps {
    return {
        threadId: () => 'thread-1',
        initializeResult: () => ({ userAgent: 'codex/0.172.0' }),
        threadStartResult: () => null,
        hasHistory: () => true,
        forward: vi.fn(async () => ({})),
        submitTurn: vi.fn(async () => {}),
        steer: vi.fn(async () => ({ ok: true as const })),
        interrupt: vi.fn(async () => {}),
        answerPermission: vi.fn(),
    }
}

/** Connects the way `codex --remote unix://PATH` does: WebSocket `GET /rpc` over the unix socket. */
function screen(socketPath: string): Promise<{ socket: WebSocket; next(): Promise<any> }> {
    const socket = new WebSocket('ws+unix://' + socketPath + ':/rpc', { headers: { 'x-codex-app-server-compression': 'zstd-stream-v1' } })
    const queue: any[] = []
    const waiters: Array<(message: any) => void> = []
    socket.on('message', (data) => { const message = JSON.parse(data.toString()); const waiter = waiters.shift(); if (waiter) waiter(message); else queue.push(message) })
    return new Promise((resolve, reject) => {
        socket.once('open', () => resolve({ socket, next: () => queue.length ? Promise.resolve(queue.shift()) : new Promise((r) => waiters.push(r)) }))
        socket.once('error', reject)
    })
}

describe.skipIf(process.platform === 'win32')('codex attach server (specs/terminal-native-agent T10)', () => {
    it('listensInAnOwnerOnlyPlaceAndRecordsWhereScodeFindsIt', async () => {
        const home = mkdtempSync(join('/tmp', 'ta-'))
        roots.push(home)
        const server = await startCodexAttachServer({ happyHomeDir: home, sessionId: 'session-1', deps: deps() })
        const recordPath = terminalAttachRecordPath(home, 'session-1')
        expect(JSON.parse(readFileSync(recordPath, 'utf8'))).toEqual({ v: 1, kind: 'codex', socketPath: server.socketPath, threadId: 'thread-1', pid: process.pid })
        expect(statSync(recordPath).mode & 0o777).toBe(0o600)
        expect(statSync(join(home, 'terminal-attach')).mode & 0o777).toBe(0o700)
        await server.close()
        expect(existsSync(recordPath)).toBe(false)
        expect(existsSync(server.socketPath)).toBe(false)
    })

    it('servesEachScreenItsOwnMediatorAndFansRunnerNotificationsOutToAll', async () => {
        const home = mkdtempSync(join('/tmp', 'ta-'))
        roots.push(home)
        const server = await startCodexAttachServer({ happyHomeDir: home, sessionId: 'session-2', deps: deps() })
        const one = await screen(server.socketPath)
        const two = await screen(server.socketPath)
        one.socket.send(JSON.stringify({ id: 1, method: 'initialize', params: {} }))
        expect(await one.next()).toEqual({ jsonrpc: '2.0', id: 1, result: { userAgent: 'codex/0.172.0' } })
        await vi.waitFor(() => expect(server.screens()).toBe(2))
        server.notify('item/started', { threadId: 'thread-1', item: {} })
        expect((await one.next()).method).toBe('item/started')
        expect((await two.next()).method).toBe('item/started')
        one.socket.close(); two.socket.close()
        await server.close()
    })

    it('reportsWhetherAScreenIsAttachedAsScreensComeAndGo', async () => {
        const home = mkdtempSync(join('/tmp', 'ta-'))
        roots.push(home)
        const onScreens = vi.fn()
        const server = await startCodexAttachServer({ happyHomeDir: home, sessionId: 'session-4', deps: deps(), onScreens })
        const one = await screen(server.socketPath)
        const two = await screen(server.socketPath)
        await vi.waitFor(() => expect(onScreens.mock.calls).toEqual([[1], [2]]))
        one.socket.close()
        two.socket.close()
        await vi.waitFor(() => expect(onScreens.mock.calls).toEqual([[1], [2], [1], [0]]))
        await server.close()
    })

    it('usesAShortOwnerOnlyFolderWhenTheHappyHomeIsTooLongForASocket', async () => {
        const home = join(mkdtempSync(join('/tmp', 'ta-')), '아주긴홈'.repeat(10))
        roots.push(home)
        const server = await startCodexAttachServer({ happyHomeDir: home, sessionId: 'session-3', deps: deps() })
        expect(server.socketPath.startsWith(join(home, 'terminal-attach'))).toBe(false)
        expect(Buffer.byteLength(server.socketPath)).toBeLessThanOrEqual(103)
        const one = await screen(server.socketPath)
        one.socket.close()
        await server.close()
    })
})

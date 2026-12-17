import { describe, expect, it, vi } from 'vitest'
import { attachClaude, type AttachClaudeDeps, type ScreenConnection } from './attachClaude'

const SESSION = { sessionId: 'cm-7', happyHomeDir: '/Users/홍길동/.happy' }
const PTY = JSON.stringify({ v: 1, kind: 'claude-pty', socketPath: '/Users/홍길동/.happy/terminal-attach/p-1.sock', pid: 1 })

function fakeConnection() {
    const sent: Array<string | Buffer> = []
    const handlers: { open?: () => void; message?: (data: Buffer, binary: boolean) => void; close?: () => void; error?: () => void } = {}
    const connection: ScreenConnection = {
        send: (data) => { sent.push(data) },
        on: ((event: string, listener: any) => { (handlers as any)[event] = listener }) as ScreenConnection['on'],
        close: vi.fn(() => handlers.close?.()),
    }
    return { connection, sent, handlers }
}

function deps(record: string | null, overrides: Partial<AttachClaudeDeps> = {}) {
    const fake = fakeConnection()
    const out: string[] = []
    const screen: Array<string> = []
    let input: (data: Buffer) => void = () => {}
    let resize: () => void = () => {}
    const d: AttachClaudeDeps = {
        readFile: vi.fn(async () => { if (record === null) throw Object.assign(new Error('missing'), { code: 'ENOENT' }); return record }),
        connect: vi.fn(() => fake.connection),
        terminal: {
            size: () => ({ cols: 132, rows: 43 }),
            onResize: (listener) => { resize = listener; return () => {} },
            setRaw: vi.fn(),
            onInput: (listener) => { input = listener; return () => {} },
            write: (data) => { screen.push(data.toString()) },
        },
        write: (text) => { out.push(text) },
        korean: true,
        recordWaitMs: 100,
        pollMs: 10,
        ...overrides,
    }
    return { d, fake, out, screen, type: (data: string) => input(Buffer.from(data)), resize: () => resize() }
}

describe('attachClaude (specs/terminal-native-agent Phase 3)', () => {
    it('relaysTheLentTerminalInRawModeAndReturnsWhenTheRunnerClosesIt', async () => {
        const t = deps(PTY)
        const done = attachClaude(SESSION, t.d)
        await vi.waitFor(() => expect(t.d.connect).toHaveBeenCalledWith('/Users/홍길동/.happy/terminal-attach/p-1.sock'))
        t.fake.handlers.open!()
        expect(t.d.terminal.setRaw).toHaveBeenCalledWith(true)
        expect(t.fake.sent[0]).toBe(JSON.stringify({ type: 'resize', cols: 132, rows: 43 }))
        t.fake.handlers.message!(Buffer.from('Claude Code ✻'), true)
        expect(t.screen).toEqual(['Claude Code ✻'])
        t.type('안녕')
        expect(t.fake.sent.at(-1)).toEqual(Buffer.from('안녕'))
        t.resize()
        expect(t.fake.sent.at(-1)).toBe(JSON.stringify({ type: 'resize', cols: 132, rows: 43 }))
        t.fake.handlers.close!()
        expect(await done).toBe(0)
        expect(t.d.terminal.setRaw).toHaveBeenLastCalledWith(false)
        expect(t.out.join('')).toContain('scode resume cm-7')
    })

    it('detachesOnCtrlBracketWithoutEndingTheConversation', async () => {
        const t = deps(PTY)
        const done = attachClaude(SESSION, t.d)
        await vi.waitFor(() => expect(t.d.connect).toHaveBeenCalled())
        t.fake.handlers.open!()
        t.type('\u001d')
        expect(await done).toBe(0)
        expect(t.fake.connection.close).toHaveBeenCalled()
        // The detach key itself is not typed into Claude.
        expect(t.fake.sent.filter((data) => Buffer.isBuffer(data))).toEqual([])
    })

    it.each([
        ['org-endpoint', '사내 LLM 엔드포인트'],
        ['agent-plan', 'say플랜'],
        ['remote-only', '원격'],
    ])('explainsWhyAConversationCannotLendANativeScreen (%s)', async (reason, words) => {
        const t = deps(JSON.stringify({ v: 1, kind: 'refused', reason, pid: 1 }))
        expect(await attachClaude(SESSION, t.d)).toBe(1)
        expect(t.d.connect).not.toHaveBeenCalled()
        expect(t.out.join('')).toContain(words)
    })

    it('saysTheConversationStaysInSaycodeWhenNoTerminalIsLent', async () => {
        const t = deps(null)
        expect(await attachClaude(SESSION, t.d)).toBe(1)
        expect(t.out.join('')).toContain('Saycode')
    })

    it('neverConnectsToARecordItCannotTrust', async () => {
        const t = deps(JSON.stringify({ v: 1, kind: 'claude-pty', socketPath: 'relative.sock' }))
        expect(await attachClaude(SESSION, t.d)).toBe(1)
        expect(t.d.connect).not.toHaveBeenCalled()
    })
})

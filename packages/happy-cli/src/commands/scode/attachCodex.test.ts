import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { attachCodex, codexSupportsRemote, type AttachCodexDeps } from './attachCodex'

const HOME = '/Users/홍길동/.happy'
const SESSION = { sessionId: 'cm-1', agent: 'codex' as const, happyHomeDir: HOME }
const RECORD = JSON.stringify({ v: 1, kind: 'codex', socketPath: '/Users/홍길동/.happy/terminal-attach/a-1.sock', threadId: 'thread-9', pid: 1 })

function deps(overrides: Partial<AttachCodexDeps> = {}) {
    const out: string[] = []
    const d: AttachCodexDeps = {
        readFile: vi.fn(async () => RECORD),
        runCodex: vi.fn(async () => 0),
        write: (text) => { out.push(text) },
        korean: true,
        recordWaitMs: 200,
        pollMs: 10,
        ...overrides,
    }
    return { d, out }
}

describe('codexSupportsRemote (specs/terminal-native-agent T13)', () => {
    it.each([
        ['codex-cli 0.172.0', true],
        ['codex-cli 0.180.1', true],
        ['codex-cli 1.0.0', true],
        ['codex-cli 0.171.9', false],
        ['something else', false],
    ])('reads %s', (version, expected) => {
        expect(codexSupportsRemote(version)).toBe(expected)
    })
})

describe('attachCodex (specs/terminal-native-agent T13)', () => {
    it('opensTheNativeScreenOnTheThreadTheRunnerPublishedOverItsUnixSocket', async () => {
        const { d, out } = deps()
        expect(await attachCodex(SESSION, d)).toBe(0)
        expect(d.readFile).toHaveBeenCalledWith(join(HOME, 'terminal-attach', 'cm-1.json'))
        expect(d.runCodex).toHaveBeenCalledWith(['resume', 'thread-9', '--remote', 'unix:///Users/홍길동/.happy/terminal-attach/a-1.sock'])
        expect(out.join('')).toContain('scode resume cm-1')
    })

    it('waitsForTheRunnerToPublishTheEndpoint', async () => {
        let reads = 0
        const { d } = deps({ readFile: vi.fn(async () => { reads++; if (reads < 3) throw Object.assign(new Error('missing'), { code: 'ENOENT' }); return RECORD }) })
        expect(await attachCodex(SESSION, d)).toBe(0)
        expect(reads).toBe(3)
    })

    it('saysTheConversationStaysInSaycodeWhenTheEndpointNeverAppears', async () => {
        const { d, out } = deps({ readFile: vi.fn(async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }) }) })
        expect(await attachCodex(SESSION, d)).toBe(1)
        expect(d.runCodex).not.toHaveBeenCalled()
        expect(out.join('')).toContain('Saycode')
    })

    it.each([
        JSON.stringify({ v: 2, kind: 'codex', socketPath: '/x.sock', threadId: 't' }),
        JSON.stringify({ v: 1, kind: 'claude', socketPath: '/x.sock', threadId: 't' }),
        JSON.stringify({ v: 1, kind: 'codex', socketPath: 'relative.sock', threadId: 't' }),
        JSON.stringify({ v: 1, kind: 'codex', socketPath: '/x.sock', threadId: '--danger' }),
        'not json',
    ])('neverRunsCodexWithAnEndpointRecordItCannotTrust %#', async (record) => {
        const { d } = deps({ readFile: vi.fn(async () => record) })
        expect(await attachCodex(SESSION, d)).toBe(1)
        expect(d.runCodex).not.toHaveBeenCalled()
    })
})

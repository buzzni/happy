import { describe, expect, it, vi } from 'vitest'
import { parseScodeArgs, runScodeCommand, type ScodeCommandDeps } from './scodeCommand'
import type { ScodeOutcome } from './brokerClient'

function deps(outcome: ScodeOutcome, overrides: Partial<ScodeCommandDeps> = {}) {
    const out: string[] = []
    const d: ScodeCommandDeps = {
        cwd: '/Users/홍길동/작업/앱',
        env: { LANG: 'ko_KR.UTF-8', TERM_PROGRAM: 'iTerm.app' },
        request: vi.fn(async () => outcome),
        attach: vi.fn(async () => 0),
        write: (text) => { out.push(text) },
        version: '1.1.10-aplus.459',
        signal: new AbortController().signal,
        ...overrides,
    }
    return { d, out }
}

describe('parseScodeArgs (specs/terminal-native-agent T8)', () => {
    it.each([
        [[], { kind: 'target', target: { kind: 'open', agent: 'claude' } }],
        [['claude'], { kind: 'target', target: { kind: 'open', agent: 'claude' } }],
        [['codex'], { kind: 'target', target: { kind: 'open', agent: 'codex' } }],
        [['resume', 'cmabc_1-x'], { kind: 'target', target: { kind: 'resume', sessionId: 'cmabc_1-x' } }],
        [['--help'], { kind: 'help' }],
        [['-h'], { kind: 'help' }],
        [['--version'], { kind: 'version' }],
        [['resume'], { kind: 'usage' }],
        [['resume', '../x'], { kind: 'usage' }],
        [['gemini'], { kind: 'usage' }],
        [['codex', 'extra'], { kind: 'usage' }],
    ] as const)('reads %j', (args, expected) => {
        expect(parseScodeArgs([...args])).toEqual(expected)
    })
})

describe('runScodeCommand (specs/terminal-native-agent T8)', () => {
    it('asksTheDesktopForTheTerminalsFolderAndAttachesToTheSessionItStarted', async () => {
        const { d } = deps({ kind: 'ready', sessionId: 's1', agent: 'codex', happyHomeDir: '/Users/홍길동/.happy' })
        expect(await runScodeCommand(['codex'], d)).toBe(0)
        expect(d.request).toHaveBeenCalledWith(
            { v: 1, type: 'open', agent: 'codex', cwd: '/Users/홍길동/작업/앱', terminal: { program: 'iTerm.app' } },
            expect.any(Function),
        )
        expect(d.attach).toHaveBeenCalledWith({ sessionId: 's1', agent: 'codex', happyHomeDir: '/Users/홍길동/.happy' })
    })

    it('printsWhatToDoForARefusalAndExitsWithFailure', async () => {
        const { d, out } = deps({ kind: 'refused', reason: 'no-work-pc' })
        expect(await runScodeCommand([], d)).toBe(1)
        expect(out.join('')).toContain('작업PC로 등록')
        expect(d.attach).not.toHaveBeenCalled()
    })

    it('speaksEnglishOutsideAKoreanLocale', async () => {
        const { d, out } = deps({ kind: 'refused', reason: 'denied' }, { env: { LANG: 'en_US.UTF-8' } })
        expect(await runScodeCommand([], d)).toBe(1)
        expect(out.join('')).toContain('denied in Saycode')
    })

    it('showsEachProgressStepOnOneLine', async () => {
        const { d, out } = deps({ kind: 'cancelled' }, {
            request: vi.fn(async (_request, onProgress) => { onProgress('launching'); onProgress('waiting-approval'); return { kind: 'cancelled' } as const }),
        })
        expect(await runScodeCommand([], d)).toBe(130)
        expect(out.join('')).toContain('Saycode 데스크톱을 여는 중')
        expect(out.join('')).toContain('허용을 기다리는 중')
    })

    it('tellsHowToInstallWhenRunOutsideTheDesktopCommand', async () => {
        const { d, out } = deps({ kind: 'not-installed' })
        expect(await runScodeCommand([], d)).toBe(1)
        expect(out.join('')).toContain('내 설정 › AI 도구')
    })

    it('printsUsageForUnknownArgumentsWithoutAskingTheDesktop', async () => {
        const { d, out } = deps({ kind: 'cancelled' })
        expect(await runScodeCommand(['gemini'], d)).toBe(2)
        expect(out.join('')).toContain('scode codex')
        expect(d.request).not.toHaveBeenCalled()
    })

    it('printsTheVersion', async () => {
        const { d, out } = deps({ kind: 'cancelled' })
        expect(await runScodeCommand(['--version'], d)).toBe(0)
        expect(out.join('')).toContain('1.1.10-aplus.459')
    })
})

import { describe, expect, it, vi } from 'vitest'
import { parseScodeArgs, runScodeCommand, type ScodeCommandDeps } from './scodeCommand'
import type { ScodeOutcome } from './brokerClient'

function deps(outcome: ScodeOutcome, overrides: Partial<ScodeCommandDeps> = {}) {
    const out: string[] = []
    const d: ScodeCommandDeps = {
        cwd: '/Users/홍길동/작업/앱',
        env: { LANG: 'ko_KR.UTF-8', TERM_PROGRAM: 'iTerm.app' },
        platform: 'darwin',
        request: vi.fn(async () => outcome),
        attach: vi.fn(async () => 0),
        codexVersion: vi.fn(async () => 'codex-cli 0.172.0'),
        write: (text) => { out.push(text) },
        version: '1.1.10-aplus.459',
        daemonStartCommand: 'happy daemon start',
        signal: new AbortController().signal,
        ...overrides,
    }
    return { d, out }
}

describe('parseScodeArgs (specs/terminal-native-agent T8·T13)', () => {
    it.each([
        [[], { kind: 'target', target: { kind: 'open', agent: 'claude' } }],
        [['claude'], { kind: 'target', target: { kind: 'open', agent: 'claude' } }],
        [['codex'], { kind: 'target', target: { kind: 'open', agent: 'codex' } }],
        [['codex', '테스트를', '고쳐', '줘'], { kind: 'target', target: { kind: 'open', agent: 'codex', prompt: '테스트를 고쳐 줘' } }],
        [['claude', 'fix it'], { kind: 'target', target: { kind: 'open', agent: 'claude', prompt: 'fix it' } }],
        [['README 를 정리해 줘'], { kind: 'target', target: { kind: 'open', agent: 'claude', prompt: 'README 를 정리해 줘' } }],
        [['resume', 'cmabc_1-x'], { kind: 'target', target: { kind: 'resume', sessionId: 'cmabc_1-x' } }],
        [['--help'], { kind: 'help' }],
        [['-h'], { kind: 'help' }],
        [['--version'], { kind: 'version' }],
        [['resume'], { kind: 'usage' }],
        [['resume', '../x'], { kind: 'usage' }],
        [['resume', 'a', 'b'], { kind: 'usage' }],
        [['--model', 'o3'], { kind: 'usage' }],
    ] as const)('reads %j', (args, expected) => {
        expect(parseScodeArgs([...args])).toEqual(expected)
    })
})

describe('runScodeCommand (specs/terminal-native-agent T8·T13)', () => {
    it('lets Windows Desktop prepare Codex and uses the CLI it verified from a Korean path', async () => {
        const cwd = 'C:\\Users\\김검증\\한글 프로젝트 & 자료'
        const cliPath = cwd + '\\codex.mjs'
        const { d } = deps({ kind: 'ready', sessionId: 's1', agent: 'codex', happyHomeDir: cwd, cliPath }, { platform: 'win32', cwd, env: { LANG: 'ko_KR.UTF-8', SAYCODE_DESKTOP_USER_DATA: cwd } })
        expect(await runScodeCommand(['codex', '안녕'], d)).toBe(0)
        expect(d.codexVersion).not.toHaveBeenCalled()
        expect(d.request).toHaveBeenCalledWith(expect.objectContaining({ cwd, prompt: '안녕' }), expect.any(Function))
        expect(d.attach).toHaveBeenCalledWith({ sessionId: 's1', agent: 'codex', happyHomeDir: cwd, cliPath })
    })

    it('asksTheDesktopForTheTerminalsFolderWithTheFirstMessageAndAttachesToTheSessionItStarted', async () => {
        const { d } = deps({ kind: 'ready', sessionId: 's1', agent: 'codex', happyHomeDir: '/Users/홍길동/.happy' })
        expect(await runScodeCommand(['codex', '고쳐', '줘'], d)).toBe(0)
        expect(d.request).toHaveBeenCalledWith(
            { v: 1, type: 'open', agent: 'codex', cwd: '/Users/홍길동/작업/앱', prompt: '고쳐 줘', terminal: { program: 'iTerm.app' } },
            expect.any(Function),
        )
        expect(d.attach).toHaveBeenCalledWith({ sessionId: 's1', agent: 'codex', happyHomeDir: '/Users/홍길동/.happy' })
    })

    it('opensCodexWithoutAFirstMessageAsItDoesClaude', async () => {
        const { d } = deps({ kind: 'ready', sessionId: 's1', agent: 'codex', happyHomeDir: '/h' })
        expect(await runScodeCommand(['codex'], d)).toBe(0)
        expect(d.request).toHaveBeenCalledWith(
            { v: 1, type: 'open', agent: 'codex', cwd: '/Users/홍길동/작업/앱', terminal: { program: 'iTerm.app' } },
            expect.any(Function),
        )
        expect(d.attach).toHaveBeenCalledWith({ sessionId: 's1', agent: 'codex', happyHomeDir: '/h' })
    })

    it.each([[null, 'Codex CLI'], ['codex-cli 0.171.0', '0.172.0']])('refusesBeforeStartingAConversationWhenCodexCannotAttach (%s)', async (version, message) => {
        const { d, out } = deps({ kind: 'ready', sessionId: 's1', agent: 'codex', happyHomeDir: '/h' }, { codexVersion: vi.fn(async () => version) })
        expect(await runScodeCommand(['codex', 'x'], d)).toBe(1)
        expect(d.request).not.toHaveBeenCalled()
        expect(out.join('')).toContain(message)
    })

    it('checksTheCodexVersionBeforeAttachingToAnExistingCodexConversation', async () => {
        const { d } = deps({ kind: 'ready', sessionId: 's1', agent: 'codex', happyHomeDir: '/h' }, { codexVersion: vi.fn(async () => 'codex-cli 0.150.0') })
        expect(await runScodeCommand(['resume', 's1'], d)).toBe(1)
        expect(d.attach).not.toHaveBeenCalled()
    })

    it('needsNeitherAFirstMessageNorCodexForClaude', async () => {
        const { d } = deps({ kind: 'ready', sessionId: 's1', agent: 'claude', happyHomeDir: '/h' }, { codexVersion: vi.fn(async () => null) })
        expect(await runScodeCommand([], d)).toBe(0)
        expect(d.codexVersion).not.toHaveBeenCalled()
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

    it('printsUsageForUnknownOptionsWithoutAskingTheDesktop', async () => {
        const { d, out } = deps({ kind: 'cancelled' })
        expect(await runScodeCommand(['--model', 'o3'], d)).toBe(2)
        expect(out.join('')).toContain('scode codex')
        expect(d.request).not.toHaveBeenCalled()
    })

    // Desktop specs/terminal-remote-work-pc: `happy scode` on a work PC whose own Desktop did not install it.
    it.each([
        ['no-desktop', 'Saycode를 열고'],
        ['daemon-unavailable', 'happy daemon start 로 켠 뒤'],
        ['daemon-outdated', 'npm i -g @buzzni/happy-cli 로 업데이트하고 happy daemon start 로'],
        ['relay-unavailable', '이 PC의 Saycode 앱'],
    ] as const)('saysWhatToDoWhenThisPcsDaemonCouldNotAskTheDesktop (%s)', async (kind, message) => {
        const { d, out } = deps({ kind }, { env: { LANG: 'ko_KR.UTF-8' } })
        expect(await runScodeCommand([], d)).toBe(1)
        expect(out.join('')).toContain(message)
    })

    it.each(['daemon-unavailable', 'daemon-outdated'] as const)('namesTheStartCommandOfTheServerThisPcUsesInEnglishToo (%s)', async (kind) => {
        const { d, out } = deps({ kind }, { env: { LANG: 'en_US.UTF-8' }, daemonStartCommand: 'happy daemon start saycode' })
        expect(await runScodeCommand([], d)).toBe(1)
        expect(out.join('')).toContain('with happy daemon start saycode')
    })

    it('tellsThePersonToLookAtTheirDesktopWhileTheDaemonWaits', async () => {
        const { d, out } = deps({ kind: 'cancelled' }, {
            env: { LANG: 'ko_KR.UTF-8' },
            request: vi.fn(async (_request, onProgress) => { onProgress('waiting-desktop'); return { kind: 'cancelled' } as const }),
        })
        await runScodeCommand([], d)
        expect(out.join('')).toContain('Saycode 앱에서 허용을 기다리는 중')
    })

    it('checksCodexOnAWindowsWorkPcThatHasNoDesktopToPrepareIt', async () => {
        const { d } = deps({ kind: 'ready', sessionId: 's1', agent: 'codex', happyHomeDir: 'C:\\Users\\김검증\\.happy' }, { platform: 'win32', env: {}, codexVersion: vi.fn(async () => null) })
        expect(await runScodeCommand(['codex'], d)).toBe(1)
        expect(d.request).not.toHaveBeenCalled()
    })

    it('printsTheVersion', async () => {
        const { d, out } = deps({ kind: 'cancelled' })
        expect(await runScodeCommand(['--version'], d)).toBe(0)
        expect(out.join('')).toContain('1.1.10-aplus.459')
    })
})

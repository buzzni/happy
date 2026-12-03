import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import { logger } from '@/ui/logger'
import {
    parseClaudeSetupTokenArgs, resolveClaudeSetupTokenLaunch, runClaudeSetupToken,
    type ClaudeSetupTokenDeps, type SetupTokenPty, type SetupTokenPtyOptions,
} from './claudeSetupTokenCommand'

const TOKEN = `sk-ant-oat01-${'Ab3_-'.repeat(20)}xyz`
const AUTHORIZE_URL = 'https://claude.com/cai/oauth/authorize?code=true&client_id=abc&redirect_uri=http%3A%2F%2Flocalhost%3A54545%2Fcallback&scope=user%3Ainference&state=s'

type FakeCli = {
    deps: ClaudeSetupTokenDeps
    lines: string[]
    spawned: { file: string; args: string[]; options: SetupTokenPtyOptions }[]
    kill: ReturnType<typeof vi.fn>
    /** Runs the BROWSER helper the command gave the CLI, the way Claude Code does. */
    openBrowser: (url: string) => void
    output: (data: string) => void
    exit: (exitCode: number) => void
    signal: () => void
}

function runWindowsCmd(commandLine: string, env: NodeJS.ProcessEnv): void {
    const result = spawnSync('cmd.exe', ['/d', '/s', '/c', commandLine], { env, windowsVerbatimArguments: true, stdio: 'ignore' })
    if (result.error) throw result.error
    if (result.status !== 0) throw new Error(`cmd.exe exited with ${result.status}`)
}

function fakeCli(launch: ClaudeSetupTokenDeps['resolveClaude'] = () => ({ file: '/bin/claude', args: ['setup-token'] })): FakeCli {
    const dataListeners: ((data: string) => void)[] = []
    const exitListeners: ((event: { exitCode: number }) => void)[] = []
    const signalListeners: (() => void)[] = []
    const fake: FakeCli = {
        lines: [],
        spawned: [],
        kill: vi.fn(),
        openBrowser: (url) => {
            const { BROWSER, ...helperEnv } = fake.spawned[0].options.env
            const env = { ...process.env, ...helperEnv }
            if (process.platform === 'win32') runWindowsCmd(`""${BROWSER}" "${url}""`, env)
            else execFileSync(BROWSER, [url], { env, stdio: 'ignore' })
        },
        output: (data) => dataListeners.forEach((listener) => listener(data)),
        exit: (exitCode) => exitListeners.forEach((listener) => listener({ exitCode })),
        signal: () => signalListeners.forEach((listener) => listener()),
        deps: {
            resolveClaude: launch,
            spawnPty: (file, args, options) => {
                fake.spawned.push({ file, args, options })
                const pty: SetupTokenPty = {
                    onData: (listener) => { dataListeners.push(listener) },
                    onExit: (listener) => { exitListeners.push(listener) },
                    kill: fake.kill,
                }
                return pty
            },
            writeStdout: async (line) => { fake.lines.push(line) },
            subscribeSignals: (listener) => {
                signalListeners.push(listener)
                return () => { signalListeners.splice(signalListeners.indexOf(listener), 1) }
            },
        },
    }
    return fake
}

const events = (fake: FakeCli) => fake.lines.map((line) => {
    expect(line.endsWith('\n')).toBe(true)
    expect(line.slice(0, -1)).not.toContain('\n')
    return JSON.parse(line) as Record<string, unknown>
})

const until = async (condition: () => boolean) => {
    for (let attempt = 0; attempt < 200 && !condition(); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 5))
    expect(condition()).toBe(true)
}

const fastOptions = { timeoutMs: 5_000, pollIntervalMs: 5, exitGraceMs: 0 }

describe('happy claude-setup-token', () => {
    let stderr: MockInstance<typeof process.stderr.write>
    const leaks: string[] = []

    beforeEach(() => {
        leaks.length = 0
        const capture = (...args: unknown[]) => { leaks.push(args.map(String).join(' ')) }
        stderr = vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown) => { capture(chunk); return true }) as typeof process.stderr.write)
        for (const method of ['log', 'error', 'warn', 'info', 'debug'] as const) vi.spyOn(console, method).mockImplementation(capture)
        for (const method of ['debug', 'debugLargeJson', 'info', 'warn', 'infoDeveloper'] as const) {
            vi.spyOn(logger, method).mockImplementation(capture)
        }
    })

    afterEach(() => {
        vi.restoreAllMocks()
    })

    it('spawns `claude setup-token` in a wide PTY with a private BROWSER helper and a sanitized env', async () => {
        const fake = fakeCli()
        const run = runClaudeSetupToken({ ...fastOptions, env: { PATH: '/usr/bin', HAPPY_RECONNECT_SESSION_ID: 'other' } }, fake.deps)
        await until(() => fake.spawned.length === 1)

        const { file, args, options } = fake.spawned[0]
        expect(file).toBe('/bin/claude')
        expect(args).toEqual(['setup-token'])
        expect(options.cols).toBe(1000)
        expect(options.rows).toBe(50)
        expect(options.env.PATH).toBe('/usr/bin')
        expect(options.env.HAPPY_RECONNECT_SESSION_ID).toBeUndefined()
        const helperDir = dirname(options.env.BROWSER)
        if (process.platform !== 'win32') expect(statSync(helperDir).mode & 0o777).toBe(0o700)

        fake.signal()
        expect(await run).toBe(1)
        expect(existsSync(helperDir)).toBe(false)
        expect(fake.kill).toHaveBeenCalled()
    })

    it('reports the authorize URL the CLI tries to open, then the token once, and exits 0', async () => {
        const fake = fakeCli()
        const run = runClaudeSetupToken(fastOptions, fake.deps)
        await until(() => fake.spawned.length === 1)

        fake.output('\x1b[?25l\x1b]0;claude\x07Opening browser to sign in…\r\n')
        fake.openBrowser(AUTHORIZE_URL)
        await until(() => fake.lines.length === 1)
        expect(events(fake)).toEqual([{ type: 'authorize-url', url: AUTHORIZE_URL }])

        // The token arrives split across chunks and wrapped in colour codes.
        fake.output(`\r\nYour OAuth token (valid for 1 year):\r\n\r\n\x1b[1m\x1b[32m${TOKEN.slice(0, 30)}`)
        fake.output(`${TOKEN.slice(30, 70)}\x1b[3`)
        fake.output(`9m${TOKEN.slice(70)}\x1b[39m\x1b[22m\r\n\r\nStore this token securely.\r\n`)

        expect(await run).toBe(0)
        expect(events(fake)).toEqual([
            { type: 'authorize-url', url: AUTHORIZE_URL },
            { type: 'token', token: TOKEN },
        ])
        expect(fake.kill).toHaveBeenCalled()
        expect(leaks.join('\n')).not.toContain('sk-ant-')
        expect(stderr).not.toHaveBeenCalled()
    })

    it('does not glue the next frame onto a token at the end of a line', async () => {
        const fake = fakeCli()
        const run = runClaudeSetupToken(fastOptions, fake.deps)
        await until(() => fake.spawned.length === 1)

        // Ink redraws: the token is the last line of a frame, the next frame starts with erase + text.
        fake.output(`${TOKEN}`)
        fake.output('\x1b[2K\x1b[1A\x1b[2K\x1b[GStore this token')

        expect(await run).toBe(0)
        expect(events(fake)).toEqual([{ type: 'token', token: TOKEN }])
    })

    it('rejects a BROWSER URL that is not a Claude authorize URL with a localhost callback', async () => {
        const invalid = [
            'http://claude.com/cai/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A1%2Fcallback',
            'https://evil.example/cai/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A1%2Fcallback',
            'https://claude.com.evil.example/x?redirect_uri=http%3A%2F%2Flocalhost%3A1%2Fcallback',
            'https://claude.com/cai/oauth/authorize?redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback',
            'https://claude.com/cai/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%2Fcallback',
            'https://claude.com/cai/oauth/authorize',
        ]
        for (const url of invalid) {
            const fake = fakeCli()
            const run = runClaudeSetupToken(fastOptions, fake.deps)
            await until(() => fake.spawned.length === 1)
            fake.openBrowser(url)
            expect(await run).toBe(1)
            expect(events(fake)).toEqual([{ type: 'error', code: 'browser-url-invalid' }])
            expect(fake.kill).toHaveBeenCalled()
        }
    })

    it('accepts claude.ai and Claude subdomains', async () => {
        const url = 'https://login.claude.ai/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A8080%2Fcallback'
        const fake = fakeCli()
        const run = runClaudeSetupToken(fastOptions, fake.deps)
        await until(() => fake.spawned.length === 1)
        fake.openBrowser(url)
        await until(() => fake.lines.length === 1)
        expect(events(fake)).toEqual([{ type: 'authorize-url', url }])
        fake.signal()
        await run
    })

    it('reports cli-exited when the CLI exits before printing a token', async () => {
        const fake = fakeCli()
        const run = runClaudeSetupToken(fastOptions, fake.deps)
        await until(() => fake.spawned.length === 1)
        fake.output('OAuth error: something\r\n')
        fake.exit(1)
        expect(await run).toBe(1)
        expect(events(fake)).toEqual([{ type: 'error', code: 'cli-exited' }])
    })

    it('reports token-not-found when the CLI exits 0 without a recognizable token', async () => {
        const fake = fakeCli()
        const run = runClaudeSetupToken(fastOptions, fake.deps)
        await until(() => fake.spawned.length === 1)
        fake.output('Done, but no token here sk-ant-oat01-short\r\n')
        fake.exit(0)
        expect(await run).toBe(1)
        expect(events(fake)).toEqual([{ type: 'error', code: 'token-not-found' }])
    })

    it('accepts a token that ends the output when the CLI exits', async () => {
        const fake = fakeCli()
        const run = runClaudeSetupToken(fastOptions, fake.deps)
        await until(() => fake.spawned.length === 1)
        fake.output(TOKEN)
        fake.exit(0)
        expect(await run).toBe(0)
        expect(events(fake)).toEqual([{ type: 'token', token: TOKEN }])
    })

    it('times out', async () => {
        const fake = fakeCli()
        const run = runClaudeSetupToken({ ...fastOptions, timeoutMs: 30 }, fake.deps)
        expect(await run).toBe(1)
        expect(events(fake)).toEqual([{ type: 'error', code: 'timeout' }])
        expect(fake.kill).toHaveBeenCalled()
    })

    it('reports claude-missing without spawning', async () => {
        const fake = fakeCli(() => null)
        expect(await runClaudeSetupToken(fastOptions, fake.deps)).toBe(1)
        expect(events(fake)).toEqual([{ type: 'error', code: 'claude-missing' }])
        expect(fake.spawned).toEqual([])
    })

    it('ends quietly on SIGTERM/SIGINT: kills the CLI, writes nothing', async () => {
        const fake = fakeCli()
        const run = runClaudeSetupToken(fastOptions, fake.deps)
        await until(() => fake.spawned.length === 1)
        fake.signal()
        expect(await run).toBe(1)
        expect(fake.lines).toEqual([])
        expect(fake.kill).toHaveBeenCalled()
    })

    it('writes a pure-ASCII Windows helper that passes non-ASCII paths via env vars without cmd CP949 mangling', async () => {
        const fake = fakeCli()
        const koreanExecPath = process.platform === 'win32' ? process.execPath : 'C:\\Users\\한글유저\\AppData\\Local\\Programs\\Saycode\\Saycode.exe'
        const run = runClaudeSetupToken({ ...fastOptions, platform: 'win32', execPath: koreanExecPath }, fake.deps)
        await until(() => fake.spawned.length === 1)
        const spawnedEnv = fake.spawned[0].options.env
        const helper = spawnedEnv.BROWSER
        expect(helper.endsWith('.cmd')).toBe(true)
        const script = readFileSync(helper, 'utf8')
        expect(script).toContain('"%HAPPY_SETUP_TOKEN_EXEC%" "%HAPPY_SETUP_TOKEN_SCRIPT%" %*')
        expect(script).not.toContain(koreanExecPath)
        expect(spawnedEnv.HAPPY_SETUP_TOKEN_EXEC).toBe(koreanExecPath)
        expect(spawnedEnv.HAPPY_SETUP_TOKEN_SCRIPT).toBe(join(dirname(helper), 'capture-browser-url.cjs'))
        expect(spawnedEnv.HAPPY_SETUP_TOKEN_CAPTURE).toBe(join(dirname(helper), 'browser-url'))
        // The capture script is plain node; on Windows also exercise cmd.exe under Korean CP949 (chcp 949).
        if (process.platform === 'win32') {
            runWindowsCmd(`"chcp 949 >nul & "${helper}" "${AUTHORIZE_URL}""`, { ...process.env, ...spawnedEnv })
        } else {
            execFileSync(process.execPath, [join(dirname(helper), 'capture-browser-url.cjs'), AUTHORIZE_URL], {
                env: { ...process.env, ...spawnedEnv },
                stdio: 'ignore',
            })
        }
        await until(() => fake.lines.length === 1)
        expect(events(fake)).toEqual([{ type: 'authorize-url', url: AUTHORIZE_URL }])
        fake.signal()
        await run
    })
})

describe('claude-setup-token arguments', () => {
    it('defaults the timeout to five minutes and accepts --timeout-ms', () => {
        expect(parseClaudeSetupTokenArgs([])).toEqual({ timeoutMs: 300_000 })
        expect(parseClaudeSetupTokenArgs(['--timeout-ms', '15000'])).toEqual({ timeoutMs: 15_000 })
    })

    it('rejects positional arguments and bad timeouts', () => {
        expect(() => parseClaudeSetupTokenArgs(['extra'])).toThrow()
        expect(() => parseClaudeSetupTokenArgs(['--timeout-ms'])).toThrow()
        expect(() => parseClaudeSetupTokenArgs(['--timeout-ms', '0'])).toThrow()
        expect(() => parseClaudeSetupTokenArgs(['--timeout-ms', 'abc'])).toThrow()
    })
})

describe('resolveClaudeSetupTokenLaunch', () => {
    const saved = process.env.HAPPY_CLAUDE_PATH
    let dir = ''

    beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'happy-claude-path-')) })
    afterEach(() => {
        if (saved === undefined) delete process.env.HAPPY_CLAUDE_PATH
        else process.env.HAPPY_CLAUDE_PATH = saved
        rmSync(dir, { recursive: true, force: true })
    })

    it('uses the same resolver as Claude sessions and runs a JS entrypoint with the current node', () => {
        const cli = join(dir, 'cli.js')
        writeFileSync(cli, '')
        process.env.HAPPY_CLAUDE_PATH = cli
        expect(resolveClaudeSetupTokenLaunch()).toEqual({ file: process.execPath, args: [realpathSync(cli), 'setup-token'] })
    })

    it('runs a native binary directly', () => {
        const bin = join(dir, 'claude')
        writeFileSync(bin, '', { mode: 0o755 })
        process.env.HAPPY_CLAUDE_PATH = bin
        expect(resolveClaudeSetupTokenLaunch()).toEqual({ file: realpathSync(bin), args: ['setup-token'] })
    })
})

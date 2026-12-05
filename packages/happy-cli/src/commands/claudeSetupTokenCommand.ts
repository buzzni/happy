/**
 * `happy claude-setup-token`: runs `claude setup-token` for Saycode Desktop and reports, on stdout, the
 * authorize URL the CLI wants to open and the long-lived token it prints after the user approves in the
 * browser (aplus specs/member-setup-token-registration contract.md §1).
 *
 * - Claude Code only draws its screen on a TTY, so the CLI runs in a PTY. The PTY is 1000 columns wide:
 *   at 80 the URL and the token wrap.
 * - `BROWSER` points at a helper in a private temp dir. Claude Code runs `$BROWSER <url>`; the helper
 *   writes the URL to a file there instead of opening a browser, and Desktop opens it. That URL's
 *   `redirect_uri` is a localhost callback, so one approval returns the token to the CLI.
 * - stdout carries exactly one JSON object per line and nothing else. The token appears only in the one
 *   `token` event: PTY output is never echoed or logged, and the buffer holding it is dropped once found.
 *
 * Windows: the `.cmd` helper is written but not yet verified against a real Claude Code.
 */
import * as pty from 'node-pty'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { projectPath } from '@/projectPath'
import { sanitizeChildEnv } from '@/utils/childEnv'

export type ClaudeSetupTokenErrorCode = 'claude-missing' | 'timeout' | 'cli-exited' | 'token-not-found' | 'browser-url-invalid'

type ClaudeSetupTokenEvent =
    | { type: 'authorize-url'; url: string }
    | { type: 'token'; token: string }
    | { type: 'error'; code: ClaudeSetupTokenErrorCode }

export type ClaudeLaunch = { file: string; args: string[] }

export type SetupTokenPtyOptions = { name: string; cols: number; rows: number; cwd: string; env: Record<string, string> }

export interface SetupTokenPty {
    onData(listener: (data: string) => void): unknown
    onExit(listener: (event: { exitCode: number }) => void): unknown
    /** Ends the CLI (and what it started). Safe to call more than once. */
    kill(): void
}

export interface ClaudeSetupTokenDeps {
    resolveClaude(): ClaudeLaunch | null
    spawnPty(file: string, args: string[], options: SetupTokenPtyOptions): SetupTokenPty
    /** Writes one complete line to stdout; resolves once it is flushed. */
    writeStdout(line: string): Promise<void>
    /** Calls `listener` on SIGTERM/SIGINT; returns the unsubscribe. */
    subscribeSignals(listener: () => void): () => void
}

export type ClaudeSetupTokenOptions = {
    timeoutMs: number
    pollIntervalMs?: number
    /** node-pty can report the exit before the last output chunk; wait this long before judging it. */
    exitGraceMs?: number
    env?: NodeJS.ProcessEnv
    platform?: NodeJS.Platform
    execPath?: string
}

const USAGE = 'Usage: happy claude-setup-token [--timeout-ms <n>]'
const DEFAULT_TIMEOUT_MS = 300_000
const PTY_COLS = 1000
const PTY_ROWS = 50
const TOKEN_PATTERN = /sk-ant-oat01-[A-Za-z0-9_-]{20,}/g
/** CSI, OSC (BEL or ST terminated), and the other two-byte/nF escapes, in that order of precedence. */
const ESCAPE_SEQUENCE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[ -/]*[0-~]/g
const COMPLETE_CSI = /^\x1b\[[0-?]*[ -/]*[@-~]/
const COMPLETE_OSC = /^\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/
const COMPLETE_OTHER_ESCAPE = /^\x1b[ -/]*[0-~]/
const SGR = /^\x1b\[[0-9;:]*m$/
const MAX_BUFFER = 256 * 1024
const KEEP_BUFFER = 64 * 1024
const CLAUDE_HOSTS = ['claude.com', 'claude.ai']
const CAPTURE_FILE = 'browser-url'

export function parseClaudeSetupTokenArgs(args: string[]): { timeoutMs: number } {
    if (args.length === 0) return { timeoutMs: DEFAULT_TIMEOUT_MS }
    const timeoutMs = Number(args[1])
    if (args.length !== 2 || args[0] !== '--timeout-ms' || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error(USAGE)
    return { timeoutMs }
}

const parseUrl = (value: string): URL | null => {
    try { return new URL(value) } catch { return null }
}

/** `https://claude.com|claude.ai/…` (or a subdomain) whose `redirect_uri` is `http://localhost:<port>/callback`. */
export function isClaudeAuthorizeUrl(value: string): boolean {
    const url = parseUrl(value)
    if (!url || url.protocol !== 'https:' || url.username || url.password) return false
    if (!CLAUDE_HOSTS.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`))) return false
    const callback = parseUrl(url.searchParams.get('redirect_uri') ?? '')
    return !!callback && callback.protocol === 'http:' && callback.hostname === 'localhost' && callback.port !== ''
        && callback.pathname === '/callback' && !callback.username && !callback.password
}

/**
 * The token in the PTY output, once it is complete. Colour codes are removed (they may sit inside a
 * styled span); line breaks and every other escape (cursor moves, Ink's frame erase) end a token, so the
 * next line or frame is never glued onto it. A match touching the end of the buffer, or an unfinished
 * escape there, may still grow and only counts once the CLI has exited (`final`).
 */
function findToken(raw: string, final: boolean): string | null {
    let scanned = raw
    const lastEscape = raw.lastIndexOf('\x1b')
    if (!final && lastEscape >= 0) {
        const tail = raw.slice(lastEscape)
        const complete = tail.startsWith('\x1b[') ? COMPLETE_CSI : tail.startsWith('\x1b]') ? COMPLETE_OSC : COMPLETE_OTHER_ESCAPE
        if (!complete.test(tail)) scanned = raw.slice(0, lastEscape)
    }
    const text = scanned.replace(ESCAPE_SEQUENCE, (sequence) => SGR.test(sequence) ? '' : '\n').replace(/[\r\n\x1b]/g, '\n')
    for (const match of text.matchAll(TOKEN_PATTERN)) {
        if (final || match.index + match[0].length < text.length) return match[0]
    }
    return null
}

const quoteSh = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`

/** Captures the URL with plain node so the `&`s in it never pass through a second cmd.exe parse. */
const WINDOWS_CAPTURE_SCRIPT = [
    "const fs = require('fs')",
    "const path = require('path')",
    `const target = process.env.HAPPY_SETUP_TOKEN_CAPTURE || path.join(__dirname, ${JSON.stringify(CAPTURE_FILE)})`,
    "fs.writeFileSync(target + '.tmp', String(process.argv[2] || ''), { mode: 0o600 })",
    "fs.renameSync(target + '.tmp', target)",
    '',
].join('\n')

/**
 * A private dir holding the `BROWSER` helper. POSIX: a sh script writing "$1". Windows: a pure-ASCII
 * `.cmd` that expands UTF-16 env vars instead of embedding localized paths literal bytes that CP949 cmd.exe mangles.
 */
function createBrowserHelper(platform: NodeJS.Platform, execPath: string) {
    const dir = mkdtempSync(join(tmpdir(), 'happy-claude-setup-token-'))
    chmodSync(dir, 0o700)
    const capturePath = join(dir, CAPTURE_FILE)
    let browser: string
    const env: Record<string, string> = {}
    if (platform === 'win32') {
        const script = join(dir, 'capture-browser-url.cjs')
        writeFileSync(script, WINDOWS_CAPTURE_SCRIPT, { mode: 0o600 })
        browser = join(dir, 'open-browser.cmd')
        writeFileSync(browser, ['@echo off', 'setlocal', 'set ELECTRON_RUN_AS_NODE=1', '"%HAPPY_SETUP_TOKEN_EXEC%" "%HAPPY_SETUP_TOKEN_SCRIPT%" %*', ''].join('\r\n'), { mode: 0o700 })
        env.HAPPY_SETUP_TOKEN_EXEC = execPath
        env.HAPPY_SETUP_TOKEN_SCRIPT = script
        env.HAPPY_SETUP_TOKEN_CAPTURE = capturePath
    } else {
        const temp = `${capturePath}.tmp`
        browser = join(dir, 'open-browser.sh')
        writeFileSync(browser, `#!/bin/sh\nprintf '%s' "$1" > ${quoteSh(temp)} && mv -f ${quoteSh(temp)} ${quoteSh(capturePath)}\n`, { mode: 0o700 })
    }
    return {
        browser,
        env,
        readUrl: (): string | null => {
            try { return readFileSync(capturePath, 'utf8').trim() || null } catch { return null }
        },
        dispose: () => rmSync(dir, { recursive: true, force: true }),
    }
}

export async function runClaudeSetupToken(options: ClaudeSetupTokenOptions, deps: ClaudeSetupTokenDeps): Promise<number> {
    let writes = Promise.resolve()
    const emit = (event: ClaudeSetupTokenEvent) => {
        writes = writes.then(() => deps.writeStdout(`${JSON.stringify(event)}\n`))
        return writes
    }
    const launch = deps.resolveClaude()
    if (!launch) {
        await emit({ type: 'error', code: 'claude-missing' })
        return 1
    }
    const helper = createBrowserHelper(options.platform ?? process.platform, options.execPath ?? process.execPath)
    try {
        return await new Promise<number>((resolve) => {
            let raw = ''
            let settled = false
            let urlSeen = false
            let child: SetupTokenPty | null = null
            const timers: ReturnType<typeof setTimeout>[] = []
            let unsubscribe = () => {}

            const finish = (event: ClaudeSetupTokenEvent | null, code: number) => {
                if (settled) return
                settled = true
                raw = ''
                timers.forEach(clearTimeout)
                clearInterval(poll)
                unsubscribe()
                child?.kill()
                void (event ? emit(event) : writes).then(() => resolve(code), () => resolve(code))
            }

            const poll = setInterval(() => {
                if (settled || urlSeen) return
                const url = helper.readUrl()
                if (!url) return
                urlSeen = true
                if (isClaudeAuthorizeUrl(url)) void emit({ type: 'authorize-url', url })
                else finish({ type: 'error', code: 'browser-url-invalid' }, 1)
            }, options.pollIntervalMs ?? 100)
            unsubscribe = deps.subscribeSignals(() => finish(null, 1))
            timers.push(setTimeout(() => finish({ type: 'error', code: 'timeout' }, 1), options.timeoutMs))

            const checkForToken = (final: boolean) => {
                const token = findToken(raw, final)
                if (token) finish({ type: 'token', token }, 0)
                return token !== null
            }

            try {
                child = deps.spawnPty(launch.file, launch.args, {
                    name: 'xterm-256color',
                    cols: PTY_COLS,
                    rows: PTY_ROWS,
                    cwd: homedir(),
                    env: { ...sanitizeChildEnv(options.env ?? process.env), ...helper.env, BROWSER: helper.browser, DISABLE_AUTOUPDATER: '1' },
                })
            } catch {
                finish({ type: 'error', code: 'cli-exited' }, 1)
                return
            }
            child.onData((data) => {
                if (settled) return
                raw += data
                if (raw.length > MAX_BUFFER) raw = raw.slice(-KEEP_BUFFER)
                checkForToken(false)
            })
            child.onExit(({ exitCode }) => {
                timers.push(setTimeout(() => {
                    if (settled || checkForToken(true)) return
                    finish({ type: 'error', code: exitCode === 0 ? 'token-not-found' : 'cli-exited' }, 1)
                }, options.exitGraceMs ?? 250))
            })
        })
    } finally {
        helper.dispose()
    }
}

/** The resolver Claude sessions use (`scripts/claude_version_utils.cjs`): HAPPY_CLAUDE_PATH, PATH, npm, Bun, Homebrew, native installer. */
export function resolveClaudeSetupTokenLaunch(): ClaudeLaunch | null {
    try {
        const utils = createRequire(import.meta.url)(join(projectPath(), 'scripts', 'claude_version_utils.cjs')) as {
            findGlobalClaudeCliPath(): { path: string } | null
        }
        const found = utils.findGlobalClaudeCliPath()
        if (!found) return null
        // A JS entrypoint (npm < 2.1.113) runs on the current node, like the session launcher imports it.
        return /\.[cm]?js$/i.test(found.path)
            ? { file: process.execPath, args: [found.path, 'setup-token'] }
            : { file: found.path, args: ['setup-token'] }
    } catch {
        return null
    }
}

const defaultDeps: ClaudeSetupTokenDeps = {
    resolveClaude: resolveClaudeSetupTokenLaunch,
    spawnPty: (file, args, options) => {
        const child = pty.spawn(file, args, options)
        return {
            onData: (listener) => child.onData(listener),
            onExit: (listener) => child.onExit(listener),
            kill: () => {
                // node-pty makes the child a session leader: take its group so nothing it started survives.
                if (process.platform !== 'win32' && Number.isInteger(child.pid) && child.pid > 0) {
                    try { process.kill(-child.pid, 'SIGTERM'); return } catch { /* group gone */ }
                }
                try { child.kill() } catch { /* already gone */ }
            },
        }
    },
    writeStdout: (line) => new Promise((resolve) => { process.stdout.write(line, () => resolve()) }),
    subscribeSignals: (listener) => {
        process.once('SIGTERM', listener)
        process.once('SIGINT', listener)
        return () => {
            process.off('SIGTERM', listener)
            process.off('SIGINT', listener)
        }
    },
}

export async function handleClaudeSetupTokenCommand(args: string[]): Promise<void> {
    let options: { timeoutMs: number }
    try {
        options = parseClaudeSetupTokenArgs(args)
    } catch {
        process.stderr.write(`${USAGE}\n`)
        process.exit(1)
    }
    // node-pty keeps handles open after the kill; the outcome is already on stdout.
    process.exit(await runClaudeSetupToken(options, defaultDeps))
}

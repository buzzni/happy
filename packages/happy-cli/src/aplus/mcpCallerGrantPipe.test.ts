import { spawn } from 'node:child_process'
import { fstatSync, mkdtempSync, openSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
    MCP_CALLER_GRANT_ENV,
    MCP_CALLER_GRANT_FD_ENV,
    captureMcpCallerGrantFromPipe,
    mcpCallerGrantTransport,
    prepareMcpCallerGrantPipe,
    readMcpCallerGrant,
    writeMcpCallerGrant,
} from './mcpCallerGrantPipe'
import { replaceMcpCallerGrant } from './refreshMcpCallerGrant'

const GRANT = 'eyJ2ZXJzaW9uIjoxfQ.signature-of-a-caller-grant'

/**
 * The session process: takes the grant from its pipe, starts children the way the runner's checkpoint git
 * (`...process.env`) and a bare spawn do, then reports while staying alive to be inspected.
 */
const CHILD = `
const { spawnSync } = await import('node:child_process');
const { captureMcpCallerGrantFromPipe, readMcpCallerGrant } = await import(${JSON.stringify(resolve('src/aplus/mcpCallerGrantPipe.ts'))});
captureMcpCallerGrantFromPipe(process.env);
const childEnvirons = [{ env: { ...process.env } }, {}].map(options => spawnSync('cat', ['/proc/self/environ'], { ...options, encoding: 'utf8' }).stdout);
process.stdout.write(JSON.stringify({ grant: readMcpCallerGrant() ?? null, fd: process.env.${MCP_CALLER_GRANT_FD_ENV} ?? null, childEnvirons }) + '\\n');
process.stdin.once('data', () => process.exit(0));
`

describe('MCP caller grant launch pipe', () => {
    it.skipIf(process.platform !== 'linux')('keeps the grant out of the start environment another same-user process can read', async () => {
        const launch = prepareMcpCallerGrantPipe({ PATH: process.env.PATH, [MCP_CALLER_GRANT_ENV]: GRANT })
        expect(launch).not.toBeNull()
        const { stdio, environment } = launch!.stdio(['pipe', 'pipe', 'inherit'])
        const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', CHILD], {
            stdio, env: { ...launch!.env, ...environment },
        })
        launch!.attach(child)
        try {
            const reported = await new Promise<string>((done, fail) => {
                child.once('error', fail)
                child.stdout!.once('data', (chunk: Buffer) => done(chunk.toString()))
            })
            const { childEnvirons, ...session } = JSON.parse(reported) as { childEnvirons: string[] }
            expect(session).toEqual({ grant: GRANT, fd: null })
            // The runner's own children (checkpoint git, difftastic) start without it too.
            expect(childEnvirons).toHaveLength(2)
            for (const environ of childEnvirons) {
                expect(environ).toContain('PATH=')
                expect(environ).not.toContain(GRANT)
            }
            // What `/proc/<pid>/environ` shows anyone with the session's uid, after the session started.
            const environ = readFileSync(`/proc/${child.pid}/environ`, 'utf8')
            expect(environ).toContain(`${MCP_CALLER_GRANT_FD_ENV}=`)
            expect(environ).not.toContain(GRANT)
        } finally {
            child.stdin!.end('done\n')
            await new Promise(done => child.once('exit', done))
        }
    }, 30_000)

    it('moves the grant to one more pipe and names only its descriptor', () => {
        const launch = prepareMcpCallerGrantPipe({ HOME: '/home/u', [MCP_CALLER_GRANT_ENV]: GRANT })!
        expect(launch.env).toEqual({ HOME: '/home/u' })
        expect(launch.stdio(['ignore', 'pipe', 'pipe', 'pipe'])).toEqual({
            stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
            environment: { [MCP_CALLER_GRANT_FD_ENV]: '4' },
        })
        expect(launch.stdio('ignore')).toEqual({
            stdio: ['ignore', 'ignore', 'ignore', 'pipe'],
            environment: { [MCP_CALLER_GRANT_FD_ENV]: '3' },
        })
    })

    it('leaves a launch without a grant unchanged', () => {
        expect(prepareMcpCallerGrantPipe({ HOME: '/home/u' })).toBeNull()
        expect(prepareMcpCallerGrantPipe({ [MCP_CALLER_GRANT_ENV]: '' })).toBeNull()
    })

    it('leaves a Windows launch on the environment', () => {
        expect(prepareMcpCallerGrantPipe({ [MCP_CALLER_GRANT_ENV]: GRANT }, 'win32')).toBeNull()
        expect(prepareMcpCallerGrantPipe({ [MCP_CALLER_GRANT_ENV]: GRANT }, 'darwin')).not.toBeNull()
    })

    it('reads the descriptor once, closes it and forgets its number', () => {
        const path = join(mkdtempSync(join(tmpdir(), 'grant-pipe-')), 'pipe')
        writeFileSync(path, GRANT)
        const fd = openSync(path, 'r')
        const env: NodeJS.ProcessEnv = { [MCP_CALLER_GRANT_FD_ENV]: String(fd) }
        captureMcpCallerGrantFromPipe(env)
        expect(env).toEqual({})
        expect(readMcpCallerGrant(env)).toBe(GRANT)
        expect(() => fstatSync(fd)).toThrow()
    })

    it.each([
        ['renewed', writeMcpCallerGrant],
        ['replaced', replaceMcpCallerGrant],
    ] as const)('keeps a %s piped grant out of process.env', async (grant, update) => {
        const path = join(mkdtempSync(join(tmpdir(), 'grant-pipe-')), 'pipe')
        writeFileSync(path, GRANT)
        captureMcpCallerGrantFromPipe({ [MCP_CALLER_GRANT_FD_ENV]: String(openSync(path, 'r')) })
        const before = process.env[MCP_CALLER_GRANT_ENV]
        await update(grant)
        expect(readMcpCallerGrant()).toBe(grant)
        expect(process.env[MCP_CALLER_GRANT_ENV]).toBe(before)
    })

    it.each([
        ['a std descriptor', '2'],
        ['a malformed value', 'x'],
        ['a closed descriptor', '9999'],
    ])('gives the session no grant for %s, including one already in its environment', (_name, raw) => {
        const env: NodeJS.ProcessEnv = { [MCP_CALLER_GRANT_FD_ENV]: raw, [MCP_CALLER_GRANT_ENV]: 'inherited' }
        captureMcpCallerGrantFromPipe(env)
        expect(env).toEqual({})
        expect(readMcpCallerGrant(env)).toBeUndefined()
    })

    it('refuses an oversized grant', () => {
        const path = join(mkdtempSync(join(tmpdir(), 'grant-pipe-')), 'pipe')
        writeFileSync(path, 'g'.repeat(64 * 1024))
        const env: NodeJS.ProcessEnv = { [MCP_CALLER_GRANT_FD_ENV]: String(openSync(path, 'r')) }
        captureMcpCallerGrantFromPipe(env)
        expect(env).toEqual({})
    })

    it('says how the grant arrived, so the browser login vault can refuse an environment grant', () => {
        const path = join(mkdtempSync(join(tmpdir(), 'grant-pipe-')), 'pipe')
        writeFileSync(path, GRANT)
        captureMcpCallerGrantFromPipe({ [MCP_CALLER_GRANT_FD_ENV]: String(openSync(path, 'r')) })
        expect(mcpCallerGrantTransport({})).toBe('pipe')
        captureMcpCallerGrantFromPipe({ [MCP_CALLER_GRANT_FD_ENV]: 'x' })
        expect(mcpCallerGrantTransport({ [MCP_CALLER_GRANT_ENV]: GRANT })).toBe('env')
        expect(mcpCallerGrantTransport({})).toBeUndefined()
    })

    it('keeps an environment grant when the launch carried no pipe (Windows, tmux)', () => {
        const env: NodeJS.ProcessEnv = { [MCP_CALLER_GRANT_ENV]: GRANT }
        captureMcpCallerGrantFromPipe(env)
        expect(env).toEqual({ [MCP_CALLER_GRANT_ENV]: GRANT })
    })
})

/** spawnTrackedHappyProcess is a closure inside runDaemon; like spawnCallerGrantOrder.test.ts this pins the source. */
describe('MCP caller grant launch pipe wiring', () => {
    const source = (file: string) => readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', file), 'utf8')

    it('launches a tracked session without the grant in its environment and writes the pipe at once', () => {
        const run = source('daemon/run.ts')
        const start = run.indexOf('const spawnTrackedHappyProcess = async (')
        const spawnAt = run.indexOf('spawnHappyCLI(args,', start)
        expect(start).toBeGreaterThan(-1)
        expect(spawnAt).toBeGreaterThan(start)
        expect(run.slice(start, spawnAt)).toContain('const grantLaunch = prepared ? null : prepareMcpCallerGrantPipe(env);')
        const launch = run.slice(spawnAt, run.indexOf('onOwnedChild?.(child);', spawnAt))
        expect(launch).toContain('env: { ...(grantLaunch?.env ?? env),')
        expect(launch).toContain('...grantEnvironment,')
        expect(launch).toContain('grantLaunch?.attach(child);')
    })

    it('has the runner read the grant through readMcpCallerGrant, never process.env', () => {
        const root = join(dirname(fileURLToPath(import.meta.url)), '..')
        const readers = (readdirSync(root, { recursive: true }) as string[])
            .filter(file => file.endsWith('.ts') && !file.endsWith('.test.ts'))
            .filter(file => /process\.env(\.|\[')HAPPY_APLUS_MCP_CALLER_GRANT\b/.test(readFileSync(join(root, file), 'utf8')))
        expect(readers).toEqual([])
    })

    it('takes the grant off its pipe before the CLI dispatches anything', () => {
        const index = source('index.ts')
        const capture = index.indexOf('captureMcpCallerGrantFromPipe(process.env)')
        expect(capture).toBeGreaterThan(-1)
        expect(capture).toBeLessThan(index.indexOf("if (args[0] === 'browser-client')"))
    })
})

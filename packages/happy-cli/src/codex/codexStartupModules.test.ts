import { afterEach, expect, it } from 'vitest'
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes, randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { projectPath } from '@/projectPath'
import packageJson from '../../package.json'

/*
 * Every daemon-spawned Codex conversation starts a fresh `happy codex` process,
 * so whatever its startup imports is paid on each new conversation. The
 * terminal UI (ink), terminal prompts (inquirer) and the Claude Agent SDK are
 * not used by a daemon-started Codex runner, and loading them cost about 0.15s
 * per start. The sandbox runtime (lodash-es under it, about 0.09s) is needed
 * only by a sandboxed session (specs: Saycode end-to-end speed, priority 2).
 * This runs the built CLI down the daemon spawn path of an unsandboxed session
 * and records every module it resolves until the Codex runner starts.
 */

const children: ChildProcess[] = []
const dirs: string[] = []

afterEach(async () => {
    for (const child of children.splice(0)) killTree(child)
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

function killTree(child: ChildProcess) {
    if (child.exitCode !== null || child.pid === undefined) return
    try {
        process.kill(process.platform === 'win32' ? child.pid : -child.pid, 'SIGKILL')
    } catch {
        child.kill('SIGKILL')
    }
}

async function startDaemonStyleCodex() {
    const home = await mkdtemp(join(tmpdir(), 'codex-startup-'))
    dirs.push(home)
    await mkdir(join(home, 'logs'))
    // Local credentials and a daemon state naming this test as the online
    // parent keep the run offline: no login request, no daemon spawn.
    await writeFile(join(home, 'access.key'), JSON.stringify({ token: 'fixture', secret: randomBytes(32).toString('base64') }))
    await writeFile(join(home, 'settings.json'), JSON.stringify({ schemaVersion: 2, onboardingCompleted: true, machineId: randomUUID() }))
    await writeFile(join(home, 'daemon.state.json'), JSON.stringify({
        pid: process.pid, httpPort: 9, startTime: new Date().toISOString(), startedWithCliVersion: packageJson.version,
        state: 'running', socketConnected: true, controlSecret: 'fixture',
    }))
    await writeFile(join(home, 'daemon.state.json.lock'), String(process.pid))

    const resolved = join(home, 'resolved.txt')
    await writeFile(join(home, 'hooks.mjs'), [
        "import { appendFileSync } from 'node:fs'",
        'let out',
        'export function initialize(data) { out = data.out }',
        "export async function resolve(specifier, context, next) { const result = await next(specifier, context); appendFileSync(out, result.url + '\\n'); return result }",
    ].join('\n'))
    await writeFile(join(home, 'preload.mjs'), [
        "import { register } from 'node:module'",
        `register(${JSON.stringify(pathToFileURL(join(home, 'hooks.mjs')).href)}, { data: { out: ${JSON.stringify(resolved)} } })`,
    ].join('\n'))

    const child = spawn(process.execPath, [
        '--import', pathToFileURL(join(home, 'preload.mjs')).href,
        join(projectPath(), 'dist', 'index.mjs'), 'codex', '--happy-starting-mode', 'remote', '--started-by', 'daemon',
    ], {
        cwd: home,
        detached: process.platform !== 'win32',
        stdio: 'ignore',
        env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, HAPPY_HOME_DIR: home, HAPPY_SERVER_URL: 'http://127.0.0.1:9' },
    })
    children.push(child)
    return { home, resolved, child }
}

async function waitForLog(home: string, marker: string, timeoutMs: number) {
    const deadline = Date.now() + timeoutMs
    let text = ''
    while (Date.now() < deadline) {
        for (const file of await readdir(join(home, 'logs'))) {
            if (file.endsWith('-daemon.log')) continue
            text = await readFile(join(home, 'logs', file), 'utf8')
            if (text.includes(marker)) return
        }
        await new Promise(resolve => setTimeout(resolve, 25))
    }
    throw new Error(`"${marker}" was not logged within ${timeoutMs}ms:\n${text}`)
}

it('starts a daemon-spawned Codex runner without loading the terminal UI, prompts, the Claude SDK or an unused sandbox', async () => {
    const { home, resolved, child } = await startDaemonStyleCodex()

    await waitForLog(home, '[codex] Starting with options', 20_000)
    killTree(child)

    const urls = (await readFile(resolved, 'utf8')).split('\n').filter(Boolean)
    expect(urls.some(url => url.endsWith('/dist/index.mjs'))).toBe(true)
    const heavy = urls.filter(url => /\/node_modules\/(ink|@anthropic-ai\/claude-agent-sdk|inquirer|@anthropic-ai\/sandbox-runtime)\//.test(url))
    expect([...new Set(heavy.map(url => url.match(/\/node_modules\/(ink|@anthropic-ai\/claude-agent-sdk|inquirer|@anthropic-ai\/sandbox-runtime)\//)![1]))]).toEqual([])
}, 40_000)

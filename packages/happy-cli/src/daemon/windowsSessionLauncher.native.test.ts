import { spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { launchWindowsSession } from './windowsSessionLauncher'

// Real Windows test (Desktop specs/windows-owner-contact-pipe): the launcher built from native/windowsSessionLauncher.cs,
// the daemon's wrapper, and a root that reads fd 3 with the host's own takeOwnerContactCapability.
// Paths include Korean on purpose (Desktop AGENTS.md §1.8).
const windows = process.platform === 'win32' && process.arch === 'x64'
const cli = fileURLToPath(new URL('../..', import.meta.url))
let root = '', helperPath = '', helperSha256 = ''
beforeAll(() => {
    if (!windows) return
    // The launcher accepts only canonical paths; a runner's TEMP can carry an 8.3 name (RUNNER~1).
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'happy-owner-contact-')))
    helperPath = join(root, 'session-launcher.exe')
    const build = spawnSync(process.execPath, [join(cli, 'scripts', 'build-windows-session-launcher.cjs'), helperPath], { encoding: 'utf8', windowsHide: true })
    if (build.status !== 0) throw new Error(`launcher build failed: ${build.stdout}${build.stderr}`)
    helperSha256 = createHash('sha256').update(readFileSync(helperPath)).digest('hex')
})
afterAll(() => { if (root) rmSync(root, { recursive: true, force: true }) })

async function launch(launchId: string, ownerContactFrame?: string) {
    const cwd = join(root, '한글 사용자', launchId)
    mkdirSync(cwd, { recursive: true })
    const host = join(cwd, 'host.mts'), resultPath = join(cwd, 'result.json')
    writeFileSync(host, [
        "import { writeFileSync } from 'node:fs';",
        'const { takeOwnerContactCapability } = await import(process.env.PROBE_HOST_MODULE!);',
        'const capability = await takeOwnerContactCapability(process.env);',
        'writeFileSync(process.argv[2], JSON.stringify({ capability, envLeft: process.env.HAPPY_OWNER_CONTACT_FD ?? null }));',
    ].join('\n'))
    const env: NodeJS.ProcessEnv = { ...process.env, TSX_TSCONFIG_PATH: join(cli, 'tsconfig.json'),
        PROBE_HOST_MODULE: pathToFileURL(join(cli, 'src', 'daemon', 'sessionOwnerContactHost.ts')).href }
    delete env.HAPPY_OWNER_CONTACT_FD
    if (ownerContactFrame) env.HAPPY_OWNER_CONTACT_FD = '3'
    const session = await launchWindowsSession({ helperPath, helperSha256, executable: process.execPath,
        args: ['--import', pathToFileURL(join(cli, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href, host, resultPath],
        cwd, env, instanceId: 'owner-contact-test', launchId, receiptPath: join(cwd, 'receipt.json'),
        ...(ownerContactFrame ? { ownerContactFrame } : {}) })
    await session.ready
    const ownerContact = await session.ownerContact
    await session.resume()
    const receipt = await session.exit
    return { ownerContact, receipt, result: JSON.parse(readFileSync(resultPath, 'utf8')) as { capability: string | null; envLeft: string | null } }
}

it.skipIf(!windows)('hands the root the capability on CRT fd 3 and the host reads it', async () => {
    const capability = randomBytes(32).toString('base64url')
    const r = await launch('contact', JSON.stringify({ capability }))
    expect(r.ownerContact).toBe(true)
    expect(r.receipt).toMatchObject({ launched: true, resumed: true, rootExit: 0, jobEmpty: true, forced: false, nativeError: 0 })
    expect(r.result).toEqual({ capability, envLeft: null })
}, 60_000)

it.skipIf(!windows)('keeps a launch without owner contact working and without a capability', async () => {
    const r = await launch('switch-off')
    expect(r.ownerContact).toBe(false)
    expect(r.receipt).toMatchObject({ launched: true, resumed: true, rootExit: 0, jobEmpty: true, nativeError: 0 })
    expect(r.result).toEqual({ capability: null, envLeft: null })
}, 60_000)

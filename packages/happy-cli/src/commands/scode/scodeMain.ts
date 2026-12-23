/**
 * Process entry for `scode` (Saycode Desktop specs/terminal-native-agent): real dependencies around runScodeCommand.
 * Loaded by index.ts before any provider runtime, like `happy agent`.
 */
import { execFile } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, resolve } from 'node:path'
import packageJson from '../../../package.json'
import { daemonStartCommand } from '@/aplus/mcpConfigPresets'
import { configuration } from '@/configuration'
import { pingDaemon, requestScodeThroughDesktop } from '@/daemon/controlClient'
import { launchDesktop, requestFromDesktop, type ScodeFolderInspection } from './brokerClient'
import { attachNativeScreen } from './attachNativeScreen'
import { runScodeCommand } from './scodeCommand'

/** The folder as the Desktop's folder check reads it (`inspectExternalMcpFolder` there): real path, home, git repository. */
export async function inspectFolder(path: string): Promise<ScodeFolderInspection> {
    const home = homedir()
    const homeDirs = [...new Set([home, await realpath(home).catch(() => home)])]
    const realPath = isAbsolute(path) ? await realpath(path).catch(() => null) : null
    if (!realPath) return { realPath: null, homeDirs, repository: null }
    // Outside a repository (or without git) git fails: the folder is used as it is.
    const output = await new Promise<string>((done) => {
        execFile('git', ['-C', realPath, 'rev-parse', '--show-toplevel', '--git-common-dir'], { timeout: 10_000, encoding: 'utf8', windowsHide: true, env: { ...process.env, LC_ALL: 'C' } },
            (error, stdout) => done(error ? '' : stdout))
    })
    const [toplevel, commonDir] = output.split('\n').map((line) => line.trim())
    const repository = toplevel && commonDir ? { toplevel: resolve(toplevel), commonDir: resolve(realPath, commonDir) } : null
    return { realPath, homeDirs, repository }
}

function codexVersion(): Promise<string | null> {
    return new Promise((resolve) => {
        execFile('codex', ['--version'], { timeout: 15_000, encoding: 'utf8', windowsHide: true }, (error, stdout) => resolve(error ? null : stdout))
    })
}

export async function scodeMain(args: string[]): Promise<number> {
    const controller = new AbortController()
    // Ctrl+C while waiting closes the connection, so the Desktop drops its approval dialog too.
    const onInterrupt = () => controller.abort()
    process.once('SIGINT', onInterrupt)
    const korean = /^ko/i.test(process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || '')
    try {
        return await runScodeCommand(args, {
            cwd: process.cwd(),
            env: process.env,
            platform: process.platform,
            request: (request, onProgress) => requestFromDesktop(request, {
                env: process.env, platform: process.platform, launchDesktop, onProgress,
                pingDaemon,
                daemonRequest: (body, signal) => requestScodeThroughDesktop(body, signal), inspectFolder,
            }, controller.signal),
            // The native screen owns Ctrl+C from here on; scode only waits for it to exit.
            attach: (session) => { process.off('SIGINT', onInterrupt); process.on('SIGINT', () => {}); return attachNativeScreen(session, korean) },
            codexVersion,
            write: (text) => { process.stdout.write(text) },
            version: packageJson.version,
            daemonStartCommand: daemonStartCommand(configuration.serverUrl),
            signal: controller.signal,
        })
    } finally {
        process.off('SIGINT', onInterrupt)
    }
}

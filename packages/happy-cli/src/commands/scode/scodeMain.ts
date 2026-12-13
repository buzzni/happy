/**
 * Process entry for `scode` (Saycode Desktop specs/terminal-native-agent): real dependencies around runScodeCommand.
 * Loaded by index.ts before any provider runtime, like `happy agent`.
 */
import { execFile } from 'node:child_process'
import { createInterface } from 'node:readline/promises'
import packageJson from '../../../package.json'
import { launchDesktop, requestFromDesktop } from './brokerClient'
import { attachNativeScreen } from './attachNativeScreen'
import { runScodeCommand } from './scodeCommand'

function askLine(question: string): Promise<string | null> {
    if (!process.stdin.isTTY) return Promise.resolve(null)
    const lines = createInterface({ input: process.stdin, output: process.stdout })
    return lines.question(question).then((answer) => answer, () => null).finally(() => lines.close())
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
            request: (request, onProgress) => requestFromDesktop(request, { env: process.env, platform: process.platform, launchDesktop, onProgress }, controller.signal),
            // The native screen owns Ctrl+C from here on; scode only waits for it to exit.
            attach: (session) => { process.off('SIGINT', onInterrupt); process.on('SIGINT', () => {}); return attachNativeScreen(session, korean) },
            askLine,
            codexVersion,
            write: (text) => { process.stdout.write(text) },
            version: packageJson.version,
            signal: controller.signal,
        })
    } finally {
        process.off('SIGINT', onInterrupt)
    }
}

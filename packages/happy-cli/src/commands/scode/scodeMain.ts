/**
 * Process entry for `scode` (Saycode Desktop specs/terminal-native-agent): real dependencies around runScodeCommand.
 * Loaded by index.ts before any provider runtime, like `happy agent`.
 */
import packageJson from '../../../package.json'
import { launchDesktop, requestFromDesktop } from './brokerClient'
import { attachNativeScreen } from './attachNativeScreen'
import { runScodeCommand } from './scodeCommand'

export async function scodeMain(args: string[]): Promise<number> {
    const controller = new AbortController()
    // Ctrl+C while waiting closes the connection, so the Desktop drops its approval dialog too.
    const onInterrupt = () => controller.abort()
    process.once('SIGINT', onInterrupt)
    try {
        return await runScodeCommand(args, {
            cwd: process.cwd(),
            env: process.env,
            request: (request, onProgress) => requestFromDesktop(request, { env: process.env, platform: process.platform, launchDesktop, onProgress }, controller.signal),
            attach: (session) => { process.off('SIGINT', onInterrupt); return attachNativeScreen(session) },
            write: (text) => { process.stdout.write(text) },
            version: packageJson.version,
            signal: controller.signal,
        })
    } finally {
        process.off('SIGINT', onInterrupt)
    }
}

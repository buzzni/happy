/**
 * Attaches the native Claude Code / Codex screen to a session the Desktop started (Saycode Desktop
 * specs/terminal-native-agent Phase 2·3). Codex attaches to the runner's endpoint; Claude follows in Phase 3. Until
 * then scode is not offered: the bundled CLI does not declare `saycodeTerminalBrokerProtocol`, so the Desktop does not
 * install the command.
 */
import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { attachCodex } from './attachCodex'
import type { ScodeAgent } from './brokerClient'

export async function attachNativeScreen(session: { sessionId: string; agent: ScodeAgent; happyHomeDir: string }, korean: boolean): Promise<number> {
    if (session.agent === 'codex') {
        return attachCodex(session, {
            readFile: (path) => readFile(path, 'utf8'),
            runCodex: (args) => new Promise((resolve) => {
                const child = spawn('codex', args, { stdio: 'inherit' })
                child.on('error', () => resolve(1))
                child.on('exit', (code, signal) => resolve(code ?? (signal ? 128 + 2 : 1)))
            }),
            write: (text) => { process.stdout.write(text) },
            korean,
        })
    }
    process.stderr.write(`scode: attaching the native ${session.agent} screen is not available in this build (session ${session.sessionId}).\n`)
    return 1
}

/**
 * Attaches the native Claude Code / Codex screen to a session the Desktop started (Saycode Desktop
 * specs/terminal-native-agent Phase 2·3). Until the runner side ships, scode is not offered: the bundled CLI does not
 * declare `saycodeTerminalBrokerProtocol`, so the Desktop does not install the command.
 */
import type { ScodeAgent } from './brokerClient'

export async function attachNativeScreen(session: { sessionId: string; agent: ScodeAgent; happyHomeDir: string }): Promise<number> {
    process.stderr.write(`scode: attaching the native ${session.agent} screen is not available in this build (session ${session.sessionId}).\n`)
    return 1
}

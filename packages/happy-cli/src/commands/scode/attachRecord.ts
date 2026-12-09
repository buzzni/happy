/**
 * Waits for the record a runner publishes when it lends a native screen (Saycode Desktop specs/terminal-native-agent):
 * `$HAPPY_HOME_DIR/terminal-attach/<session>.json`. The runner writes it once the conversation can be attached to.
 */
import { join } from 'node:path'

const DEFAULT_RECORD_WAIT_MS = 120_000
const DEFAULT_POLL_MS = 250

export async function waitForAttachRecord(
    session: { sessionId: string; happyHomeDir: string },
    deps: { readFile(path: string): Promise<string>; recordWaitMs?: number; pollMs?: number },
): Promise<string | null> {
    const path = join(session.happyHomeDir, 'terminal-attach', `${session.sessionId}.json`)
    const deadline = Date.now() + (deps.recordWaitMs ?? DEFAULT_RECORD_WAIT_MS)
    for (;;) {
        const raw = await deps.readFile(path).catch(() => null)
        if (raw !== null) return raw
        if (Date.now() >= deadline) return null
        await new Promise((resolve) => setTimeout(resolve, deps.pollMs ?? DEFAULT_POLL_MS))
    }
}

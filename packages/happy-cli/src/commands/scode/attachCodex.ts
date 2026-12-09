/**
 * Opens the native Codex screen on a conversation the Desktop started for `scode` (Saycode Desktop
 * specs/terminal-native-agent T13). The runner publishes its attach endpoint in
 * `$HAPPY_HOME_DIR/terminal-attach/<session>.json` once the conversation has its thread; the screen then attaches with
 * `codex resume <thread> --remote unix://<socket>` and never talks to the app-server itself.
 */
import { waitForAttachRecord } from './attachRecord'
import { readTerminalAttachTransport } from '@/utils/terminalAttachEndpoint'

/** `codex --remote` first shipped in this version (measured with 0.172.0). */
const MIN_REMOTE_VERSION = [0, 172, 0] as const

export interface AttachCodexDeps {
    readFile(path: string): Promise<string>
    /** Runs the user's `codex` with the terminal attached; resolves to its exit code. */
    runCodex(args: string[], token?: string): Promise<number>
    write(text: string): void
    korean: boolean
    recordWaitMs?: number
    pollMs?: number
}

export function codexSupportsRemote(versionOutput: string): boolean {
    const match = /(\d+)\.(\d+)\.(\d+)/.exec(versionOutput)
    if (!match) return false
    const version = match.slice(1, 4).map(Number)
    for (let index = 0; index < 3; index++) {
        if (version[index]! !== MIN_REMOTE_VERSION[index]) return version[index]! > MIN_REMOTE_VERSION[index]!
    }
    return true
}

export const CODEX_ATTACH_TOKEN_ENV = 'SAYCODE_CODEX_ATTACH_TOKEN'

export async function attachCodex(session: { sessionId: string; happyHomeDir: string }, deps: AttachCodexDeps): Promise<number> {
    const text = deps.korean
        ? { opening: 'Codex 원래 화면을 여는 중…', notReady: '원래 화면을 붙이지 못했어요. 대화는 Saycode에 남아 있으니 데스크톱에서 이어가세요.', bad: '원래 화면 연결 정보를 읽지 못했어요. 대화는 Saycode에 남아 있으니 데스크톱에서 이어가세요.', again: '대화는 Saycode에 남아 있어요. 다시 열기: scode resume ' }
        : { opening: 'Opening the native Codex screen…', notReady: 'The native screen could not attach. The conversation stays in Saycode; continue it in the Desktop.', bad: 'The attach endpoint could not be read. The conversation stays in Saycode; continue it in the Desktop.', again: 'The conversation stays in Saycode. Open it again: scode resume ' }
    deps.write(`${text.opening}\n`)
    const raw = await waitForAttachRecord(session, deps)
    if (raw === null) { deps.write(`${text.notReady}\n`); return 1 }
    const record = readCodexRecord(raw)
    if (!record) { deps.write(`${text.bad}\n`); return 1 }
    const { threadId, transport } = record
    const code = 'token' in transport
        ? await deps.runCodex(['resume', threadId, '--remote', transport.url, '--remote-auth-token-env', CODEX_ATTACH_TOKEN_ENV], transport.token)
        : await deps.runCodex(['resume', threadId, '--remote', `unix://${transport.socketPath}`])
    deps.write(`${text.again}${session.sessionId}\n`)
    return code
}

function readCodexRecord(raw: string) {
    try {
        const record = JSON.parse(raw) as Record<string, unknown> | null
        if (record?.v !== 1 || record.kind !== 'codex') return null
        const { threadId } = record
        if (typeof threadId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(threadId)) return null
        const transport = readTerminalAttachTransport(record)
        return transport ? { threadId, transport } : null
    } catch {
        return null
    }
}

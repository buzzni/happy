/**
 * Attaches this terminal to the native Claude Code screen a runner lends for a conversation the Desktop started for
 * `scode` (Saycode Desktop specs/terminal-native-agent Phase 3). The runner keeps the screen in a pseudo-terminal it
 * owns; this side relays keys, output and size over the owner-only socket. Ctrl+] detaches without ending anything.
 */
import { waitForAttachRecord } from './attachRecord'
import { readTerminalAttachTransport, type TerminalAttachTransport } from '@/utils/terminalAttachEndpoint'

const DETACH_KEY = 0x1d

/** A WebSocket to the lent terminal, narrowed for tests. */
export interface ScreenConnection {
    send(data: string | Buffer): void
    on(event: 'open' | 'close' | 'error', listener: () => void): void
    on(event: 'message', listener: (data: Buffer, isBinary: boolean) => void): void
    close(): void
}

export interface AttachClaudeDeps {
    readFile(path: string): Promise<string>
    connect(socketPathOrUrl: string, token?: string): ScreenConnection
    terminal: {
        size(): { cols: number; rows: number }
        onResize(listener: () => void): () => void
        setRaw(raw: boolean): void
        onInput(listener: (data: Buffer) => void): () => void
        write(data: Buffer | string): void
    }
    write(text: string): void
    korean: boolean
    recordWaitMs?: number
    pollMs?: number
}

type AttachRecord = { kind: 'pty'; transport: TerminalAttachTransport } | { kind: 'refused'; reason: 'org-endpoint' | 'agent-plan' | 'remote-only' }

function readRecord(text: string): AttachRecord | null {
    try {
        const record = JSON.parse(text) as Record<string, unknown> | null
        if (record?.v !== 1) return null
        if (record.kind === 'refused' && (record.reason === 'org-endpoint' || record.reason === 'agent-plan' || record.reason === 'remote-only')) return { kind: 'refused', reason: record.reason }
        const transport = record.kind === 'claude-pty' ? readTerminalAttachTransport(record, '/pty') : null
        return transport ? { kind: 'pty', transport } : null
    } catch {
        return null
    }
}

export async function attachClaude(session: { sessionId: string; happyHomeDir: string }, deps: AttachClaudeDeps): Promise<number> {
    const text = deps.korean ? {
        opening: 'Claude Code 원래 화면을 여는 중… (Ctrl+] 로 분리)',
        notReady: '원래 화면을 붙이지 못했어요. 대화는 Saycode에 남아 있으니 데스크톱에서 이어가세요.',
        bad: '원래 화면 연결 정보를 읽지 못했어요. 대화는 Saycode에 남아 있으니 데스크톱에서 이어가세요.',
        refused: {
            'org-endpoint': '사내 LLM 엔드포인트로 실행되는 대화라 Claude Code 원래 화면을 쓸 수 없어요(조직 정책). 데스크톱에서 이어가세요.',
            'agent-plan': 'say플랜으로 실행되는 대화라 Claude Code 원래 화면을 쓸 수 없어요. 데스크톱에서 이어가세요.',
            'remote-only': '이 대화는 원격으로만 실행돼요. Claude Code 원래 화면 대신 데스크톱에서 이어가세요.',
        },
        again: '대화는 Saycode에 남아 있어요. 다시 열기: scode resume ',
    } : {
        opening: 'Opening the native Claude Code screen… (Ctrl+] detaches)',
        notReady: 'The native screen could not attach. The conversation stays in Saycode; continue it in the Desktop.',
        bad: 'The attach endpoint could not be read. The conversation stays in Saycode; continue it in the Desktop.',
        refused: {
            'org-endpoint': 'This conversation runs on an organization LLM endpoint, so the native Claude Code screen is not available (organization policy). Continue it in the Desktop.',
            'agent-plan': 'This conversation runs on a say plan, so the native Claude Code screen is not available. Continue it in the Desktop.',
            'remote-only': 'This conversation runs remotely only. Continue it in the Desktop instead of the native Claude Code screen.',
        },
        again: 'The conversation stays in Saycode. Open it again: scode resume ',
    }
    deps.write(`${text.opening}\n`)
    const raw = await waitForAttachRecord(session, deps)
    if (raw === null) { deps.write(`${text.notReady}\n`); return 1 }
    const record = readRecord(raw)
    if (!record) { deps.write(`${text.bad}\n`); return 1 }
    if (record.kind === 'refused') { deps.write(`${text.refused[record.reason]}\n`); return 1 }

    return new Promise((resolve) => {
        const { transport } = record
        const connection = 'token' in transport ? deps.connect(transport.url, transport.token) : deps.connect(transport.socketPath)
        const cleanups: Array<() => void> = []
        let opened = false
        let settled = false
        const finish = (code: number) => {
            if (settled) return
            settled = true
            for (const cleanup of cleanups.splice(0)) cleanup()
            if (opened) deps.terminal.setRaw(false)
            deps.write(`\n${opened ? text.again + session.sessionId : text.notReady}\n`)
            resolve(code)
        }
        const sendSize = () => connection.send(JSON.stringify({ type: 'resize', ...deps.terminal.size() }))
        connection.on('open', () => {
            opened = true
            deps.terminal.setRaw(true)
            sendSize()
            cleanups.push(deps.terminal.onResize(sendSize))
            cleanups.push(deps.terminal.onInput((data) => {
                if (data.includes(DETACH_KEY)) { connection.close(); finish(0); return }
                connection.send(data)
            }))
        })
        connection.on('message', (data, isBinary) => {
            if (isBinary) { deps.terminal.write(data); return }
            try { if ((JSON.parse(data.toString()) as { type?: unknown }).type === 'closed') connection.close() } catch { /* not control */ }
        })
        connection.on('close', () => finish(opened ? 0 : 1))
        connection.on('error', () => finish(opened ? 0 : 1))
    })
}

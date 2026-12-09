/**
 * `scode` — open Claude Code or Codex in its native screen on a Saycode conversation (Saycode Desktop
 * specs/terminal-native-agent T8).
 *
 * The Desktop starts the conversation exactly as a person's new conversation (same login, organization policy,
 * AI account and approvals); scode only asks for it and then attaches the native screen. It never falls back to
 * starting an agent itself: every failure ends here with what to do next.
 */
import type { ScodeAgent, ScodeOutcome, ScodeProgress, ScodeRefusalReason, ScodeTarget } from './brokerClient'
import { buildScodeRequest } from './brokerClient'

export type ScodeArgs = { kind: 'target'; target: ScodeTarget } | { kind: 'help' } | { kind: 'version' } | { kind: 'usage' }

export interface ScodeCommandDeps {
    cwd: string
    env: NodeJS.ProcessEnv
    request(request: object, onProgress: (stage: ScodeProgress) => void): Promise<ScodeOutcome>
    /** Attaches the native screen; resolves to the exit code. */
    attach(session: { sessionId: string; agent: ScodeAgent; happyHomeDir: string }): Promise<number>
    write(text: string): void
    version: string
    signal: AbortSignal
}

export function parseScodeArgs(args: string[]): ScodeArgs {
    const [first, second, ...rest] = args
    if (first === '--help' || first === '-h') return { kind: 'help' }
    if (first === '--version' || first === '-v') return { kind: 'version' }
    if (rest.length > 0) return { kind: 'usage' }
    if (first === undefined || ((first === 'claude' || first === 'codex') && second === undefined)) {
        return { kind: 'target', target: { kind: 'open', agent: (first ?? 'claude') as ScodeAgent } }
    }
    if (first === 'resume' && second && /^[A-Za-z0-9_-]{1,128}$/.test(second)) return { kind: 'target', target: { kind: 'resume', sessionId: second } }
    return { kind: 'usage' }
}

type Messages = { usage: string; progress: Record<ScodeProgress, string>; refused: Record<ScodeRefusalReason, string>; desktopUnavailable: string; notInstalled: string }

const KO: Messages = {
    usage: [
        '사용법:',
        '  scode                 Claude Code 원래 화면으로 이 폴더에서 새 대화',
        '  scode codex           Codex 원래 화면으로 이 폴더에서 새 대화',
        '  scode resume <대화ID>  이 컴퓨터의 대화에 다시 붙기',
        '',
        '대화는 Saycode 데스크톱이 같은 계정·조직 설정·보안 규칙으로 시작하고 Saycode에 남습니다.',
    ].join('\n'),
    progress: {
        'launching': 'Saycode 데스크톱을 여는 중…',
        'waiting-window': 'Saycode 데스크톱 창을 기다리는 중…',
        'waiting-approval': 'Saycode 데스크톱에서 허용을 기다리는 중…',
        'starting': '대화를 시작하는 중…',
    },
    refused: {
        'protocol-version': 'Saycode 앱과 scode의 버전이 맞지 않아요. Saycode 앱을 최신 버전으로 업데이트하세요.',
        'malformed': '요청을 읽지 못했어요. Saycode 앱을 최신 버전으로 업데이트하세요.',
        'not-signed-in': 'Saycode 데스크톱에 로그인한 뒤 다시 실행하세요.',
        'no-work-pc': '이 컴퓨터가 작업PC로 등록돼 있지 않아요. Saycode 데스크톱에서 이 컴퓨터를 작업PC로 등록하세요.',
        'work-pc-offline': '이 컴퓨터의 작업PC 연결이 끊겨 있어요. Saycode 데스크톱에서 연결 상태를 확인하세요.',
        'folder-not-allowed': '이 폴더에서는 대화를 열 수 없어요. 홈 폴더 아래의 프로젝트 폴더에서 실행하세요.',
        'denied': 'Saycode 데스크톱에서 거절했어요.',
        'approval-timeout': 'Saycode 데스크톱에서 허용을 기다리다 시간이 지났어요. 다시 실행하세요.',
        'agent-unavailable': '이 AI를 쓸 수 없어요. Saycode 데스크톱의 내 설정 › AI 도구에서 연결 상태와 조직 정책을 확인하세요.',
        'session-not-found': '그 대화를 찾지 못했어요. 대화 ID를 확인하세요.',
        'session-not-attachable': '이 컴퓨터의 Claude Code·Codex 대화만 다시 열 수 있어요.',
        'start-failed': '대화를 시작하지 못했어요. 잠시 뒤 다시 실행하세요.',
    },
    desktopUnavailable: 'Saycode 데스크톱에 연결하지 못했어요. 앱을 연 뒤 다시 실행하세요.',
    notInstalled: 'scode는 Saycode 데스크톱의 내 설정 › AI 도구에서 설치한 명령으로 실행하세요.',
}

const EN: Messages = {
    usage: [
        'Usage:',
        '  scode                    New conversation here in the native Claude Code screen',
        '  scode codex              New conversation here in the native Codex screen',
        '  scode resume <conv-id>   Attach again to a conversation on this computer',
        '',
        'Saycode Desktop starts the conversation with the same account, organization settings and security rules, and keeps it in Saycode.',
    ].join('\n'),
    progress: {
        'launching': 'Opening Saycode Desktop…',
        'waiting-window': 'Waiting for a Saycode Desktop window…',
        'waiting-approval': 'Waiting for your approval in Saycode Desktop…',
        'starting': 'Starting the conversation…',
    },
    refused: {
        'protocol-version': 'Saycode and scode versions do not match. Update the Saycode app.',
        'malformed': 'The request could not be read. Update the Saycode app.',
        'not-signed-in': 'Sign in to Saycode Desktop, then run it again.',
        'no-work-pc': 'This computer is not registered as a work PC. Register it in Saycode Desktop.',
        'work-pc-offline': 'This computer\'s work PC is disconnected. Check its connection in Saycode Desktop.',
        'folder-not-allowed': 'A conversation cannot be opened in this folder. Run it in a project folder under your home folder.',
        'denied': 'It was denied in Saycode Desktop.',
        'approval-timeout': 'Waiting for approval in Saycode Desktop timed out. Run it again.',
        'agent-unavailable': 'This AI is not available. Check its connection and your organization policy in My settings › AI tools.',
        'session-not-found': 'That conversation was not found. Check the conversation id.',
        'session-not-attachable': 'Only Claude Code and Codex conversations on this computer can be opened again.',
        'start-failed': 'The conversation could not be started. Try again in a moment.',
    },
    desktopUnavailable: 'Could not reach Saycode Desktop. Open the app and run it again.',
    notInstalled: 'Run scode through the command installed from Saycode Desktop (My settings › AI tools).',
}

export async function runScodeCommand(args: string[], deps: ScodeCommandDeps): Promise<number> {
    const text = /^ko/i.test(deps.env.LC_ALL || deps.env.LC_MESSAGES || deps.env.LANG || '') ? KO : EN
    const parsed = parseScodeArgs(args)
    if (parsed.kind === 'help') { deps.write(`${text.usage}\n`); return 0 }
    if (parsed.kind === 'version') { deps.write(`scode ${deps.version}\n`); return 0 }
    if (parsed.kind === 'usage') { deps.write(`${text.usage}\n`); return 2 }

    const request = buildScodeRequest(parsed.target, { cwd: deps.cwd, termProgram: deps.env.TERM_PROGRAM })
    const outcome = await deps.request(request, (stage) => deps.write(`${text.progress[stage]}\n`))
    switch (outcome.kind) {
        case 'ready': return deps.attach({ sessionId: outcome.sessionId, agent: outcome.agent, happyHomeDir: outcome.happyHomeDir })
        case 'refused': deps.write(`${text.refused[outcome.reason]}\n`); return 1
        case 'desktop-unavailable': deps.write(`${text.desktopUnavailable}\n`); return 1
        case 'not-installed': deps.write(`${text.notInstalled}\n`); return 1
        case 'cancelled': return 130
    }
}

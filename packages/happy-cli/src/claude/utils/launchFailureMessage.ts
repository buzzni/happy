import { constants as osConstants } from 'node:os';
import type { SessionTurnFailureReason } from '@slopus/happy-wire';
import { PluginDirArgumentError } from './pluginsFromArgs';

export const PERSONAL_CLAUDE_AUTH_FAILURE = 'CLAUDE_PERSONAL_AUTH_NOT_VERIFIED';
export const ORGANIZATION_CLAUDE_AUTH_FAILURE = 'CLAUDE_ORGANIZATION_AUTH_NOT_VERIFIED';
export const ORG_ENDPOINT_CLAUDE_AUTH_FAILURE = 'CLAUDE_ORG_ENDPOINT_NOT_VERIFIED';
/** The organization account is gone and this message may not run on this PC's own login (Saycode specs/org-revoked-personal-continuation R5). */
export const PERSONAL_CLAUDE_BLOCKED = 'CLAUDE_PERSONAL_BLOCKED';
export const PERSONAL_CLAUDE_BLOCKED_NOTICE = 'The organization Claude account this conversation used is no longer connected here, and personal Claude is not connected on this computer. '
    + 'Connect personal Claude in Saycode, then send again.';

export type ClaudeAuthCheckStage = 'initialize' | 'settings' | 'apply' | 'recheck';
export type ClaudeAuthCheckReason = 'timeout' | 'unsupported' | 'mismatch' | 'policy' | 'control_failed';

/**
 * A sanitized pinned-credential refusal: the message stays the code; only fixed values say where and why.
 * `requestHeld`: the refused request never reached Claude, so sending it again cannot duplicate it.
 */
export class ClaudeAuthNotVerifiedError extends Error {
    constructor(code: string, readonly stage: ClaudeAuthCheckStage, readonly reason: ClaudeAuthCheckReason, readonly requestHeld = false) { super(code); }
}

/**
 * What the user is told when Claude Code exits before its first SDK message (Desktop
 * specs/headless-standalone-server R21). The SDK's error already carries the child's stderr, but that
 * text can hold paths, env values or tokens, so only recognised failures get a specific sentence;
 * anything else gets a generic one that points at the machine's log, where the full error is.
 */
export const CLAUDE_STARTUP_TIMEOUT_NOTICE = 'Claude Code took too long to start on this machine, so the request was not sent. The account was not rejected. '
    + 'Send again; if this repeats, check this project\'s SessionStart hooks.';
/**
 * A root daemon was asked to launch Claude Code with permission prompts skipped and nobody chose how Claude runs as
 * root (aplus-dev-studio specs/root-daemon-claude-mode R4). Thrown before Claude Code starts; Claude Code's own root
 * refusal (its stderr) gets the same notice. Desktop maps the exact notice to `runtimeEvent.claudeRootRefused`.
 */
export const CLAUDE_ROOT_MODE_REQUIRED = 'CLAUDE_ROOT_MODE_REQUIRED';
export const CLAUDE_ROOT_REFUSED_NOTICE = 'Claude Code could not start: it refuses to skip permission prompts as root. '
    + 'Run this machine\'s daemon as a regular user, or run `happy root-mode ask` (approve each command in the app) '
    + 'or `happy root-mode sandbox` (no confirmation, the AI runs as root) on it.';
export const CLAUDE_AUTH_CHECK_TIMEOUT_NOTICE = 'Claude Code did not answer the account check in time, so the request was not sent. The account was not rejected. Send again.';
/** Appended when a held request was refused again on its automatic resend and the session process ends. */
export const ORGANIZATION_CLAUDE_AUTH_RESTART_NOTICE = 'This conversation was stopped on this machine so that the next message restarts it; its history is kept.';
/** Appended when a capacity refusal ends the session process (see isProcessBoundCapacityRefusal). */
export const CAPACITY_RESTART_NOTICE = '이 PC에서 대화 실행을 다시 시작하도록 멈췄습니다. 다음 메시지를 보내면 바뀐 계정 설정으로 다시 시작하며, 대화 기록은 유지됩니다.';

/**
 * Capacity refused the authority this process holds in its environment (the PC's organization assignment, its
 * account or credential generation changed). The same process is refused every time; a new one resolves again.
 */
export function isProcessBoundCapacityRefusal(error: unknown): boolean {
    return error instanceof Error
        && /^CAPACITY_(HTTP_401|HTTP_403|STALE_BINDING|BINDING_FORBIDDEN|GENERATION_CHANGED)$/.test(error.message);
}

/**
 * An organization account check refused a request Claude never received. An administrator's policy is not
 * retried: it refuses again until the administrator changes it.
 */
export function isHeldOrganizationRefusal(error: unknown): error is ClaudeAuthNotVerifiedError {
    return error instanceof ClaudeAuthNotVerifiedError && error.message === ORGANIZATION_CLAUDE_AUTH_FAILURE
        && error.requestHeld && error.reason !== 'policy';
}

export function describeClaudeLaunchFailure(error: unknown): string {
    if (error instanceof ClaudeAuthNotVerifiedError && error.reason === 'timeout') {
        return error.stage === 'initialize' ? CLAUDE_STARTUP_TIMEOUT_NOTICE : CLAUDE_AUTH_CHECK_TIMEOUT_NOTICE;
    }
    const text = error instanceof Error ? error.message : String(error);
    if (text === 'CAPACITY_WAIT_EXPIRED') return '조직 AI 계정의 빈자리를 30분 동안 기다렸습니다. 입력과 첨부를 확인한 뒤 다시 요청하거나 관리자에게 계정 상태를 확인해 주세요.';
    if (text === 'CAPACITY_ACTOR_REQUIRED' || text === 'CAPACITY_INPUT_PROOF_INVALID') return '요청한 사용자를 확인할 수 없어 실행을 멈췄습니다. 앱과 작업PC 실행기를 업데이트한 뒤 다시 요청해 주세요. 원래 입력과 첨부는 대화에 남아 있습니다.';
    // The code tells an administrator which check refused; it is a fixed name, never provider output.
    const capacityCode = /^CAPACITY_[A-Z0-9_]{1,64}$/.test(text) ? ` (${text})` : '';
    if (/^CAPACITY_(DELIVERY_UNKNOWN|PROVIDER_EXIT_UNCONFIRMED|RECOVERY_REQUIRED)$/i.test(text)) return `이전 실행의 전달 또는 종료 상태를 확인할 수 없어 자동 재전송을 멈췄습니다. 원래 입력과 첨부는 유지됩니다. 조직 관리자에게 계정 복구 상태를 확인해 주세요.${capacityCode}`;
    if (/^CAPACITY_DAEMON_(HTTP_404|UNREACHABLE)$/.test(text)) return `이 PC의 작업 실행기가 업데이트를 마치지 못했거나 응답하지 않아 실행을 멈췄습니다. 계정 문제가 아닙니다. 원래 입력과 첨부는 유지되니 잠시 뒤 다시 보내 주세요.${capacityCode}`;
    if (/^CAPACITY_STUDIO_(UNREACHABLE|TIMEOUT)$/.test(text)) return `이 PC에서 Saycode 서버에 연결하지 못해 실행을 멈췄습니다. 계정 문제가 아닙니다. 원래 입력과 첨부는 유지되니 네트워크 연결을 확인한 뒤 다시 보내 주세요.${capacityCode}`;
    if (text.startsWith('CAPACITY_')) return `조직 AI 계정의 사용 권한이나 실행 상태를 확인하지 못해 실행을 멈췄습니다. 원래 입력과 첨부는 유지됩니다. 계정 상태를 확인한 뒤 다시 요청해 주세요.${capacityCode}`;
    if (text === 'SETUP_TOKEN_START_WAIT_EXHAUSTED') return 'No organization Claude account became available after repeated checks. Ask your organization administrator to check the assigned accounts, then send again.';
    if (text === 'SETUP_TOKEN_START_DAEMON_UNREACHABLE') return 'This PC\'s work runner did not answer, so the message was not started. This is not an organization account problem. Send it again in a moment.';
    if (text === 'SETUP_TOKEN_START_EXPIRED') return 'The start check took too long, so the message was not started. This is not an organization account problem. Send it again in a moment.';
    if (/^SETUP_TOKEN_START_STUDIO_(TIMEOUT|UNREACHABLE)$/.test(text)) return 'This PC could not get an answer from the Saycode server, so the message was not started. This is not an organization account problem. Check the network connection, then send again.';
    if (text === 'SETUP_TOKEN_START_STUDIO_FAILED') return 'The Saycode server could not process the start check, so the message was not started. This is not an organization account problem. Send it again in a moment.';
    if (text === 'SETUP_TOKEN_START_UNAVAILABLE') return 'The organization Claude account could not be authorized to start. Ask your organization administrator to check the assigned accounts, then send again.';
    if (text === ORGANIZATION_CLAUDE_AUTH_FAILURE) return 'Organization Claude stopped because the assigned account or policy could not be verified. Check this machine’s CLI and assigned account, then send again.';
    if (text === ORG_ENDPOINT_CLAUDE_AUTH_FAILURE) return 'The organization LLM endpoint could not be verified for this session (a settings file or policy on this machine may point Claude Code elsewhere), so the request was not sent. Check this machine\u2019s Claude settings, then send again.';
    if (text === PERSONAL_CLAUDE_BLOCKED) return PERSONAL_CLAUDE_BLOCKED_NOTICE;
    if (text === PERSONAL_CLAUDE_AUTH_FAILURE) return 'Personal Claude stopped because the selected account or policy could not be verified. Check the account and send again.';
    if (error instanceof PluginDirArgumentError) {
        return `Claude Code could not start: ${text}. Start this session again with a valid --plugin-dir.`;
    }
    const code = (error as { code?: unknown } | null)?.code;
    if (text === CLAUDE_ROOT_MODE_REQUIRED || /cannot be used with root\/sudo privileges/i.test(text)) return CLAUDE_ROOT_REFUSED_NOTICE;
    if (code === 'ENOENT' || /\bENOENT\b/.test(text)) {
        return 'Claude Code could not start: its executable could not be found on this machine. Reinstall happy-cli on it.';
    }
    if (/your account is on hold/i.test(text)) {
        return 'Claude Code stopped: the Claude account this session uses is on hold. '
            + 'Check it at https://claude.ai/restricted, or switch this session to another Claude account, then send again.';
    }
    const signal = /terminated by signal (SIG[A-Z0-9]+)/.exec(text)?.[1] ?? signalOfExitCode(text);
    if (signal) {
        return `Claude Code could not start: it stopped unexpectedly (${signal}). Check this machine's daemon log.`;
    }
    return 'Claude Code could not start on this machine. Check this machine\'s daemon log for details.';
}

/**
 * The closed turn-end reason for a launch failure (Saycode specs/channel-turn-failure-reasons — R2): sign-in when the
 * error says so, a crash only when the provider process itself stopped. A refusal with its own cause (root, a missing
 * executable, an account hold, organization and capacity checks, startup timeouts) is not guessed at and gets none.
 */
export function claudeLaunchFailureReason(error: unknown): SessionTurnFailureReason | undefined {
    if (error instanceof ClaudeAuthNotVerifiedError) return undefined;
    const text = error instanceof Error ? error.message : String(error);
    if (isClaudeAuthenticationFailure({ is_error: true, result: text })) return 'auth_required';
    if ((error as { code?: unknown } | null)?.code === 'ENOENT'
        || /ENOENT|cannot be used with root\/sudo privileges|your account is on hold/i.test(text)) return undefined;
    return /\bprocess (?:terminated by signal|exited with code \d+)/i.test(text) ? 'runtime_crashed' : undefined;
}

/** The SDK reports a child killed by signal N as "exited with code 128+N" (SIGTERM → 143). */
function signalOfExitCode(text: string): string | undefined {
    const code = Number(/exited with code (\d+)/.exec(text)?.[1]);
    if (!(code > 128 && code < 160)) return undefined;
    return Object.entries(osConstants.signals).find(([, number]) => number === code - 128)?.[0];
}

/**
 * Claude Code without a login on this machine still starts, then answers with a synthetic
 * "Not logged in · Please run /login" and an `is_error` result (claude-code 2.1.296). That says neither
 * which machine nor that the daemon's user is the one to sign in (Desktop specs/headless-standalone-server R36).
 */
export const CLAUDE_NOT_SIGNED_IN_NOTICE = 'Claude Code is not signed in on this machine. '
    + 'Sign in as the user that runs this machine\'s daemon (run `claude`, then /login) and send the message again.';

export function claudeNotSignedInNotice(result: { is_error?: unknown; result?: unknown }): string | null {
    return result.is_error === true && typeof result.result === 'string' && /^not logged in\b/i.test(result.result.trim())
        ? CLAUDE_NOT_SIGNED_IN_NOTICE
        : null;
}

/**
 * The stored OAuth token could not be refreshed for this turn. Unlike "Not logged in" a retry often
 * succeeds (concurrent refreshes, a busy keychain), so it is logged for diagnosis, not shown as a logout.
 */
export function isClaudeTokenRefreshFailure(result: { is_error?: unknown; result?: unknown }): boolean {
    return result.is_error === true && typeof result.result === 'string'
        && /oauth session expired and could not be refreshed/i.test(result.result);
}


/** Only a failed provider result is evidence; quoted assistant/tool text never is. */
export function isClaudeAuthenticationFailure(value: { type?: unknown; error?: unknown; is_error?: unknown; result?: unknown; errors?: unknown; subtype?: unknown }): boolean {
    if (value.type === 'assistant' && value.error === 'authentication_failed') return true;
    if (value.is_error !== true) return false;
    const texts = [value.result, ...(Array.isArray(value.errors) ? value.errors : [])];
    return texts.some(text => typeof text === 'string' && (/^not logged in\b/i.test(text.trim())
        || /oauth session expired and could not be refreshed/i.test(text)
        || /^(?:API Error: 401\b|Failed to authenticate\b)/i.test(text.trim())));
}

/** A failed refresh or generic 401 is not proof that the credential generation was revoked. */
export function isClaudeRevokedTokenFailure(value: Parameters<typeof isClaudeAuthenticationFailure>[0] & { message?: unknown }): boolean {
    if (!isClaudeAuthenticationFailure(value)) return false;
    const message = value.message as { content?: unknown } | undefined;
    const content = Array.isArray(message?.content) ? message.content : [];
    const texts = [value.result, ...(Array.isArray(value.errors) ? value.errors : []),
        ...content.flatMap(block => block?.type === 'text' ? [block.text] : [])];
    return texts.some(text => typeof text === 'string' && /\boauth (?:access )?token (?:has been )?revoked\b/i.test(text));
}

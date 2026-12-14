import { describe, expect, it } from 'vitest';
import { ClaudeAuthNotVerifiedError, CLAUDE_NOT_SIGNED_IN_NOTICE, CLAUDE_ROOT_MODE_REQUIRED, CLAUDE_ROOT_REFUSED_NOTICE, ORGANIZATION_CLAUDE_AUTH_FAILURE, claudeLaunchFailureReason, isClaudeRevokedTokenFailure, isClaudeAuthenticationFailure, claudeNotSignedInNotice, describeClaudeLaunchFailure, isClaudeTokenRefreshFailure } from './launchFailureMessage';
import { pluginsFromArgs } from './pluginsFromArgs';

// Desktop specs/headless-standalone-server R21: the user sees why Claude Code did not start, but
// never raw stderr — it can carry paths, env values or tokens.
describe('describeClaudeLaunchFailure', () => {
    it('explains a refused personal credential without treating it as a general startup failure', () => {
        expect(describeClaudeLaunchFailure(new Error('CLAUDE_PERSONAL_AUTH_NOT_VERIFIED'))).toMatch(/Personal Claude stopped.*account or policy/);
    });

    it('reports a capacity check Studio refused before its handler as an organization account problem, not a machine failure', () => {
        // The daemon names such a refusal CAPACITY_HTTP_<status> (aplus #5930: the global auth gate answered 401).
        const text = describeClaudeLaunchFailure(new Error('CAPACITY_HTTP_401'));
        expect(text).toMatch(/조직 AI 계정/);
        expect(text).not.toMatch(/could not start on this machine/);
    });

    it('names which capacity check refused the input, so an administrator can tell the causes apart', () => {
        // walter-gpu 2026-11-09: UNAVAILABLE, ASSIGNMENT_CHANGED and NOT_FOUND all read as one sentence.
        expect(describeClaudeLaunchFailure(new Error('CAPACITY_NOT_FOUND'))).toMatch(/조직 AI 계정.*\(CAPACITY_NOT_FOUND\)/);
        expect(describeClaudeLaunchFailure(new Error('CAPACITY_DELIVERY_UNKNOWN'))).toMatch(/\(CAPACITY_DELIVERY_UNKNOWN\)/);
    });

    it('tells a daemon still finishing an update apart from an account problem', () => {
        for (const code of ['CAPACITY_DAEMON_HTTP_404', 'CAPACITY_DAEMON_UNREACHABLE']) {
            const text = describeClaudeLaunchFailure(new Error(code));
            expect(text).toMatch(/실행기/);
            expect(text).toMatch(/계정 문제가 아닙니다/);
            expect(text).not.toMatch(/계정 상태를 확인한 뒤/);
            expect(text).toContain(`(${code})`);
        }
    });

    it('tells this PC failing to reach Saycode apart from an account problem', () => {
        // ryan 2026-11-17: a dropped connection from the wshop PC read as an organization account problem.
        for (const code of ['CAPACITY_STUDIO_UNREACHABLE', 'CAPACITY_STUDIO_TIMEOUT']) {
            const text = describeClaudeLaunchFailure(new Error(code));
            expect(text).toMatch(/Saycode 서버에 연결하지 못해/);
            expect(text).toMatch(/계정 문제가 아닙니다/);
            expect(text).not.toMatch(/계정 상태를 확인한 뒤/);
            expect(text).toContain(`(${code})`);
        }
    });

    it('explains a refused organization credential without asking for a personal login', () => {
        const text = describeClaudeLaunchFailure(new Error('CLAUDE_ORGANIZATION_AUTH_NOT_VERIFIED'));
        expect(text).toMatch(/Organization Claude stopped.*assigned account or policy/);
        expect(text).not.toMatch(/Personal|\/login|token=/);
    });

    it('says a slow start or check is not an account refusal, and points a slow start at startup hooks', () => {
        for (const code of ['CLAUDE_ORGANIZATION_AUTH_NOT_VERIFIED', 'CLAUDE_PERSONAL_AUTH_NOT_VERIFIED']) {
            const startup = describeClaudeLaunchFailure(new ClaudeAuthNotVerifiedError(code, 'initialize', 'timeout'));
            expect(startup).toMatch(/took too long to start.*SessionStart/);
            expect(startup).not.toMatch(/account or policy could not be verified/);
            const check = describeClaudeLaunchFailure(new ClaudeAuthNotVerifiedError(code, 'recheck', 'timeout'));
            expect(check).toMatch(/did not answer the account check in time/);
            expect(check).not.toMatch(/account or policy could not be verified/);
        }
    });

    it('keeps the account or policy sentence for every refusal that is not a timeout', () => {
        expect(describeClaudeLaunchFailure(new ClaudeAuthNotVerifiedError('CLAUDE_ORGANIZATION_AUTH_NOT_VERIFIED', 'recheck', 'policy'))).toMatch(/Organization Claude stopped.*assigned account or policy/);
        expect(describeClaudeLaunchFailure(new ClaudeAuthNotVerifiedError('CLAUDE_PERSONAL_AUTH_NOT_VERIFIED', 'initialize', 'unsupported'))).toMatch(/Personal Claude stopped.*account or policy/);
    });

    it('names the root refusal and what to do', () => {
        const message = describeClaudeLaunchFailure(new Error('Claude Code process exited with code 1. stderr: --dangerously-skip-permissions cannot be used with root/sudo privileges for security reasons'));
        expect(message).toBe(CLAUDE_ROOT_REFUSED_NOTICE);
        expect(message).toMatch(/regular user/);
        expect(message).toMatch(/happy root-mode ask/);
        expect(message).toMatch(/happy root-mode sandbox/);
    });

    // aplus-dev-studio specs/root-daemon-claude-mode R4·R5: refused before Claude Code starts, so no stderr to match.
    it('names the root refusal the daemon makes before launching Claude Code', () => {
        expect(describeClaudeLaunchFailure(new Error(CLAUDE_ROOT_MODE_REQUIRED))).toBe(CLAUDE_ROOT_REFUSED_NOTICE);
        expect(claudeLaunchFailureReason(new Error(CLAUDE_ROOT_MODE_REQUIRED))).toBeUndefined();
    });

    it('names a missing executable and a crash by signal', () => {
        expect(describeClaudeLaunchFailure(Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT' }))).toMatch(/not installed|could not be found/);
        expect(describeClaudeLaunchFailure(new Error('Claude Code process terminated by signal SIGABRT. stderr: ASSERTION FAILED: MemoryExhaustion'))).toMatch(/stopped unexpectedly \(SIGABRT\)/);
    });

    // The SDK reports a signalled child as "exited with code 128+N", not "terminated by signal"
    // (2026-11-06: a stray `pkill` SIGTERMed idle Claude children and users saw only the generic text).
    it('names the signal behind a 128+N exit code in the format Desktop already recognises', () => {
        expect(describeClaudeLaunchFailure(new Error('Claude Code process exited with code 143')))
            .toBe('Claude Code could not start: it stopped unexpectedly (SIGTERM). Check this machine\'s daemon log.');
        expect(describeClaudeLaunchFailure(new Error('Claude Code process exited with code 137'))).toMatch(/\(SIGKILL\)/);
        expect(describeClaudeLaunchFailure(new Error('Claude Code process exited with code 1'))).toMatch(/could not start on this machine/);
        expect(describeClaudeLaunchFailure(new Error('Claude Code process exited with code 200'))).toMatch(/could not start on this machine/);
    });

    it('says the account is on hold instead of a generic startup failure', () => {
        const message = describeClaudeLaunchFailure(new Error('Claude Code returned an error result: Your account is on hold and can\'t use Claude Code. View details or appeal: https://claude.ai/restricted'));
        expect(message).toMatch(/on hold/);
        expect(message).toContain('https://claude.ai/restricted');
        expect(message).not.toMatch(/could not start/);
    });

    it('names a malformed --plugin-dir and what to do (specs/cli-plugin-dir-and-env-scrub R5-a)', () => {
        let error: unknown;
        try { pluginsFromArgs(['--plugin-dir'], '/session'); } catch (caught) { error = caught; }
        expect(describeClaudeLaunchFailure(error)).toBe(
            'Claude Code could not start: --plugin-dir requires a path. Start this session again with a valid --plugin-dir.');
        // Only the argument's own error: the same words from elsewhere stay generic.
        expect(describeClaudeLaunchFailure(new Error('--plugin-dir requires a path'))).toMatch(/daemon log/);
    });

    it('falls back to a generic message and never echoes unknown stderr', () => {
        const message = describeClaudeLaunchFailure(new Error('Claude Code process exited with code 1. stderr: token=sk-ant-secret-value at /home/me/.claude'));
        expect(message).not.toMatch(/sk-ant|\/home\/me/);
        expect(message).toMatch(/could not start/);
        expect(describeClaudeLaunchFailure('weird')).toMatch(/could not start/);
    });
});

describe('claudeNotSignedInNotice', () => {
    it('explains a missing Claude login only for Claude Code\'s own failed answer', () => {
        expect(claudeNotSignedInNotice({ is_error: true, result: 'Not logged in · Please run /login' })).toBe(CLAUDE_NOT_SIGNED_IN_NOTICE);
        expect(claudeNotSignedInNotice({ is_error: false, result: 'Not logged in · Please run /login' })).toBeNull();
        expect(claudeNotSignedInNotice({ is_error: true, result: 'Failed to authenticate. API Error: 401' })).toBeNull();
        expect(claudeNotSignedInNotice({ is_error: true })).toBeNull();
    });
});

// aplus-dev-studio specs/machine-session-readiness-hardening D2: a failed refresh is not a logout and
// must be findable in the session log.
describe('isClaudeTokenRefreshFailure', () => {
    it('recognises the failed OAuth refresh result', () => {
        expect(isClaudeTokenRefreshFailure({ is_error: true, result: 'Failed to authenticate: OAuth session expired and could not be refreshed' })).toBe(true);
    });
    it('ignores a successful result, a logout and other errors', () => {
        expect(isClaudeTokenRefreshFailure({ is_error: false, result: 'OAuth session expired and could not be refreshed' })).toBe(false);
        expect(isClaudeTokenRefreshFailure({ is_error: true, result: 'Not logged in · Please run /login' })).toBe(false);
        expect(isClaudeTokenRefreshFailure({ is_error: true, result: 'API Error: 401 authentication_error' })).toBe(false);
    });
});


 it('classifies provider authentication refusals without trusting normal output or arbitrary failures', () => {
  expect(isClaudeAuthenticationFailure({type:'assistant',error:'authentication_failed'})).toBe(true);
  expect(isClaudeAuthenticationFailure({is_error:true,errors:['API Error: 401 token expired']})).toBe(true);
  expect(isClaudeAuthenticationFailure({is_error:true,result:'Failed to authenticate. API Error: 401'})).toBe(true);
  expect(isClaudeAuthenticationFailure({is_error:false,result:'API Error: 401 example'})).toBe(false);
  expect(isClaudeAuthenticationFailure({is_error:true,result:'Tool failed: permission denied'})).toBe(false);
 });

it('requires explicit provider token revocation before permanently excluding an account', () => {
 expect(isClaudeRevokedTokenFailure({ is_error: true, result: 'Failed to authenticate: OAuth token revoked. Please log in again or contact your administrator.' })).toBe(true);
 expect(isClaudeRevokedTokenFailure({ type: 'assistant', error: 'authentication_failed', message: { content: [{ type: 'text', text: 'Failed to authenticate: OAuth token revoked.' }] } })).toBe(true);
 expect(isClaudeRevokedTokenFailure({ type: 'assistant', error: 'authentication_failed' })).toBe(false);
 expect(isClaudeRevokedTokenFailure({ is_error: true, result: 'Failed to authenticate: OAuth session expired and could not be refreshed' })).toBe(false);
 expect(isClaudeRevokedTokenFailure({ is_error: true, result: 'API Error: 401 token expired' })).toBe(false);
 expect(isClaudeRevokedTokenFailure({ is_error: false, result: 'Failed to authenticate: OAuth token revoked.' })).toBe(false);
 // Saycode specs/org-auth-failure-account-switch — the wording a member actually saw (2026-10-29).
 expect(isClaudeRevokedTokenFailure({ type: 'assistant', error: 'authentication_failed', message: { content: [{ type: 'text', text: 'Failed to authenticate. API Error: 401 OAuth access token has been revoked.' }] } })).toBe(true);
 expect(isClaudeRevokedTokenFailure({ is_error: true, result: 'Failed to authenticate. API Error: 401 OAuth access token is invalid.' })).toBe(false);
});

it('explains unavailable organization start admission without suggesting personal authentication', () => {
    expect(describeClaudeLaunchFailure(new Error('SETUP_TOKEN_START_WAIT_EXHAUSTED'))).toContain('organization administrator');
    expect(describeClaudeLaunchFailure(new Error('SETUP_TOKEN_START_UNAVAILABLE'))).toContain('organization');
});

it('tells a start check nobody answered apart from an account problem', () => {
    // ryan 2026-12-02: a busy PC's runner missed the start check, and the notice sent the member to their administrator.
    expect(describeClaudeLaunchFailure(new Error('SETUP_TOKEN_START_DAEMON_UNREACHABLE'))).toMatch(/work runner/);
    for (const code of ['SETUP_TOKEN_START_STUDIO_TIMEOUT', 'SETUP_TOKEN_START_STUDIO_UNREACHABLE']) {
        expect(describeClaudeLaunchFailure(new Error(code))).toMatch(/Saycode server/);
    }
    // A permit that arrives after its 15 s window is dropped as expired: the check was slow, not refused.
    expect(describeClaudeLaunchFailure(new Error('SETUP_TOKEN_START_EXPIRED'))).toMatch(/took too long/);
    // Saycode #saycode-chat-issue 2026-12-04: Studio failed to process the check, which is not a refusal either.
    expect(describeClaudeLaunchFailure(new Error('SETUP_TOKEN_START_STUDIO_FAILED'))).toMatch(/Saycode server/);
    for (const code of ['SETUP_TOKEN_START_DAEMON_UNREACHABLE', 'SETUP_TOKEN_START_STUDIO_TIMEOUT', 'SETUP_TOKEN_START_STUDIO_UNREACHABLE', 'SETUP_TOKEN_START_STUDIO_FAILED', 'SETUP_TOKEN_START_EXPIRED']) {
        const text = describeClaudeLaunchFailure(new Error(code));
        expect(text).toMatch(/not an organization account problem/);
        expect(text).not.toMatch(/administrator/);
    }
});

// Saycode specs/channel-turn-failure-reasons — R2: only a provider that stopped on its own is a crash.
describe('claudeLaunchFailureReason', () => {
    it('calls a provider killed by a signal or exiting on its own a crash', () => {
        expect(claudeLaunchFailureReason(new Error('Claude Code process terminated by signal SIGKILL'))).toBe('runtime_crashed');
        expect(claudeLaunchFailureReason(new Error('Claude Code process exited with code 137'))).toBe('runtime_crashed');
        expect(claudeLaunchFailureReason(new Error('Claude Code process exited with code 1'))).toBe('runtime_crashed');
    });

    it('names a sign-in failure as such', () => {
        expect(claudeLaunchFailureReason(new Error('Failed to authenticate. API Error: 401 OAuth access token has been revoked.'))).toBe('auth_required');
    });

    it('guesses nothing for a refusal that has its own cause', () => {
        for (const error of [
            new Error('Claude Code process exited with code 1. stderr: --dangerously-skip-permissions cannot be used with root/sudo privileges for security reasons'),
            Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT' }),
            new Error('Claude Code process exited with code 1. stderr: Your account is on hold'),
            new Error('CAPACITY_WAIT_EXPIRED'),
            new Error('SETUP_TOKEN_START_UNAVAILABLE'),
            new Error(ORGANIZATION_CLAUDE_AUTH_FAILURE),
            new ClaudeAuthNotVerifiedError(ORGANIZATION_CLAUDE_AUTH_FAILURE, 'initialize', 'timeout', true),
        ]) expect(claudeLaunchFailureReason(error), String(error.message)).toBeUndefined();
    });
});

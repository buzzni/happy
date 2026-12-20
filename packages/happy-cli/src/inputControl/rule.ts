/**
 * This session's organization input control rule (aplus-dev-studio-desktop specs/org-input-control R13·R15·R17).
 *
 * Studio sends `inputControl` on `/api/me/mcp-config` only for an account under input control; no field means
 * unrestricted. The session process asks that endpoint at start and every turn, so the rule is kept here for
 * the process and read wherever a person's message is about to reach the model. A lost or unreadable answer
 * keeps the last rule; the last rule is also kept on disk per account, so a session that starts while Studio is
 * unreachable keeps it. One that never received a rule runs unrestricted, as a lost connection does not stop
 * work (the organization integration rule's decision, ADR-083), and says so once as `unknown`.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describeInputControlMatches, findInputControlMatches, parseInputControlPolicy, type InputControlPolicy } from '@slopus/happy-wire';
import { configuration } from '@/configuration';
import { accountKeyOf, keptRuleKey, type ControlContext } from '@/orgControl/keptScope';
import { logger } from '@/ui/logger';

export type InputControlPolicyOutcome = { kind: 'response'; body: Record<string, unknown> } | { kind: 'failed' };

/** `known`: a rule (or none) was received for the account, or `unknown` was already said for it. */
type State = { account: string; key: string; rule: InputControlPolicy | null; known: boolean };

let state: State | null = null;

export function currentInputControlRule(): InputControlPolicy | null {
    return state?.rule ?? null;
}

/**
 * The sentence a refused message gets (R9), or null when it may reach the model. Only the person's text is
 * judged; what it found is named masked (R12) and the text itself goes nowhere else, logs included. Without
 * a rule nothing is scanned (R17).
 */
export function inputControlRefusal(text: string): string | null {
    const rule = state?.rule;
    if (!rule) return null;
    const matches = findInputControlMatches(text, rule);
    if (!matches.length) return null;
    logger.debug(`[input-control] Refused a message: ${[...new Set(matches.map((match) => match.kind))].join(',')}`);
    return `조직 보안 정책(입력 통제)으로 이 메시지를 AI에 보내지 않았어요. 찾은 항목: ${describeInputControlMatches(text, matches)}. 해당 내용을 지우고 다시 보내 주세요.`;
}

/** `undefined` when the field is unreadable: the caller keeps what it had. */
function parse(body: Record<string, unknown>): InputControlPolicy | null | undefined {
    const field = body.inputControl;
    if (field === undefined) return null;
    return parseInputControlPolicy(field);
}

function fileFor(dir: string, accountKey: string): string {
    return join(dir, `${accountKey}.json`);
}

function readKept(dir: string, accountKey: string): InputControlPolicy | null {
    try {
        return parse({ inputControl: JSON.parse(readFileSync(fileFor(dir, accountKey), 'utf8')) }) ?? null;
    } catch {
        return null;
    }
}

function keep(dir: string, accountKey: string, rule: InputControlPolicy | null): void {
    try {
        if (!rule) {
            rmSync(fileFor(dir, accountKey), { force: true });
            return;
        }
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        writeFileSync(fileFor(dir, accountKey), JSON.stringify(rule), { mode: 0o600 });
    } catch {
        // The rule in memory still applies; only the next offline start loses it.
    }
}

/** One mcp-config answer (or its failure) for the account `token` belongs to, in the conversation `context` names. */
export function recordInputControlPolicy(token: string, outcome: InputControlPolicyOutcome, dir: string, context: ControlContext = {}): void {
    const account = accountKeyOf(token);
    /** The account file to keep the last restriction in, when Studio named the organization. */
    let scoped: string | null = null;
    // A lost answer keeps what this process already follows (aplus-dev-studio-desktop specs/org-control-org-scope R14).
    if (outcome.kind !== 'failed' || state?.account !== account) {
        const kept = keptRuleKey(token, outcome, dir, context);
        scoped = kept.scoped ? kept.accountKey : null;
        if (state?.key !== kept.key) {
            const rule = readKept(dir, kept.key);
            state = { account, key: kept.key, rule, known: rule !== null };
        }
    }
    if (!state) return;
    const next = outcome.kind === 'failed' ? undefined : parse(outcome.body);
    if (next === undefined) {
        if (!state.known) {
            state.known = true;
            logger.debug('[input-control] unknown: no rule received yet, messages are not checked');
        }
        return;
    }
    const changed = JSON.stringify(next) !== JSON.stringify(state.rule);
    state.rule = next;
    state.known = true;
    if (!changed) return;
    keep(dir, state.key, next);
    // The account file keeps the last restriction of any organization for a conversation never seen (keptScope).
    if (scoped && next) keep(dir, scoped, next);
}

/** Beside the requirements state: the root the daemon names for every spawn, else this process's home. */
export function defaultInputControlPolicyDir(env: NodeJS.ProcessEnv = process.env): string {
    const daemonHome = env.HAPPY_LESSON_DAEMON_HOME?.trim();
    return join(daemonHome ? resolve(daemonHome) : configuration.happyHomeDir, 'input-control-policy');
}

export function resetInputControlPolicyForTest(): void {
    state = null;
}

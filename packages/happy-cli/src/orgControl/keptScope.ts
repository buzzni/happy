/**
 * Where the last organization control rule is kept on disk (aplus-dev-studio-desktop specs/org-control-org-scope R14).
 *
 * Studio judges integration and input control by the conversation's organization, and says which one with
 * `controlScope` for an account under control. The last rule is then kept per account and organization, and a project
 * is remembered with its organization (projects are few; sessions are not), so a session of that project that starts
 * while Studio is unreachable finds the same organization's rule. A conversation never seen this way (a new personal
 * Chat) starts offline from the account file, which keeps the last restriction of any organization — stricter than
 * needed at worst, never unchecked. An answer without `controlScope` (an earlier Studio, or an account under no
 * control) keeps one rule per account as before.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** The conversation a session belongs to, as this process knows it. */
export type ControlContext = { projectId?: string; sessionId?: string };

function hash(value: string): string {
    return createHash('sha256').update(value).digest('hex').slice(0, 24);
}

/** The account a token belongs to, as the kept files name it. */
export function accountKeyOf(token: string): string {
    return hash(token);
}

/** The organization an answer's rules belong to: `null` = a conversation with none, `undefined` = not said. */
function readControlScope(body: Record<string, unknown>): string | null | undefined {
    const scope = body.controlScope;
    if (!scope || typeof scope !== 'object') return undefined;
    const companyId = (scope as Record<string, unknown>).companyId;
    if (companyId === null) return null;
    return typeof companyId === 'string' && companyId ? companyId : undefined;
}

function conversationOf(context: ControlContext): string | null {
    return context.projectId ? `project:${context.projectId}` : null;
}

/** Notes this process already wrote, so a turn does not rewrite an unchanged one. */
const noted = new Map<string, string | null>();

/** Which file an answer reads and keeps: `scoped` when Studio named the organization, beside the account file. */
export type KeptRuleKey = { key: string; accountKey: string; scoped: boolean };

function scopedKey(accountKey: string, companyId: string | null): string {
    return `${accountKey}-${hash(`scope:${companyId ?? ''}`)}`;
}

function conversationFile(dir: string, accountKey: string, conversation: string): string {
    return join(dir, 'conversations', `${hash(`${accountKey}|${conversation}`)}.json`);
}

/**
 * The file key for this answer (or its failure). A response with `controlScope` also remembers the project's
 * organization; a failure looks it up. Writing that note never throws — only the next offline start loses it.
 */
export function keptRuleKey(
    token: string,
    outcome: { kind: 'response'; body: Record<string, unknown> } | { kind: 'failed' },
    dir: string,
    context: ControlContext,
): KeptRuleKey {
    const accountKey = accountKeyOf(token);
    const account = { key: accountKey, accountKey, scoped: false };
    const conversation = conversationOf(context);
    if (outcome.kind === 'response') {
        const companyId = readControlScope(outcome.body);
        if (companyId === undefined) return account;
        if (conversation) {
            const file = conversationFile(dir, accountKey, conversation);
            if (!noted.has(file) || noted.get(file) !== companyId) {
                try {
                    mkdirSync(join(dir, 'conversations'), { recursive: true, mode: 0o700 });
                    writeFileSync(file, JSON.stringify({ companyId }), { mode: 0o600 });
                    noted.set(file, companyId);
                } catch {
                    // The rule in memory still applies.
                }
            }
        }
        return { key: scopedKey(accountKey, companyId), accountKey, scoped: true };
    }
    if (!conversation) return account;
    try {
        const { companyId } = JSON.parse(readFileSync(conversationFile(dir, accountKey, conversation), 'utf8')) as { companyId?: unknown };
        return companyId === null || typeof companyId === 'string' ? { key: scopedKey(accountKey, companyId), accountKey, scoped: true } : account;
    } catch {
        return account;
    }
}

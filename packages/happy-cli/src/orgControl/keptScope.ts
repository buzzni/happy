/**
 * Where the last organization control rule is kept on disk (aplus-dev-studio-desktop specs/org-control-org-scope R14).
 *
 * Studio judges integration and input control by the conversation's organization, and says which one with
 * `controlScope` for an account under control. The last rule is then kept per account and organization, and the
 * conversation (its project, else its session) is remembered with its organization, so a session that starts while
 * Studio is unreachable finds the same organization's rule. An answer without `controlScope` — an earlier Studio, or an
 * account under no control — keeps one rule per account as before, and so does a conversation never seen.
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
    if (context.projectId) return `project:${context.projectId}`;
    if (context.sessionId) return `session:${context.sessionId}`;
    return null;
}

function scopedKey(accountKey: string, companyId: string | null): string {
    return `${accountKey}-${hash(`scope:${companyId ?? ''}`)}`;
}

function conversationFile(dir: string, accountKey: string, conversation: string): string {
    return join(dir, 'conversations', `${hash(`${accountKey}|${conversation}`)}.json`);
}

/**
 * The file key for this answer (or its failure). A response with `controlScope` also remembers the conversation's
 * organization; a failure looks it up. Writing that note never throws — only the next offline start loses it.
 */
export function keptRuleKey(
    token: string,
    outcome: { kind: 'response'; body: Record<string, unknown> } | { kind: 'failed' },
    dir: string,
    context: ControlContext,
): string {
    const accountKey = accountKeyOf(token);
    const conversation = conversationOf(context);
    if (outcome.kind === 'response') {
        const companyId = readControlScope(outcome.body);
        if (companyId === undefined) return accountKey;
        if (conversation) {
            try {
                mkdirSync(join(dir, 'conversations'), { recursive: true, mode: 0o700 });
                writeFileSync(conversationFile(dir, accountKey, conversation), JSON.stringify({ companyId }), { mode: 0o600 });
            } catch {
                // The rule in memory still applies.
            }
        }
        return scopedKey(accountKey, companyId);
    }
    if (!conversation) return accountKey;
    try {
        const { companyId } = JSON.parse(readFileSync(conversationFile(dir, accountKey, conversation), 'utf8')) as { companyId?: unknown };
        return companyId === null || typeof companyId === 'string' ? scopedKey(accountKey, companyId) : accountKey;
    } catch {
        return accountKey;
    }
}

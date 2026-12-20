/**
 * Reports which plugins and MCP servers this session's agent uses on this machine
 * (aplus-dev-studio-desktop specs/org-integration-control R14·R22·R29).
 *
 * Studio asks with `integrationReport` on `/api/me/mcp-config`, only for an account in an organization. A
 * report carries identifiers only — keys from `identity.ts` and the names people gave them — never
 * arguments, env or headers. It is sent in the background, nothing waits for it, and only when the list
 * changed since this account last reported it from this machine; a failed report is tried again next time.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BlockedIntegration } from './claudeFilter';

export type ReportedIntegration = Pick<BlockedIntegration, 'kind' | 'name' | 'key'>;
/**
 * `token` names the account the list belongs to, unless Studio's ticket names the `member` it resolved for this PC;
 * `bearer` authenticates the report (Studio's ticket when it sent one).
 */
type ReportTarget = { url: string; token: string; member: string | null; bearer: string; machineId: string };
type Send = (url: string, init: RequestInit) => Promise<Response>;

let target: ReportTarget | null = null;
const reported = new Map<string, string>();

export function integrationReportRequested(): boolean {
    return target !== null;
}

/**
 * Called with every mcp-config answer: the ask lasts until an answer without it. On an organization's work PC the
 * session's token is the company account's, so Studio hands a ticket naming the member it resolved for this PC.
 */
export function noteIntegrationReportRequest(body: Record<string, unknown>, from: { configUrl: string; token: string; machineId: string }): void {
    if (body.integrationReport !== true) {
        target = null;
        return;
    }
    try {
        const ticket = typeof body.integrationReportTicket === 'string' && body.integrationReportTicket ? body.integrationReportTicket : null;
        target = {
            url: new URL('/api/me/integration-inventory', from.configUrl).toString(),
            token: from.token,
            member: ticket ? ticketMember(ticket) : null,
            bearer: ticket ?? from.token,
            machineId: from.machineId,
        };
    } catch {
        target = null;
    }
}

/**
 * The member a ticket (`irt1.<base64url claims>.<signature>`) names. Read without verifying: it only keys what was
 * already reported, since Studio keeps one report per member, PC and agent; Studio checks the ticket itself.
 */
function ticketMember(ticket: string): string | null {
    const [prefix, encoded, signature, ...rest] = ticket.split('.');
    if (prefix !== 'irt1' || !encoded || !signature || rest.length > 0) return null;
    try {
        const member = (JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as { u?: unknown } | null)?.u;
        return typeof member === 'string' && member ? member : null;
    } catch {
        return null;
    }
}

function stateFile(dir: string, report: ReportTarget, agent: string): string {
    // A work PC's company token stays the same when its member changes; the new member still needs a report.
    const owner = createHash('sha256').update(`${report.member ?? report.token}\0${report.machineId}\0${agent}`).digest('hex').slice(0, 24);
    return join(dir, `${owner}.reported`);
}

export async function reportIntegrations(
    agent: 'claude' | 'codex',
    integrations: readonly ReportedIntegration[],
    options: { dir: string; send?: Send },
): Promise<void> {
    const report = target;
    if (!report) return;
    const items = [...integrations]
        .sort((a, b) => a.key.localeCompare(b.key))
        .map((item) => ({ key: item.key, kind: item.kind, label: item.name.slice(0, 120), agent }));
    const digest = createHash('sha256').update(JSON.stringify(items)).digest('hex');
    const file = stateFile(options.dir, report, agent);
    let last = reported.get(file);
    if (last === undefined) {
        try { last = readFileSync(file, 'utf8'); } catch { last = ''; }
        reported.set(file, last);
    }
    if (last === digest) return;
    try {
        const response = await (options.send ?? fetch)(report.url, {
            method: 'POST',
            headers: { Authorization: `Bearer ${report.bearer}`, 'X-Aplus-Machine-Id': report.machineId, 'Content-Type': 'application/json' },
            body: JSON.stringify({ agent, items }),
            redirect: 'error',
            signal: AbortSignal.timeout(5000),
        });
        if (!response.ok) return;
        reported.set(file, digest);
        mkdirSync(options.dir, { recursive: true, mode: 0o700 });
        writeFileSync(file, digest, { mode: 0o600 });
    } catch {
        // Offline or refused: the next launch reports the same list again.
    }
}

export function resetIntegrationReportForTest(): void {
    target = null;
    reported.clear();
}

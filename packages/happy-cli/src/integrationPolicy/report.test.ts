/**
 * aplus-dev-studio-desktop specs/org-integration-control R14·R22·R29 — when Studio asks (an account in an organization),
 * the session reports which plugins and MCP servers one agent uses here: identifiers only, in the background,
 * and only when the list changed since the last report from this account on this machine.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { noteIntegrationReportRequest, reportIntegrations, resetIntegrationReportForTest } from './report';

let dir: string;
let sent: Array<{ url: string; init: RequestInit }>;
const send = vi.fn(async (url: string, init: RequestInit) => { sent.push({ url, init }); return new Response(null, { status: 204 }); });

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'integration-report-'));
    sent = [];
    send.mockClear();
    resetIntegrationReportForTest();
});

const items = [
    { kind: 'plugin' as const, name: 'figma@official', key: 'plugin:figma@official' },
    { kind: 'mcp' as const, name: 'docs', key: 'mcp:cmd:npx @upstash/context7-mcp' },
];
const target = { configUrl: 'https://saycode.ai/api/me/mcp-config?project_id=p1', token: 'token-a', machineId: 'pc-1' };

describe('reportIntegrations', () => {
    it('reports nothing unless Studio asked this account (R24)', async () => {
        noteIntegrationReportRequest({ mcpServers: {} }, target);
        await reportIntegrations('claude', items, { dir, send });

        expect(send).not.toHaveBeenCalled();
    });

    it('sends the identifiers to Studio for this machine', async () => {
        noteIntegrationReportRequest({ integrationReport: true }, target);
        await reportIntegrations('claude', items, { dir, send });

        expect(sent).toHaveLength(1);
        expect(sent[0].url).toBe('https://saycode.ai/api/me/integration-inventory');
        expect(sent[0].init.headers).toMatchObject({ Authorization: 'Bearer token-a', 'X-Aplus-Machine-Id': 'pc-1' });
        expect(JSON.parse(String(sent[0].init.body))).toEqual({
            agent: 'claude',
            items: [
                { key: 'mcp:cmd:npx @upstash/context7-mcp', kind: 'mcp', label: 'docs', agent: 'claude' },
                { key: 'plugin:figma@official', kind: 'plugin', label: 'figma@official', agent: 'claude' },
            ],
        });
    });

    it('reports with the ticket Studio handed this session, since a work PC token names no member', async () => {
        noteIntegrationReportRequest({ integrationReport: true, integrationReportTicket: 'irt1.first' }, target);
        await reportIntegrations('claude', items, { dir, send });
        expect(sent[0].init.headers).toMatchObject({ Authorization: 'Bearer irt1.first', 'X-Aplus-Machine-Id': 'pc-1' });

        // Each answer carries a fresh ticket: the list is still the same account's, so it is not sent again.
        resetIntegrationReportForTest();
        noteIntegrationReportRequest({ integrationReport: true, integrationReportTicket: 'irt1.second' }, target);
        await reportIntegrations('claude', items, { dir, send });
        expect(send).toHaveBeenCalledTimes(1);

        noteIntegrationReportRequest({ integrationReport: true, integrationReportTicket: 42 }, target);
        await reportIntegrations('claude', items.slice(0, 1), { dir, send });
        expect(sent[1].init.headers).toMatchObject({ Authorization: 'Bearer token-a' });
    });

    it('reports the same list again when the work PC ticket names another member', async () => {
        // Studio's ticket shape: `irt1.<base64url claims>.<signature>`; only the member `u` matters here.
        const ticket = (u: string, exp: number) => `irt1.${Buffer.from(JSON.stringify({ v: 1, u, m: 'pc-1', exp })).toString('base64url')}.sig-${exp}`;
        noteIntegrationReportRequest({ integrationReport: true, integrationReportTicket: ticket('member-a', 1) }, target);
        await reportIntegrations('claude', items, { dir, send });

        // A fresh ticket for the same member: Studio already has this list for them.
        resetIntegrationReportForTest();
        noteIntegrationReportRequest({ integrationReport: true, integrationReportTicket: ticket('member-a', 2) }, target);
        await reportIntegrations('claude', items, { dir, send });
        expect(send).toHaveBeenCalledTimes(1);

        // The PC's member changed under the same company token: Studio keeps reports per member.
        noteIntegrationReportRequest({ integrationReport: true, integrationReportTicket: ticket('구성원-b', 3) }, target);
        await reportIntegrations('claude', items, { dir, send });
        expect(send).toHaveBeenCalledTimes(2);
        expect(sent[1].init.headers).toMatchObject({ Authorization: `Bearer ${ticket('구성원-b', 3)}` });
    });

    it('does not report an unchanged list again, even from the next session', async () => {
        noteIntegrationReportRequest({ integrationReport: true }, target);
        await reportIntegrations('claude', items, { dir, send });
        await reportIntegrations('claude', [...items].reverse(), { dir, send });
        resetIntegrationReportForTest();
        noteIntegrationReportRequest({ integrationReport: true }, target);
        await reportIntegrations('claude', items, { dir, send });
        expect(send).toHaveBeenCalledTimes(1);

        await reportIntegrations('claude', items.slice(0, 1), { dir, send });
        expect(send).toHaveBeenCalledTimes(2);
    });

    it('tries again next time when a report fails, without throwing', async () => {
        noteIntegrationReportRequest({ integrationReport: true }, target);
        const failing = vi.fn(async () => { throw new Error('offline'); });

        await expect(reportIntegrations('claude', items, { dir, send: failing })).resolves.toBeUndefined();
        await reportIntegrations('claude', items, { dir, send });
        expect(send).toHaveBeenCalledTimes(1);
    });
});

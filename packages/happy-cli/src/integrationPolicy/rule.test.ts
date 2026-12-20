/**
 * aplus-dev-studio-desktop specs/org-integration-control R8a·R16·R24 — the account's allowed integrations ride on
 * `/api/me/mcp-config`. No field means the account is under no control. A lost answer keeps the last list
 * received, kept on disk for the next session; an account that never received one is unrestricted.
 */
import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { currentIntegrationRule, integrationAllowed, recordIntegrationPolicy, resetIntegrationPolicyForTest } from './rule';

let dir: string;
beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'integration-policy-'));
    resetIntegrationPolicyForTest();
});

const controlled = { integrationPolicy: { version: 1, allowed: ['connector:notion', 'plugin:figma@official'], customMcp: false } };

describe('recordIntegrationPolicy', () => {
    it('leaves an account no organization controls unrestricted, and costs nothing to ask (R24)', () => {
        recordIntegrationPolicy('token-a', { kind: 'response', body: { mcpServers: {} } }, dir);

        expect(currentIntegrationRule()).toBeNull();
        expect(integrationAllowed(currentIntegrationRule(), 'plugin:anything@anywhere')).toBe(true);
    });

    it('follows the list the server sends', () => {
        recordIntegrationPolicy('token-a', { kind: 'response', body: controlled }, dir);

        const rule = currentIntegrationRule();
        expect(integrationAllowed(rule, 'plugin:figma@official')).toBe(true);
        expect(integrationAllowed(rule, 'mcp:cmd:npx @upstash/context7-mcp')).toBe(false);
        expect(rule?.customMcp).toBe(false);
    });

    it('keeps the last list through a lost answer and an unreadable field (R16)', () => {
        recordIntegrationPolicy('token-a', { kind: 'response', body: controlled }, dir);
        recordIntegrationPolicy('token-a', { kind: 'failed' }, dir);
        recordIntegrationPolicy('token-a', { kind: 'response', body: { integrationPolicy: { version: 2, allowed: 'all' } } }, dir);

        expect(integrationAllowed(currentIntegrationRule(), 'connector:notion')).toBe(true);
        expect(integrationAllowed(currentIntegrationRule(), 'connector:slack')).toBe(false);
    });

    it('starts the next session from the list kept on disk when the server cannot be reached', () => {
        recordIntegrationPolicy('token-a', { kind: 'response', body: controlled }, dir);
        resetIntegrationPolicyForTest();

        recordIntegrationPolicy('token-a', { kind: 'failed' }, dir);

        expect(integrationAllowed(currentIntegrationRule(), 'connector:slack')).toBe(false);
    });

    it('runs unrestricted when no list was ever received, and keeps no file for an uncontrolled account', () => {
        recordIntegrationPolicy('token-b', { kind: 'failed' }, dir);
        expect(currentIntegrationRule()).toBeNull();

        recordIntegrationPolicy('token-a', { kind: 'response', body: controlled }, dir);
        recordIntegrationPolicy('token-a', { kind: 'response', body: { mcpServers: {} } }, dir);
        expect(readdirSync(dir)).toEqual([]);
    });

    // aplus-dev-studio-desktop specs/org-control-org-scope R14 — a conversation follows its organization's list, so the
    // last list is kept per organization and found again for the same project when the server cannot be reached.
    it('keeps one organization list apart from another and finds it again for the same project offline', () => {
        const inA = { ...controlled, controlScope: { companyId: 'co-a' } };
        const inB = { mcpServers: {}, controlScope: { companyId: 'co-b' } };
        recordIntegrationPolicy('token-a', { kind: 'response', body: inA }, dir, { projectId: 'project-a' });
        resetIntegrationPolicyForTest();
        recordIntegrationPolicy('token-a', { kind: 'response', body: inB }, dir, { projectId: 'project-b' });
        expect(currentIntegrationRule()).toBeNull();
        resetIntegrationPolicyForTest();

        recordIntegrationPolicy('token-a', { kind: 'failed' }, dir, { projectId: 'project-a' });
        expect(integrationAllowed(currentIntegrationRule(), 'connector:slack')).toBe(false);
        resetIntegrationPolicyForTest();

        recordIntegrationPolicy('token-a', { kind: 'failed' }, dir, { projectId: 'project-b' });
        expect(currentIntegrationRule()).toBeNull();
    });

    it('keeps the list this process follows through a lost answer, whatever organization it belongs to', () => {
        recordIntegrationPolicy('token-a', { kind: 'response', body: { ...controlled, controlScope: { companyId: 'co-a' } } }, dir);
        recordIntegrationPolicy('token-a', { kind: 'failed' }, dir);

        expect(integrationAllowed(currentIntegrationRule(), 'connector:slack')).toBe(false);
    });

    it('starts an unseen conversation offline with the last restriction of any organization', () => {
        recordIntegrationPolicy('token-a', { kind: 'response', body: { ...controlled, controlScope: { companyId: 'co-a' } } }, dir, { projectId: 'project-a' });
        resetIntegrationPolicyForTest();
        recordIntegrationPolicy('token-a', { kind: 'response', body: { mcpServers: {}, controlScope: { companyId: 'co-b' } } }, dir, { projectId: 'project-b' });
        resetIntegrationPolicyForTest();

        recordIntegrationPolicy('token-a', { kind: 'failed' }, dir, { sessionId: 'session-new' });
        expect(integrationAllowed(currentIntegrationRule(), 'connector:slack')).toBe(false);
    });
});

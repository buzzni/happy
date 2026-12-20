/**
 * aplus-dev-studio-desktop specs/org-input-control R13·R15·R17 — the account's input control rule rides on
 * `/api/me/mcp-config`. No field means the account is under no control. A lost answer or an unreadable field
 * keeps the last rule received, kept on disk for the next session; an account that never received one is
 * unrestricted, and that is recorded as `unknown`.
 */
import { existsSync, mkdtempSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { logger } from '@/ui/logger';
import { currentInputControlRule, inputControlRefusal, recordInputControlPolicy, resetInputControlPolicyForTest } from './rule';

let dir: string;
beforeEach(() => {
    dir = join(mkdtempSync(join(tmpdir(), 'input-control-')), 'input-control-policy');
    resetInputControlPolicyForTest();
    vi.restoreAllMocks();
});

const controlled = { mcpServers: {}, inputControl: { version: 1, categories: ['rrn', 'secret'], keywords: ['프로젝트X'] } };

describe('recordInputControlPolicy', () => {
    it('leaves an account no organization controls unrestricted (R17)', () => {
        recordInputControlPolicy('token-a', { kind: 'response', body: { mcpServers: {} } }, dir);

        expect(currentInputControlRule()).toBeNull();
    });

    it('follows the rule the server sends', () => {
        recordInputControlPolicy('token-a', { kind: 'response', body: controlled }, dir);

        expect(currentInputControlRule()).toEqual({ version: 1, categories: ['rrn', 'secret'], keywords: ['프로젝트X'] });
    });

    it('keeps the last rule through a lost answer and an unreadable field (R13)', () => {
        recordInputControlPolicy('token-a', { kind: 'response', body: controlled }, dir);
        recordInputControlPolicy('token-a', { kind: 'failed' }, dir);
        recordInputControlPolicy('token-a', { kind: 'response', body: { inputControl: { version: 2, categories: 'all' } } }, dir);
        recordInputControlPolicy('token-a', { kind: 'response', body: { inputControl: null } }, dir);

        expect(currentInputControlRule()?.keywords).toEqual(['프로젝트X']);
    });

    it('clears the rule once a successful answer no longer carries it', () => {
        recordInputControlPolicy('token-a', { kind: 'response', body: controlled }, dir);
        recordInputControlPolicy('token-a', { kind: 'response', body: { mcpServers: {} } }, dir);

        expect(currentInputControlRule()).toBeNull();
        expect(readdirSync(dir)).toEqual([]);
    });

    it('starts the next session from the rule kept on disk when the server cannot be reached', () => {
        recordInputControlPolicy('token-a', { kind: 'response', body: controlled }, dir);
        expect(statSync(dir).mode & 0o777).toBe(0o700);
        expect(statSync(join(dir, readdirSync(dir)[0])).mode & 0o777).toBe(0o600);
        resetInputControlPolicyForTest();

        recordInputControlPolicy('token-a', { kind: 'failed' }, dir);

        expect(currentInputControlRule()?.categories).toEqual(['rrn', 'secret']);
    });

    it('keeps one account rule apart from another', () => {
        recordInputControlPolicy('token-a', { kind: 'response', body: controlled }, dir);

        recordInputControlPolicy('token-b', { kind: 'failed' }, dir);

        expect(currentInputControlRule()).toBeNull();
    });

    // aplus-dev-studio-desktop specs/org-control-org-scope R14 — the last rule is kept per organization and found again
    // for the same conversation when the server cannot be reached.
    it('keeps one organization rule apart from another and finds it again for the same project offline', () => {
        recordInputControlPolicy('token-a', { kind: 'response', body: { ...controlled, controlScope: { companyId: 'co-a' } } }, dir, { projectId: 'project-a' });
        resetInputControlPolicyForTest();
        recordInputControlPolicy('token-a', { kind: 'response', body: { mcpServers: {}, controlScope: { companyId: 'co-b' } } }, dir, { projectId: 'project-b' });
        resetInputControlPolicyForTest();

        recordInputControlPolicy('token-a', { kind: 'failed' }, dir, { projectId: 'project-a' });
        expect(currentInputControlRule()?.categories).toEqual(['rrn', 'secret']);
        resetInputControlPolicyForTest();

        recordInputControlPolicy('token-a', { kind: 'failed' }, dir, { projectId: 'project-b' });
        expect(currentInputControlRule()).toBeNull();
    });

    // A conversation this PC never saw (a new personal Chat) starts offline with the last restriction of any
    // organization, as before organization scope — not unchecked.
    it('starts an unseen conversation offline with the last restriction of any organization', () => {
        recordInputControlPolicy('token-a', { kind: 'response', body: { ...controlled, controlScope: { companyId: 'co-a' } } }, dir, { sessionId: 'session-a' });
        resetInputControlPolicyForTest();
        recordInputControlPolicy('token-a', { kind: 'response', body: { mcpServers: {}, controlScope: { companyId: 'co-b' } } }, dir, { sessionId: 'session-b' });
        resetInputControlPolicyForTest();

        recordInputControlPolicy('token-a', { kind: 'failed' }, dir, { sessionId: 'session-new' });
        expect(currentInputControlRule()?.categories).toEqual(['rrn', 'secret']);
    });

    it('notes only projects, once each', () => {
        recordInputControlPolicy('token-a', { kind: 'response', body: { ...controlled, controlScope: { companyId: 'co-a' } } }, dir, { sessionId: 'session-a' });
        expect(existsSync(join(dir, 'conversations'))).toBe(false);
        recordInputControlPolicy('token-a', { kind: 'response', body: { ...controlled, controlScope: { companyId: 'co-a' } } }, dir, { projectId: 'project-a' });
        expect(readdirSync(join(dir, 'conversations'))).toHaveLength(1);
    });

    it('runs unrestricted when no rule was ever received and records it as unknown once (R15)', () => {
        const debug = vi.spyOn(logger, 'debug');

        recordInputControlPolicy('token-a', { kind: 'failed' }, dir);
        recordInputControlPolicy('token-a', { kind: 'failed' }, dir);

        expect(currentInputControlRule()).toBeNull();
        const unknown = debug.mock.calls.filter(([line]) => String(line).startsWith('[input-control]'));
        expect(unknown).toEqual([[expect.stringContaining('unknown')]]);
    });
});

describe('inputControlRefusal', () => {
    it('lets every message through when no rule is in effect (R17)', () => {
        recordInputControlPolicy('token-a', { kind: 'response', body: { mcpServers: {} } }, dir);

        expect(inputControlRefusal('주민번호 900101-1234567')).toBeNull();
    });

    it('lets a message through that holds nothing the rule blocks', () => {
        recordInputControlPolicy('token-a', { kind: 'response', body: controlled }, dir);

        expect(inputControlRefusal('주문번호 2026121812345 확인해 줘')).toBeNull();
    });

    it('refuses with what it found, masked, and never the whole value (R9, R12)', () => {
        recordInputControlPolicy('token-a', { kind: 'response', body: controlled }, dir);
        const debug = vi.spyOn(logger, 'debug');

        const refusal = inputControlRefusal('고객 주민번호는 900101-1234567, 프로젝트 X 건');

        expect(refusal).toBe('조직 보안 정책(입력 통제)으로 이 메시지를 AI에 보내지 않았어요. '
            + "찾은 항목: 주민·외국인등록번호 1건(900101-1••••••), 키워드 '프로젝트X' 1건. 해당 내용을 지우고 다시 보내 주세요.");
        expect(JSON.stringify(debug.mock.calls)).not.toContain('1234567');
    });
});

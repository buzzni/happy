import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChromeBasicAccess, ChromeBasicGrant } from '@/daemon/chromeBasicAccess';
import { createPolicyGrantStore } from './grants';
import type { PolicyApprover } from './policyGate';
import { createProtectedToolAccess } from './protectedToolAccess';
import { createToolPolicyRuntime } from './runtime';

function fixture() {
    const grants = createPolicyGrantStore();
    const requestPolicyApproval = vi.fn<PolicyApprover['requestPolicyApproval']>(async () => ({ approved: true, hostToolConsentVersion: 1 as const, policyGrant: 'session' }));
    const access = createProtectedToolAccess({ grants, approver: () => ({ requestPolicyApproval }), unattended: () => false });
    const scope = { toolName: 'mcp__example__inspect', binding: 'server-config-digest', target: { profile: 'one' } };
    return { grants, requestPolicyApproval, access, scope };
}

describe('protected tool access', () => {
    it('asks a human before execution and reuses only the approved binding and target', async () => {
        const { access, scope, requestPolicyApproval } = fixture();
        const signal = new AbortController().signal;
        await access.authorize(scope, signal);
        await access.authorize(scope, signal);
        expect(requestPolicyApproval).toHaveBeenCalledTimes(1);
        expect(requestPolicyApproval.mock.calls[0][0].policy.humanOnly).toBe(true);
        await access.authorize({ ...scope, binding: 'changed-config' }, signal);
        await access.authorize({ ...scope, target: { profile: 'two' } }, signal);
        expect(requestPolicyApproval).toHaveBeenCalledTimes(3);
    });

    it('rejects a late approval after cancellation without creating a grant', async () => {
        const { access, scope, requestPolicyApproval, grants } = fixture();
        let answer!: (value: { approved: boolean; policyGrant: 'session'; hostToolConsentVersion?: 1 }) => void;
        requestPolicyApproval.mockImplementation(() => new Promise(resolve => { answer = resolve; }));
        const controller = new AbortController();
        const pending = access.authorize(scope, controller.signal);
        controller.abort();
        answer({ approved: true, hostToolConsentVersion: 1 as const, policyGrant: 'session' });
        await expect(pending).rejects.toThrow('TOOL_ACCESS_CANCELLED');
        expect(grants.list()).toEqual([]);
    });

    it('does not execute or recreate a grant after revocation during approval', async () => {
        const { access, scope, requestPolicyApproval, grants } = fixture();
        let answer!: (value: { approved: boolean; policyGrant: 'session'; hostToolConsentVersion?: 1 }) => void;
        requestPolicyApproval.mockImplementation(() => new Promise(resolve => { answer = resolve; }));
        const pending = access.authorize(scope, new AbortController().signal);
        grants.revoke('revoked-during-prompt');
        answer({ approved: true, hostToolConsentVersion: 1 as const, policyGrant: 'session' });
        await expect(pending).rejects.toThrow('TOOL_ACCESS_CHANGED');
        expect(grants.list()).toEqual([]);
    });

    it('keeps once approval scoped to one call', async () => {
        const { access, scope, requestPolicyApproval } = fixture();
        requestPolicyApproval.mockResolvedValue({ approved: true, hostToolConsentVersion: 1 as const, policyGrant: 'once' } as never);
        await access.authorize(scope, new AbortController().signal);
        await access.authorize(scope, new AbortController().signal);
        expect(requestPolicyApproval).toHaveBeenCalledTimes(2);
    });

    it('fails explicitly when there is nobody to approve', async () => {
        const grants = createPolicyGrantStore();
        const access = createProtectedToolAccess({ grants, approver: () => null, unattended: () => false });
        await expect(access.authorize(fixture().scope, new AbortController().signal)).rejects.toThrow('TOOL_ACCESS_APPROVER_REQUIRED');
    });
});


describe('protected tool access review regressions', () => {
    it('keeps a Chrome approval when Desktop only refreshes its process identities', async () => {
        const home = mkdtempSync(join(tmpdir(), 'happy-chrome-policy-'));
        let now = 10_000;
        const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
        const approve = vi.fn<PolicyApprover['requestPolicyApproval']>(async () => ({
            approved: true, hostToolConsentVersion: 1, chromeBasicAccessConsent: 1, policyGrant: 'once',
        }));
        const runtime = createToolPolicyRuntime({
            happyHomeDir: home, sessionId: () => 'chrome-session', publishRecent: () => {},
            approver: () => ({ requestPolicyApproval: approve }), unattended: () => false, terminalPrompt: () => false,
            chromeScope: () => ({ companyId: null, revision: null }), grantTtlMs: null, rpc: { registerHandler: () => {} },
        });
        const scope = { toolName: 'mcp__happy__browser_snapshot', binding: 'chrome-connection',
            target: { browser: 'Chrome', profile: 'Default', tabId: 7 }, args: { tabId: 7 } };
        let saved: ChromeBasicAccess = { generation: 'a'.repeat(32) };
        const remember = vi.fn(async (grant: ChromeBasicGrant) => { saved = grant; });
        const execute = () => runtime.protectedAccess.run(scope, new AbortController().signal,
            async (_scope, assertCurrent, _signal, grant) => { assertCurrent(); return grant; }, { current: saved, remember });
        const write = (revision: number, rules: unknown[] = []) => {
            writeFileSync(runtime.policyFile, JSON.stringify({ version: 1, revision, selfIdentity: { pids: [100 + revision] }, rules }));
            now += 3000;
        };
        try {
            write(1);
            const grant = await execute();
            expect(grant).toEqual(saved);
            write(2);
            expect(await execute()).toEqual(grant);
            expect(approve).toHaveBeenCalledTimes(1);
            write(3, [{ id: 'ask-chrome-read', tool: scope.toolName, decision: 'ask' }]);
            expect(await execute()).toBeUndefined();
            expect(approve).toHaveBeenCalledTimes(2);
            expect(remember).toHaveBeenCalledTimes(1);
        } finally {
            runtime.dispose();
            clock.mockRestore();
            rmSync(home, { recursive: true, force: true });
        }
    });

    it('does not reuse consent when operation arguments change', async () => {
        const { access, scope, requestPolicyApproval } = fixture();
        const signal = new AbortController().signal;
        await access.authorize({ ...scope, args: { url: 'https://one.example' } }, signal);
        await access.authorize({ ...scope, args: { url: 'https://two.example' } }, signal);
        expect(requestPolicyApproval).toHaveBeenCalledTimes(2);
    });

    it('blocks dispatch after cancellation even with cached consent', async () => {
        const { access, scope } = fixture();
        const controller = new AbortController();
        await access.authorize(scope, controller.signal);
        const execute = vi.fn(async () => 'executed');
        const pending = access.run(scope, controller.signal, execute);
        controller.abort();
        await expect(pending).rejects.toThrow('TOOL_ACCESS_CANCELLED');
        expect(execute).not.toHaveBeenCalled();
    });

    it('ends pending approval on disposal even if an approver ignores abort', async () => {
        const { access, scope, requestPolicyApproval } = fixture();
        requestPolicyApproval.mockImplementation(() => new Promise(() => {}));
        const pending = access.authorize(scope, new AbortController().signal);
        access.dispose();
        await expect(pending).rejects.toThrow('TOOL_ACCESS_CANCELLED');
    });

    it('rechecks policy after the user answers and does not grant changed policy', async () => {
        const grants = createPolicyGrantStore();
        let revision = 'before';
        const access = createProtectedToolAccess({ grants, unattended: () => false, checkPolicy: () => ({ revision }),
            approver: () => ({ requestPolicyApproval: async () => {
                revision = 'after'; return { approved: true, hostToolConsentVersion: 1 as const, policyGrant: 'session' };
            } }),
        });
        await expect(access.authorize(fixture().scope, new AbortController().signal)).rejects.toThrow('TOOL_ACCESS_POLICY_CHANGED');
        expect(grants.list()).toEqual([]);
    });

    it('rejects invalid targets instead of hashing them as null', async () => {
        const { access, scope, requestPolicyApproval } = fixture();
        await expect(access.authorize({ ...scope, target: { tab: Number.NaN } }, new AbortController().signal)).rejects.toThrow('TOOL_ACCESS_INVALID_SCOPE');
        expect(requestPolicyApproval).not.toHaveBeenCalled();
    });
    it('refuses an expired cached grant at actual dispatch', async () => {
        let now = 0;
        const grants = createPolicyGrantStore({ now: () => now, grantTtlMs: 10 });
        const access = createProtectedToolAccess({ grants, unattended: () => false,
            approver: () => ({ requestPolicyApproval: async () => ({ approved: true, hostToolConsentVersion: 1 as const, policyGrant: 'session' }) }) });
        const scope = fixture().scope;
        await access.authorize(scope, new AbortController().signal);
        await expect(access.run(scope, new AbortController().signal, async (_scope, assertCurrent) => {
            now = 11; assertCurrent(); return 'executed';
        })).rejects.toThrow('TOOL_ACCESS_CHANGED');
    });

    it('refuses an old client that did not confirm the host-access warning', async () => {
        const { access, scope, requestPolicyApproval, grants } = fixture();
        requestPolicyApproval.mockResolvedValue({ approved: true, policyGrant: 'session' });
        await expect(access.authorize(scope, new AbortController().signal)).rejects.toThrow('TOOL_ACCESS_CLIENT_UPDATE_REQUIRED');
        expect(grants.list()).toEqual([]);
    });

});

it('honors computer control only with fresh Desktop consent and an allowing policy', async () => {
    const { grants, requestPolicyApproval } = fixture();
    let mayUseComputer = true;
    const access = createProtectedToolAccess({ grants, approver: () => ({ requestPolicyApproval }), unattended: () => false,
        checkPolicy: () => ({ revision: 'current', mayUseComputer }) });
    const scope = { toolName: 'mcp__happy__local_tool_control', binding: 'desktop', target: { tool: 'buzzni.computer-control', generalControl: true }, args: { action: 'run', operation: 'click' } };
    const signal = new AbortController().signal;
    await access.authorize(scope, signal);
    expect(requestPolicyApproval).not.toHaveBeenCalled();
    mayUseComputer = false;
    await access.authorize(scope, signal);
    expect(requestPolicyApproval).toHaveBeenCalledTimes(1);
})

it('remembers only a manually selected computer operation across parameter changes until revoked', async () => {
    const { grants, requestPolicyApproval } = fixture();
    const access = createProtectedToolAccess({ grants, approver: () => ({ requestPolicyApproval }), unattended: () => false, checkPolicy: () => ({ revision: 'v1', mayUseComputer: true }) });
    const signal = new AbortController().signal;
    const scope = { toolName: 'mcp__happy__local_tool_control', binding: 'session', target: { machine: '내 PC', tool: 'buzzni.computer-control' },
        args: { action: 'run', extensionId: 'buzzni.computer-control', operation: 'click', parameters: { pid: 1, windowId: 2, elementToken: 'a' } } };
    requestPolicyApproval.mockResolvedValueOnce({ approved: true, hostToolConsentVersion: 1, policyGrant: 'session', computerOperationConsent: 1 });
    const key = await access.authorize(scope, signal);
    expect(requestPolicyApproval.mock.calls[0][0].args.computerOperationVersion).toBe(1);
    const changed = { ...scope, args: { operation: 'click', action: 'run', extensionId: scope.args.extensionId, parameters: { pid: 4, windowId: 5, elementToken: 'b' } } };
    expect(await access.authorize(changed, signal)).toBe(key);
    expect(requestPolicyApproval).toHaveBeenCalledTimes(1);
    await access.authorize({ ...changed, binding: 'other-session' }, signal);
    await access.authorize({ ...changed, target: { ...scope.target, machine: '다른 PC' } }, signal);
    await access.authorize({ ...changed, args: { ...changed.args, operation: 'typeText' } }, signal);
    expect(requestPolicyApproval).toHaveBeenCalledTimes(4);
    grants.revoke(key!);
    await access.authorize(changed, signal);
    await access.authorize(scope, signal);
    expect(requestPolicyApproval).toHaveBeenCalledTimes(6);
});

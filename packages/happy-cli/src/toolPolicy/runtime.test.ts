import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GENERAL_CHROME_APPROVAL, SETTINGS_CHROME_APPROVAL } from '@/daemon/chromeBasicAccess';
import type { ConfirmedOrgScope } from '@/orgRequirements/snapshot';
import type { PolicyApprover } from './policyGate';
import { createToolPolicyRuntime, type ToolPolicyRuntime } from './runtime';

describe('tool policy runtime protected browser access', () => {
    let home: string;
    let runtime: ToolPolicyRuntime;
    let chromeScope: ConfirmedOrgScope | null;
    const approve = vi.fn<PolicyApprover['requestPolicyApproval']>();
    beforeEach(() => {
        home = mkdtempSync(join(tmpdir(), 'tool-policy-runtime-'));
        chromeScope = { companyId: 'c1', revision: 3 };
        approve.mockReset();
        runtime = createToolPolicyRuntime({
            happyHomeDir: home, sessionId: () => 's1', publishRecent: () => {},
            approver: () => ({ requestPolicyApproval: approve }), unattended: () => false, terminalPrompt: () => false,
            chromeScope: () => chromeScope, grantTtlMs: null, rpc: { registerHandler: () => {} },
        });
    });
    afterEach(() => { runtime.dispose(); rmSync(home, { recursive: true, force: true }); });
    const scope = { toolName: 'mcp__happy__browser_click', binding: 'daemon', target: { browser: 'Chrome', tabId: 1 }, args: { tabId: 1, ref: '@e1' } };
    const run = (work: (assertCurrent: () => void) => void = () => {}) =>
        runtime.protectedAccess.run(scope, new AbortController().signal, async (_scope, assertCurrent) => work(assertCurrent));

    it('offers and reuses explicit per-operation consent under the default machine policy', async () => {
        approve.mockResolvedValue({ approved: true, hostToolConsentVersion: 1, policyGrant: 'session', computerOperationConsent: 1 });
        const click = (pid: number) => runtime.protectedAccess.run({
            toolName: 'mcp__happy__local_tool_control', binding: 's1',
            target: { machine: 'pc', tool: 'buzzni.computer-control' },
            args: { action: 'run', extensionId: 'buzzni.computer-control', operation: 'click', parameters: { pid } },
        }, new AbortController().signal, async (scope, check) => { check(); return scope.args?.parameters; });
        await click(1);
        expect(await click(2)).toEqual({ pid: 2 });
        expect(approve).toHaveBeenCalledTimes(1);
        expect(approve.mock.calls[0][0].args.computerOperationVersion).toBe(1);
    });

    it('applies the real policy to connected general control and stops after scope loss', async () => {
        const chrome = { current: { generation: 'g'.repeat(32), policyRevision: GENERAL_CHROME_APPROVAL }, remember: vi.fn() }
        await runtime.protectedAccess.run(scope, new AbortController().signal, async () => {}, chrome)
        const computer = { toolName: 'mcp__happy__local_tool_control', binding: 'desktop', target: { tool: 'buzzni.computer-control', generalControl: true }, args: { action: 'run', operation: 'click' } }
        await runtime.protectedAccess.run(computer, new AbortController().signal, async () => {})
        expect(approve).not.toHaveBeenCalled()
        chromeScope = null
        approve.mockResolvedValue({ approved: false, policyGrant: 'once' })
        await expect(runtime.protectedAccess.run(scope, new AbortController().signal, async () => {}, chrome)).rejects.toThrow('TOOL_ACCESS_DENIED')
    })

    it('keeps a session grant when a failed org refresh clears the confirmed scope', async () => {
        approve.mockResolvedValue({ approved: true, hostToolConsentVersion: 1, policyGrant: 'session' });
        await run();
        await run(() => { chromeScope = null; });
        await run(assertCurrent => { chromeScope = { companyId: 'c1', revision: 3 }; assertCurrent(); });
        await run();
        expect(approve).toHaveBeenCalledTimes(1);
    });

    it('honors a settings approval and checks Chrome policy during the call', async () => {
        const chrome = {
            current: { generation: 'g'.repeat(32), policyRevision: SETTINGS_CHROME_APPROVAL },
            remember: vi.fn(),
        };
        const snapshot = { ...scope, toolName: 'mcp__happy__browser_snapshot', args: { tabId: 1 } };
        await expect(runtime.protectedAccess.run(snapshot, new AbortController().signal, async (_scope, assertCurrent) => {
            assertCurrent();
            chromeScope = { companyId: 'c1', revision: 4 };
            assertCurrent();
        }, chrome)).rejects.toThrow('TOOL_ACCESS_CHANGED');
        expect(approve).not.toHaveBeenCalled();
        expect(chrome.remember).not.toHaveBeenCalled();
    });

    it('still binds the remembered Chrome grant to the confirmed scope', async () => {
        approve.mockResolvedValue({ approved: true, hostToolConsentVersion: 1, policyGrant: 'once', chromeBasicAccessConsent: 1 });
        const remembered: string[] = [];
        const chrome = { get current() { return { generation: 'g'.repeat(32), policyRevision: remembered.at(-1) }; },
            remember: async (grant: { policyRevision: string }) => { remembered.push(grant.policyRevision); } };
        const snapshot = { ...scope, toolName: 'mcp__happy__browser_snapshot', args: { tabId: 1 } };
        const runSnapshot = () => runtime.protectedAccess.run(snapshot, new AbortController().signal, async () => {}, chrome);
        await runSnapshot();
        await runSnapshot();
        expect(approve).toHaveBeenCalledTimes(1);
        chromeScope = { companyId: 'c1', revision: 4 };
        await runSnapshot();
        expect(approve).toHaveBeenCalledTimes(2);
        expect(new Set(remembered).size).toBe(2);
    });
});

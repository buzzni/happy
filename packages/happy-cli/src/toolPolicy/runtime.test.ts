import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GENERAL_CHROME_APPROVAL, SETTINGS_CHROME_APPROVAL } from '@/daemon/chromeBasicAccess';
import { logger } from '@/ui/logger';
import { createSessionOrgRequirementsGate } from '@/orgRequirements/sessionGate';
import type { OrgRequirementsGate } from '@/orgRequirements/gate';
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

    describe('computer control after an organization lookup failure', () => {
        const tool = 'mcp__happy__local_tool_control';
        const extensionId = 'buzzni.computer-control';
        const click = (x: number, generalControl = true) => runtime.protectedAccess.run({
            toolName: tool, binding: 's1', target: { machine: 'pc', tool: extensionId, generalControl },
            args: { action: 'run', extensionId, operation: 'click', parameters: { x, label: '민감한 입력' } },
        }, new AbortController().signal, async (_, check) => { check(); return 'ran'; });
        const response = (blocked = false) => ({
            kind: 'response' as const, status: 'ok' as const,
            requirements: { schemaVersion: 1, companyId: 'c1', revision: blocked ? 4 : 3, modelPolicyUpdatedAt: null, issuedAt: 1,
                items: { 'tools.rules': { kind: 'rules', rules: blocked ? [{ id: 'stop', tool, decision: 'blocked', since: 4 }] : [] } } },
        });
        const studio = (blocked = false) => new Response(JSON.stringify({
            requirementsStatus: 'ok', requirements: response(blocked).requirements, mcpServers: {},
        }));
        const fetchPolicy = vi.fn<typeof fetch>();
        let gate: OrgRequirementsGate;
        beforeEach(() => {
            vi.stubEnv('HAPPY_APLUS_MCP_CONFIG_URL', 'https://studio.test/api/me/mcp-config');
            vi.stubGlobal('fetch', fetchPolicy.mockReset().mockImplementation(async () => studio()));
            gate = createSessionOrgRequirementsGate({
                agent: 'codex', credentials: { token: 'test' }, machineId: 'pc',
                session: { sessionId: 's1', updateAgentState: () => {} },
            })!.gate;
            gate.onRequirements(response());
            runtime.dispose();
            runtime = createToolPolicyRuntime({
                happyHomeDir: home, sessionId: () => 's1', publishRecent: () => {},
                approver: () => ({ requestPolicyApproval: approve }), unattended: () => false, terminalPrompt: () => false,
                orgRules: gate.toolRules, chromeScope: gate.confirmedScope, recheckComputerPolicy: gate.recheckComputerPolicy,
                grantTtlMs: null, rpc: { registerHandler: () => {} },
            });
            approve.mockResolvedValue({ approved: false, policyGrant: 'once' });
        });
        afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

        it('shares one lookup and honors the setting again before either prompt', async () => {
            vi.stubEnv('HAPPY_BROWSER_VIEWER_SCOPE_REQUIRED', '1');
            await click(1);
            expect(fetchPolicy).not.toHaveBeenCalled();
            gate.onRequirements({ kind: 'failed' });
            expect(await Promise.all([click(2), click(3)])).toEqual(['ran', 'ran']);
            expect(fetchPolicy).toHaveBeenCalledTimes(1);
            expect(approve).not.toHaveBeenCalled();
            expect(process.env.HAPPY_BROWSER_VIEWER_SCOPE_REQUIRED).toBe('1');
        });

        it('reuses an explicit operation grant after recovery even if the coordinates change', async () => {
            approve.mockResolvedValue({ approved: true, hostToolConsentVersion: 1, policyGrant: 'session', computerOperationConsent: 1 });
            await click(1, false);
            gate.onRequirements({ kind: 'response', status: 'unavailable', requirements: null });
            expect(await click(2, false)).toBe('ran');
            expect(fetchPolicy).toHaveBeenCalledTimes(1);
            expect(approve).toHaveBeenCalledTimes(1);
        });

        it('asks on persistent failure without retrying 503 or recording input data', async () => {
            const log = vi.spyOn(logger, 'debug');
            fetchPolicy.mockImplementation(async () => new Response(null, { status: 503 }));
            gate.onRequirements({ kind: 'failed' });
            await expect(click(12345)).rejects.toThrow('TOOL_ACCESS_DENIED');
            await expect(click(54321)).rejects.toThrow('TOOL_ACCESS_DENIED');
            expect(fetchPolicy).toHaveBeenCalledTimes(1);
            expect(approve).toHaveBeenCalledTimes(2);
            expect(approve.mock.calls[0][0].args).not.toHaveProperty('computerOperationVersion');
            expect(log.mock.calls.filter(([name]) => name === '[computer-policy]')).toEqual([
                ['[computer-policy]', { operation: 'click', general: true, rechecked: true, reason: 'org_unconfirmed' }],
                ['[computer-policy]', { operation: 'click', general: true, rechecked: false, reason: 'org_unconfirmed' }],
            ]);
        });

        it('aborts a stalled request after 1.5 seconds and falls back to a human', async () => {
            vi.useFakeTimers();
            try {
                fetchPolicy.mockImplementationOnce((_, init) => new Promise((_, reject) => {
                    init!.signal!.addEventListener('abort', () => reject(new Error('timeout')));
                }));
                gate.onRequirements({ kind: 'failed' });
                const denied = expect(click(1)).rejects.toThrow('TOOL_ACCESS_DENIED');
                await vi.advanceTimersByTimeAsync(1499);
                expect(approve).not.toHaveBeenCalled();
                await vi.advanceTimersByTimeAsync(1);
                await denied;
                expect(fetchPolicy).toHaveBeenCalledTimes(1);
                expect(approve).toHaveBeenCalledTimes(1);
            } finally {
                vi.useRealTimers();
            }
        });

        it('records a different consent scope separately from a missing setting', async () => {
            const log = vi.spyOn(logger, 'debug');
            approve.mockResolvedValueOnce({ approved: true, hostToolConsentVersion: 1, policyGrant: 'session' });
            await click(1, false);
            await expect(click(2, false)).rejects.toThrow('TOOL_ACCESS_DENIED');
            expect(log.mock.calls.filter(([name]) => name === '[computer-policy]')).toEqual([
                ['[computer-policy]', { operation: 'click', general: false, rechecked: false, reason: 'no_grant' }],
                ['[computer-policy]', { operation: 'click', general: false, rechecked: false, reason: 'scope_mismatch' }],
            ]);
        });

        it('enforces a new block and keeps it on a later failed lookup without asking', async () => {
            fetchPolicy.mockResolvedValueOnce(studio(true));
            gate.onRequirements({ kind: 'failed' });
            await expect(click(1)).rejects.toThrow('TOOL_ACCESS_POLICY_DENIED');
            gate.onRequirements({ kind: 'failed' });
            await expect(click(2)).rejects.toThrow('TOOL_ACCESS_POLICY_DENIED');
            expect(fetchPolicy).toHaveBeenCalledTimes(1);
            expect(approve).not.toHaveBeenCalled();
        });

        it('ignores a late success if a normal refresh already blocked control', async () => {
            gate.onRequirements({ kind: 'failed' });
            const result = click(1);
            expect(fetchPolicy).toHaveBeenCalledTimes(1);
            gate.onRequirements(response(true));
            await expect(result).rejects.toThrow('TOOL_ACCESS_POLICY_DENIED');
            expect(gate.confirmedScope()?.revision).toBe(4);
            expect(approve).not.toHaveBeenCalled();
        });

        it('does not consume the retry for Chrome, an exact grant or a recent refusal', async () => {
            approve.mockResolvedValueOnce({ approved: true, hostToolConsentVersion: 1, policyGrant: 'session' });
            await click(1, false);
            await expect(click(2, false)).rejects.toThrow('TOOL_ACCESS_DENIED');
            gate.onRequirements({ kind: 'failed' });
            await expect(run()).rejects.toThrow('TOOL_ACCESS_DENIED');
            expect(await click(1, false)).toBe('ran');
            await expect(click(2, false)).rejects.toThrow('TOOL_ACCESS_DENIED');
            expect(fetchPolicy).not.toHaveBeenCalled();
            expect(await click(3)).toBe('ran');
            expect(fetchPolicy).toHaveBeenCalledTimes(1);
        });
    });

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

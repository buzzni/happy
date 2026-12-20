import { logger } from '@/ui/logger';
import { createProtectedToolAccess } from './protectedToolAccess';
import { evaluateToolCall } from './evaluate';
/**
 * One session's tool policy runtime (aplus-dev-studio specs/agent-tool-policy plan "결정: 집행 위치").
 *
 * Assembles the gate every adapter calls — the Claude PreToolUse hook, the cua-driver shadow proxy
 * and the stdio bridge — with the per-process secret those out-of-process adapters present to the
 * session hook server, the machine policy loader, target resolver, grants and audit log — and the
 * session RPCs that list and revoke those grants (grantControl.ts).
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createToolPolicyAuditLog, type ToolPolicyAuditRecord } from './audit';
import { toolPolicyFilePath } from './claudeHook';
import { registerToolPolicyGrantRpcs } from './grantControl';
import { createPolicyGrantStore, type PolicyGrantStore } from './grants';
import type { OrgToolRules } from './evaluate';
import { createToolPolicyGate, type PolicyApprover, type ToolPolicyGate } from './policyGate';
import { createMachinePolicyLoader } from './rules';
import { createTargetResolver } from './targetResolver';
import type { ConfirmedOrgScope } from '@/orgRequirements/snapshot';

export interface ToolPolicyRuntime {
    gate: ToolPolicyGate;
    protectedAccess: ReturnType<typeof createProtectedToolAccess>;
    grants: PolicyGrantStore;
    secret: string;
    secretFile: string;
    policyFile: string;
    dispose(): void;
}

export function createToolPolicyRuntime(input: {
    happyHomeDir: string;
    sessionId: () => string | null;
    publishRecent: (recent: ToolPolicyAuditRecord[]) => void;
    approver: () => PolicyApprover | null;
    /** Read on every decision: the current turn's attendance (codexcli-approval-session-binding R10a). */
    unattended: () => boolean;
    terminalPrompt: () => boolean;
    /** The session's organization tool rules (codexcli-org-requirements R10.4); absent outside any organization. */
    orgRules?: () => OrgToolRules | null;
    chromeScope?: () => ConfirmedOrgScope | null;
    recheckComputerPolicy?: () => Promise<void> | undefined;
    orgAudit?: (entry: { tool: string; decision: string; reasonCode: string; ruleId: string }) => void;
    /** aplus-dev-studio-desktop specs/org-integration-control R12c — see `createToolPolicyGate`. */
    integrationCheck?: (serverName: string) => Promise<string | null>;
    grantTtlMs: number | null;
    /** The session's RPC handlers; every adapter shares the one grant store these revoke from. */
    rpc: Parameters<typeof registerToolPolicyGrantRpcs>[0];
}): ToolPolicyRuntime {
    const secret = randomBytes(32).toString('hex');
    const hooksDir = join(input.happyHomeDir, 'tmp', 'hooks');
    mkdirSync(hooksDir, { recursive: true, mode: 0o700 });
    const secretFile = join(hooksDir, `policy-secret-${process.pid}`);
    writeFileSync(secretFile, secret, { mode: 0o600 });
    chmodSync(secretFile, 0o600);

    const policyFile = toolPolicyFilePath(input.happyHomeDir);
    const grants = createPolicyGrantStore({ grantTtlMs: input.grantTtlMs });
    registerToolPolicyGrantRpcs(input.rpc, grants);
    const loadMachinePolicy = createMachinePolicyLoader(policyFile);
    const protectedAccess = createProtectedToolAccess({
        grants, approver: input.approver, unattended: input.unattended,
        recheckComputerPolicy: input.recheckComputerPolicy,
        checkPolicy(scope) {
            const machine = loadMachinePolicy();
            const org = input.orgRules?.() ?? null;
            const chrome = scope.toolName.startsWith('mcp__happy__browser_');
            const confirmed = input.chromeScope?.() ?? null;
            const chromeScope = chrome ? confirmed : null;
            const verdict = evaluateToolCall({ toolName: scope.toolName, args: scope.args ?? {}, platform: process.platform }, machine,
                { hasGrant: () => false, recentlyDenied: () => false }, undefined, Date.now(), org);
            if (verdict.decision === 'blocked') {
                if (scope.toolName === 'mcp__happy__local_tool_control' && scope.target.tool === 'buzzni.computer-control') {
                    logger.debug('[computer-policy]', { general: scope.target.generalControl === true, reason: 'blocked', rule: verdict.reasonCode });
                }
                throw new Error('TOOL_ACCESS_POLICY_DENIED');
            }
            const hash = (policy: unknown) => createHash('sha256').update(JSON.stringify(policy)).digest('hex');
            // A failed org refresh clears chromeScope without changing session consent.
            // Desktop process identities affect CUA classification, not remembered Chrome consent.
            const chromePolicy = [org, chromeScope, verdict.policyVersion];
            const { status, rules, askWriteTools } = machine;
            return {
                revision: hash([machine, org]),
                ...(chrome ? {
                    chromeRevision: hash([{ status, rules, askWriteTools }, ...chromePolicy]),
                    previousChromeRevision: hash([machine, ...chromePolicy]),
                } : {}),
                orgUnconfirmed: !!input.orgRules && !confirmed,
                mayUseComputer: verdict.decision === 'allow' && (!input.orgRules || !!confirmed),
                mayRememberChrome: chromeScope !== null && verdict.decision === 'allow',
            };
        },
    });
    const gate = createToolPolicyGate({
        loadMachinePolicy,
        resolver: createTargetResolver(),
        grants,
        audit: createToolPolicyAuditLog({
            path: join(input.happyHomeDir, 'logs', 'tool-policy.jsonl'),
            sessionId: input.sessionId,
            publishRecent: input.publishRecent,
        }),
        approver: input.approver,
        unattended: input.unattended,
        terminalPrompt: input.terminalPrompt,
        ...(input.orgRules ? { orgRules: input.orgRules } : {}),
        ...(input.orgAudit ? { orgAudit: input.orgAudit } : {}),
        ...(input.integrationCheck ? { integrationCheck: input.integrationCheck } : {}),
        // A call without a provider id (no `_meta`) still gets a request id no other call shares.
        newRequestId: () => `policy-${randomUUID()}`,
    });

    return {
        gate,
        protectedAccess,
        grants,
        secret,
        secretFile,
        policyFile,
        dispose: () => {
            protectedAccess.dispose();
            grants.clear();
            try { unlinkSync(secretFile); } catch { /* already gone */ }
        },
    };
}

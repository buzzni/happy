import { createHash, randomUUID } from 'node:crypto';
import { logger } from '@/ui/logger';
import type { PolicyGrantStore } from './grants';
import { APPROVAL_TIMEOUT_MS, type PolicyApprover } from './policyGate';
import { GENERAL_CHROME_APPROVAL, chromePolicyRevision, SETTINGS_CHROME_APPROVAL, type ChromeBasicAccess, type ChromeBasicGrant } from '@/daemon/chromeBasicAccess';

/** Host-owned identity and displayed scope, never a model-supplied claim of authority. */
export interface ProtectedToolScope {
    toolName: string;
    binding: string;
    target: Record<string, string | number | boolean | null>;
    args?: Record<string, unknown>;
}

interface ChromeContinuingAccess {
    current: ChromeBasicAccess;
    remember(grant: ChromeBasicGrant, signal: AbortSignal): Promise<void>;
}

interface ProtectedToolPolicy {
    revision: string;
    /** Binds only the remembered Chrome grant; session grants use `revision`. */
    chromeRevision?: string;
    mayUseComputer?: boolean;
    orgUnconfirmed?: boolean;
    mayRememberChrome?: boolean;
    previousChromeRevision?: string;
}
const DEFAULT_POLICY: ProtectedToolPolicy = { revision: 'default' };

/** Shared access approval for host adapters; adapters still enforce their operation/policy bounds. */
export function createProtectedToolAccess(deps: {
    grants: PolicyGrantStore;
    approver(): PolicyApprover | null;
    unattended(): boolean;
    timeoutMs?: number;
    recheckComputerPolicy?: () => Promise<void> | undefined;
    /** Enforce current machine/organization policy; the returned revision binds reusable consent. */
    checkPolicy?(scope: ProtectedToolScope): ProtectedToolPolicy;
}) {
    let disposed = false;
    const pending = new Set<AbortController>();
    const lifetime = new AbortController();
    const authorize = async (scope: ProtectedToolScope, signal: AbortSignal, chrome?: ChromeContinuingAccess, rechecked = false): Promise<{ policy: ProtectedToolPolicy; key: string | null; chromeBasicGrant?: ChromeBasicGrant }> => {
        if (disposed || signal.aborted) throw new Error('TOOL_ACCESS_CANCELLED');
        scope = snapshotScope(scope);
        const policy = deps.checkPolicy?.(scope) ?? DEFAULT_POLICY;
        const policyRevision = policy.revision;
        const target = Object.fromEntries(Object.entries(scope.target).sort(([a], [b]) => a.localeCompare(b)));
        const digest = createHash('sha256').update(JSON.stringify([scope.toolName, scope.binding, target, scope.args ?? {}, policyRevision])).digest('hex');
        const key = `protected-tool:${scope.toolName}:${digest}`;
        if (deps.grants.view().hasGrant(key)) return { policy, key };
        if (deps.grants.view().recentlyDenied(key)) throw new Error('TOOL_ACCESS_DENIED');
        const approver = deps.approver();
        if (deps.unattended() || !approver) throw new Error('TOOL_ACCESS_APPROVER_REQUIRED');
        const args = scope.args ?? {};
        const computer = scope.toolName === 'mcp__happy__local_tool_control' && target.tool === 'buzzni.computer-control'
            && args.action === 'run' && typeof args.operation === 'string'
            && ['windows', 'snapshot', 'click', 'typeText', 'endSession'].includes(args.operation);
        if (computer && policy.orgUnconfirmed && !rechecked) {
            const retry = deps.recheckComputerPolicy?.();
            if (retry) {
                const revision = deps.grants.revision();
                await retry;
                if (revision !== deps.grants.revision()) throw new Error('TOOL_ACCESS_CHANGED');
                // Rebuild the grant keys and execution guard from the same post-lookup policy.
                return authorize(scope, signal, chrome, true);
            }
        }
        const operationKey = computer && policy.mayUseComputer === true && typeof target.machine === 'string'
            && target.machine && args.extensionId === target.tool
            ? 'protected-tool:' + scope.toolName + ':' + createHash('sha256').update(JSON.stringify([
                'computer-operation-v1', scope.toolName, scope.binding, target,
                Object.keys(args).filter(name => name !== 'parameters').sort().map(name => [name, args[name]]), policyRevision,
            ])).digest('hex') : null;
        if (computer) {
            const general = target.generalControl === true;
            const operationGranted = operationKey && deps.grants.view().hasGrant(operationKey);
            const reason = policy.orgUnconfirmed ? 'org_unconfirmed' : !policy.mayUseComputer ? 'policy_ask'
                : general ? 'setting' : operationGranted ? 'operation_grant'
                : deps.grants.list().some(grant => grant.key.startsWith('protected-tool:' + scope.toolName + ':'))
                    ? 'scope_mismatch' : 'no_grant';
            logger.debug('[computer-policy]', { operation: args.operation, general, rechecked, reason });
            if (general && policy.mayUseComputer) return { policy, key: null };
            if (operationKey && operationGranted) return { policy, key: operationKey };
        }
        const parsedChromeRevision = chromePolicyRevision.safeParse(policy.chromeRevision);
        const chromeBasicGrant = chrome && policy.mayRememberChrome && parsedChromeRevision.success
            ? { generation: chrome.current.generation, policyRevision: parsedChromeRevision.data } : undefined;
        const savedRevision = chrome?.current.policyRevision;
        if (chromeBasicGrant && savedRevision) {
            const savedGrant = { ...chromeBasicGrant, policyRevision: savedRevision };
            if (chromeGrantCurrent(savedGrant, policy)) return { policy, key: null, chromeBasicGrant: savedGrant };
        }
        const revision = deps.grants.revision();
        const controller = new AbortController();
        pending.add(controller);
        const abort = () => controller.abort();
        signal.addEventListener('abort', abort, { once: true });
        let timeout = false;
        const timer = setTimeout(() => { timeout = true; controller.abort(); }, deps.timeoutMs ?? APPROVAL_TIMEOUT_MS);
        let rejectAbort!: () => void;
        const cancelled = new Promise<never>((_, reject) => {
            rejectAbort = () => reject(new Error(timeout ? 'TOOL_ACCESS_APPROVAL_TIMEOUT' : 'TOOL_ACCESS_CANCELLED'));
            controller.signal.addEventListener('abort', rejectAbort, { once: true });
        });
        try {
            const answer = await Promise.race([approver.requestPolicyApproval({
                id: `protected-tool-${randomUUID()}`, toolName: scope.toolName,
                args: { toolAccessVersion: 1, boundary: 'host', target, operation: scope.args ?? {}, ...(operationKey ? { computerOperationVersion: 1 } : {}), ...(chromeBasicGrant ? { chromeBasicAccessVersion: 1 } : {}) },
                policy: { reasonCode: 'protected_tool_access', ruleId: 'builtin:protected_tool_access', humanOnly: true, grantOffer: 'session' },
                signal: controller.signal,
            }), cancelled]);
            if (disposed || signal.aborted || controller.signal.aborted) throw new Error('TOOL_ACCESS_CANCELLED');
            const currentPolicy = deps.checkPolicy?.(scope) ?? DEFAULT_POLICY;
            if (currentPolicy.revision !== policyRevision || (chromeBasicGrant && !chromeGrantCurrent(chromeBasicGrant, currentPolicy))) throw new Error('TOOL_ACCESS_POLICY_CHANGED');
            if (deps.grants.revision() !== revision) throw new Error('TOOL_ACCESS_CHANGED');
            if (!answer.approved) { deps.grants.recordDenial(key); throw new Error('TOOL_ACCESS_DENIED'); }
            if (answer.hostToolConsentVersion !== 1) throw new Error('TOOL_ACCESS_CLIENT_UPDATE_REQUIRED');
            if (chrome && chromeBasicGrant && answer.chromeBasicAccessConsent === 1) {
                await Promise.race([chrome.remember(chromeBasicGrant, controller.signal), cancelled]);
                return { policy, key: null, chromeBasicGrant };
            }
            if (operationKey && answer.policyGrant === 'session' && answer.computerOperationConsent === 1) {
                if (currentPolicy.mayUseComputer !== true) throw new Error('TOOL_ACCESS_POLICY_CHANGED');
                deps.grants.grant([operationKey], revision);
                return { policy, key: operationKey };
            }
            if (answer.policyGrant === 'session') { deps.grants.grant([key], revision); return { policy, key }; }
            return { policy, key: null };
        } finally {
            clearTimeout(timer);
            signal.removeEventListener('abort', abort);
            controller.signal.removeEventListener('abort', rejectAbort);
            pending.delete(controller);
        }
    };
    return {
        authorize: async (scope: ProtectedToolScope, signal: AbortSignal) => (await authorize(scope, signal)).key,
        async run<T>(scope: ProtectedToolScope, signal: AbortSignal, work: (approvedScope: ProtectedToolScope, assertCurrent: () => void, signal: AbortSignal, chromeBasicGrant?: ChromeBasicGrant) => Promise<T>, chrome?: ChromeContinuingAccess): Promise<T> {
            scope = snapshotScope(scope);
            const revision = deps.grants.revision();
            signal = AbortSignal.any([signal, lifetime.signal]);
            const { policy, key: grantKey, chromeBasicGrant } = await authorize(scope, signal, chrome);
            const assertCurrent = () => {
            if (disposed || signal.aborted) throw new Error('TOOL_ACCESS_CANCELLED');
            const currentPolicy = deps.checkPolicy?.(scope) ?? DEFAULT_POLICY;
            if ((grantKey !== null && !deps.grants.view().hasGrant(grantKey)) || deps.grants.revision() !== revision
                || (scope.target.tool === 'buzzni.computer-control' && currentPolicy.mayUseComputer !== policy.mayUseComputer)
                || currentPolicy.revision !== policy.revision || (chromeBasicGrant && (currentPolicy.chromeRevision !== policy.chromeRevision
                    || !chromeGrantCurrent(chromeBasicGrant, currentPolicy)))) throw new Error('TOOL_ACCESS_CHANGED');
            };
            assertCurrent();
            return work(scope, assertCurrent, signal, chromeBasicGrant);
        },
        dispose() { disposed = true; lifetime.abort(); for (const controller of pending) controller.abort(); pending.clear(); },
    };
}

function chromeGrantCurrent(grant: ChromeBasicGrant, policy: ProtectedToolPolicy): boolean {
    return policy.mayRememberChrome === true && (grant.policyRevision === policy.chromeRevision
        || grant.policyRevision === GENERAL_CHROME_APPROVAL || grant.policyRevision === SETTINGS_CHROME_APPROVAL || grant.policyRevision === policy.previousChromeRevision);
}

function snapshotScope(scope: ProtectedToolScope): ProtectedToolScope {
    if (!scope.toolName || !scope.binding || !scope.target || Object.keys(scope.target).length > 32
        || Object.values(scope.target).some(value => value !== null && !['string', 'number', 'boolean'].includes(typeof value))) throw new Error('TOOL_ACCESS_INVALID_SCOPE');
    const encoded = JSON.stringify(scope, (_key, value) => {
        if (typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint'
        || (typeof value === 'number' && !Number.isFinite(value))) throw new Error('TOOL_ACCESS_INVALID_SCOPE');
        return value;
    });
    if (encoded.length > 16000) throw new Error('TOOL_ACCESS_INVALID_SCOPE');
    return JSON.parse(encoded) as ProtectedToolScope;
}

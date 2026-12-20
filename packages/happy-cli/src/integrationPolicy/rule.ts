/**
 * This session's organization integration rule (aplus-dev-studio-desktop specs/org-integration-control R8a·R16).
 *
 * Studio sends `integrationPolicy` on `/api/me/mcp-config` only for an account under integration control;
 * no field means unrestricted. The session process asks that endpoint at start and every turn, so the
 * rule is kept here for the process and read by whatever launches or calls an integration. A lost or
 * unreadable answer keeps the last rule; the last rule is also kept on disk per account, so a session
 * that starts while Studio is unreachable keeps it. One that never received a rule runs unrestricted,
 * as a lost connection does not stop work (the requirements layer's decision, ADR-083).
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { configuration } from '@/configuration';
import type { LaunchMcpServer } from '@/aplus/launchMcpServers';
import { accountKeyOf, keptRuleKey, type ControlContext } from '@/orgControl/keptScope';

export type IntegrationRule = { allowed: ReadonlySet<string>; customMcp: boolean };

export type IntegrationPolicyOutcome = { kind: 'response'; body: Record<string, unknown> } | { kind: 'failed' };

/** `account` is the token's account; `key` the kept file, per organization when Studio names it (keptScope). */
type State = { account: string; key: string; rule: IntegrationRule | null };

let state: State | null = null;
/** The servers the last mcp-config answer supplied: a user entry of the same name is not the one Claude runs. */
let saycodeServerNames: ReadonlySet<string> = new Set();

export function noteSaycodeMcpServerNames(names: Iterable<string>): void {
    saycodeServerNames = new Set(names);
}

export function isSaycodeMcpServer(name: string): boolean {
    return saycodeServerNames.has(name);
}

/** The servers Desktop extensions added to this launch (R13), judged at every Claude launch by their extension. */
let launchServers: Readonly<Record<string, LaunchMcpServer>> = {};

export function noteLaunchMcpServers(servers: Record<string, LaunchMcpServer>): void {
    launchServers = { ...servers };
}

export function notedLaunchMcpServers(): Readonly<Record<string, LaunchMcpServer>> {
    return launchServers;
}

export function integrationAllowed(rule: IntegrationRule | null, key: string): boolean {
    return rule === null || rule.allowed.has(key);
}

export function currentIntegrationRule(): IntegrationRule | null {
    return state?.rule ?? null;
}

/** `undefined` when the field is unreadable: the caller keeps what it had. */
function parse(body: Record<string, unknown>): IntegrationRule | null | undefined {
    const field = body.integrationPolicy;
    if (field === undefined) return null;
    if (!field || typeof field !== 'object') return undefined;
    const { version, allowed, customMcp } = field as Record<string, unknown>;
    if (version !== 1 || !Array.isArray(allowed) || !allowed.every((key) => typeof key === 'string') || typeof customMcp !== 'boolean') return undefined;
    return { allowed: new Set(allowed as string[]), customMcp };
}

function fileFor(dir: string, accountKey: string): string {
    return join(dir, `${accountKey}.json`);
}

function readKept(dir: string, accountKey: string): IntegrationRule | null {
    try {
        return parse({ integrationPolicy: JSON.parse(readFileSync(fileFor(dir, accountKey), 'utf8')) }) ?? null;
    } catch {
        return null;
    }
}

function keep(dir: string, accountKey: string, rule: IntegrationRule | null): void {
    try {
        if (!rule) {
            rmSync(fileFor(dir, accountKey), { force: true });
            return;
        }
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        writeFileSync(fileFor(dir, accountKey), JSON.stringify({ version: 1, allowed: [...rule.allowed].sort(), customMcp: rule.customMcp }), { mode: 0o600 });
    } catch {
        // The rule in memory still applies; only the next offline start loses it.
    }
}

/** One mcp-config answer (or its failure) for the account `token` belongs to, in the conversation `context` names. */
export function recordIntegrationPolicy(token: string, outcome: IntegrationPolicyOutcome, dir: string, context: ControlContext = {}): void {
    const account = accountKeyOf(token);
    // A lost answer keeps what this process already follows.
    if (outcome.kind === 'failed' && state?.account === account) return;
    const kept = keptRuleKey(token, outcome, dir, context);
    const key = kept.key;
    if (state?.key !== key) state = { account, key, rule: readKept(dir, key) };
    if (outcome.kind === 'failed') return;
    const next = parse(outcome.body);
    if (next === undefined) return;
    const changed = JSON.stringify(next && [...next.allowed].sort()) !== JSON.stringify(state.rule && [...state.rule.allowed].sort())
        || next?.customMcp !== state.rule?.customMcp;
    state.rule = next;
    if (!changed) return;
    keep(dir, key, next);
    // The account file keeps the last restriction of any organization for a conversation never seen (keptScope).
    if (kept.scoped && next) keep(dir, kept.accountKey, next);
}

/** Beside the requirements state: the root the daemon names for every spawn, else this process's home. */
export function defaultIntegrationPolicyDir(env: NodeJS.ProcessEnv = process.env): string {
    const daemonHome = env.HAPPY_LESSON_DAEMON_HOME?.trim();
    return join(daemonHome ? resolve(daemonHome) : configuration.happyHomeDir, 'integration-policy');
}

export function resetIntegrationPolicyForTest(): void {
    state = null;
    saycodeServerNames = new Set();
    launchServers = {};
}

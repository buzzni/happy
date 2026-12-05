/**
 * Which project environment variables a session's request asked for (aplus-dev-studio
 * specs/agent-harness-f1-cli-env-key-report R1).
 *
 * The daemon writes this report for the runner it starts; the runner checks each name against
 * the environment it actually gives the agent and tells the agent where its keys are. Only names
 * travel — never values. The variable is a spawn seed: the runner keeps it, the agent and any
 * other session never see it (`NON_INHERITABLE_ENV`).
 */
import { nonInheritableEnvEntry } from '@/utils/childEnv'

export const ENV_KEY_REPORT_ENV = 'HAPPY_ENV_KEY_REPORT'

/** `unsafe`: the daemon refuses the name from any request. `filtered`: dropped for another reason. */
export type EnvKeyDropReason = 'unsafe' | 'filtered'

/** `resume`: a resumed or restarted session process, which may have lost keys its first start had. */
export type EnvKeyReportOrigin = 'spawn' | 'resume'

export type EnvKeyReport = {
    passed: string[]
    dropped: Array<{ key: string; reason: EnvKeyDropReason }>
    /** More names than MAX_REPORTED_KEYS were requested; the rest are not listed. */
    truncated: boolean
    origin: EnvKeyReportOrigin
}

const MAX_REPORTED_KEYS = 256
// A name a shell can use. Anything else is left out, so the report can never carry a `${` the
// daemon's variable expansion would treat as a reference and refuse the spawn over.
const REPORTABLE_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/
const PROTOCOL_KEY_PREFIXES = ['HAPPY_', 'SAYCODE_']
const DROP_REASONS: readonly EnvKeyDropReason[] = ['unsafe', 'filtered']
const ORIGINS: readonly EnvKeyReportOrigin[] = ['spawn', 'resume']

/** Saycode's own transport keys ride in the same request but are not project variables. */
function isReportableProjectKey(key: string): boolean {
    if (!REPORTABLE_KEY.test(key)) return false
    const name = key.toUpperCase()
    return !PROTOCOL_KEY_PREFIXES.some((prefix) => name.startsWith(prefix)) && nonInheritableEnvEntry(key) === undefined
}

export function buildEnvKeyReport(input: {
    origin: EnvKeyReportOrigin
    requested: Record<string, string> | undefined
    /** What the daemon passes on from the request; a requested name missing here was dropped. */
    forwarded: Record<string, string>
    isUnsafe: (key: string) => boolean
}): EnvKeyReport {
    const keys = Object.keys(input.requested ?? {}).filter(isReportableProjectKey).sort()
    const listed = keys.slice(0, MAX_REPORTED_KEYS)
    // An unsafe name never carries the request's value, even when the forwarded environment
    // (a resume's inherited daemon environment) has a value of its own under it.
    const reached = (key: string) => !input.isUnsafe(key) && Object.hasOwn(input.forwarded, key)
    return {
        passed: listed.filter(reached),
        dropped: listed.filter((key) => !reached(key))
            .map((key) => ({ key, reason: input.isUnsafe(key) ? 'unsafe' as const : 'filtered' as const })),
        truncated: keys.length > listed.length,
        origin: input.origin,
    }
}

export function encodeEnvKeyReport(report: EnvKeyReport): string {
    return JSON.stringify({ v: 1, ...report })
}

/** The report the daemon left for this runner, or null when there is none (an older daemon) or it is malformed. */
export function readEnvKeyReport(env: NodeJS.ProcessEnv): EnvKeyReport | null {
    const raw = env[ENV_KEY_REPORT_ENV]
    if (raw === undefined) return null
    try {
        const parsed = JSON.parse(raw) as { v?: unknown; passed?: unknown; dropped?: unknown; truncated?: unknown; origin?: unknown }
        if (parsed.v !== 1 || !Array.isArray(parsed.passed) || !Array.isArray(parsed.dropped)) return null
        if (!ORIGINS.includes(parsed.origin as EnvKeyReportOrigin)) return null
        const passed = parsed.passed
        const dropped = parsed.dropped as Array<{ key?: unknown; reason?: unknown }>
        const validName = (key: unknown): key is string => typeof key === 'string' && REPORTABLE_KEY.test(key)
        if (!passed.every(validName)) return null
        if (!dropped.every((entry) => validName(entry?.key) && DROP_REASONS.includes(entry.reason as EnvKeyDropReason))) return null
        return {
            passed,
            dropped: dropped.map((entry) => ({ key: entry.key as string, reason: entry.reason as EnvKeyDropReason })),
            truncated: parsed.truncated === true,
            origin: parsed.origin as EnvKeyReportOrigin,
        }
    } catch {
        return null
    }
}

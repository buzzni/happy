/**
 * Tells the agent which project environment variables are actually in its own process
 * (aplus-dev-studio specs/agent-harness-f1-cli-env-key-report R2·R3).
 *
 * The client's environment guidance can only say a key is "in the process or in a `.env` file":
 * it cannot see what reached the agent. The runner can — it holds the daemon's report of what the
 * request asked for and builds the environment the agent gets. An operational block (a fact, not
 * Saycode behaviour), so it is not under the Saycode instructions switch. Names only, never values.
 */
import type { EnvKeyDropReason, EnvKeyReport } from './envKeyReport'

type MissingReason = EnvKeyDropReason | 'sandbox'

const MISSING_REASON_TEXT: Record<MissingReason, string> = {
    unsafe: 'Saycode never passes this name',
    filtered: 'not passed to this process',
    sandbox: 'this sandboxed session gets no project variables',
}

const NOT_SET_HINT = 'A key that is not under "Set" is not in your process environment. It may still be in a `.env` file the platform '
    + 'wrote in the project workspace; check there instead of telling the user it is missing. Never print a value.'

const backticked = (keys: string[]) => keys.map((key) => `\`${key}\``).join(', ')

export function buildAgentEnvKeyGuidance(input: {
    /** `readEnvKeyReport(process.env)`; null when the daemon sent none. */
    report: EnvKeyReport | null
    /** The environment the agent process gets, after every filter the runner applies. */
    agentEnv: Record<string, string | undefined>
    /** The agent runs in Saycode's process sandbox, which keeps only a fixed set of variables. */
    sandboxed: boolean
}): string | undefined {
    const { report } = input
    if (!report) return undefined
    if (report.passed.length === 0 && report.dropped.length === 0) {
        return report.origin === 'resume'
            ? `# Project environment variables in this process\nNo project environment variables were passed to this resumed process. ${NOT_SET_HINT}`
            : undefined
    }
    const set: string[] = []
    const empty: string[] = []
    // A dropped name the agent has anyway carries a value Saycode (managed credentials) or the machine set.
    const notRequestedValue = report.dropped.filter(({ key }) => input.agentEnv[key] !== undefined).map(({ key }) => key).sort()
    const missing: Array<{ key: string; reason: MissingReason }> = report.dropped.filter(({ key }) => input.agentEnv[key] === undefined)
    for (const key of report.passed) {
        const value = input.agentEnv[key]
        if (value === undefined) missing.push({ key, reason: input.sandboxed ? 'sandbox' : 'filtered' })
        else if (value === '') empty.push(key)
        else set.push(key)
    }
    missing.sort((a, b) => a.key.localeCompare(b.key))
    return [
        '# Project environment variables in this process',
        'Saycode checked which variables this session\'s request asked for reached your process (names only):',
        ...(set.length > 0 ? [`- Set: ${backticked(set)}`] : []),
        ...(empty.length > 0 ? [`- Set but empty: ${backticked(empty)}`] : []),
        ...(notRequestedValue.length > 0 ? [`- Set, but not to the requested value (Saycode or this machine sets it): ${backticked(notRequestedValue)}`] : []),
        ...(missing.length > 0 ? [`- Not in this process: ${missing.map(({ key, reason }) => `\`${key}\` (${MISSING_REASON_TEXT[reason]})`).join(', ')}`] : []),
        ...(report.truncated ? ['More project variables were requested than are listed here.'] : []),
        NOT_SET_HINT,
    ].join('\n')
}

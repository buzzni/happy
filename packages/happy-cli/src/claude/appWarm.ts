/**
 * aplus-dev-studio specs/agent-app-session-prewarm — an agent-app session started ahead of its turn.
 *
 * An app session (claude/appProfile.ts) is run-once: it answers one end-user turn and exits. A warm one is
 * spawned before that turn exists, so it starts without an initial prompt and takes its one turn as the first
 * message the platform sends. Everything the profile fixes is still fixed at spawn; the turn brings only its
 * content and, through the daemon, the end user's MCP caller grant (spec D7).
 */
import type { EnhancedMode } from './loop';

/** Advertised in machine metadata beside `appProfile`; an older daemon would refuse a run-once spawn without a prompt. */
export const APP_WARM_CAPABILITY = { version: 1 as const };

export const APP_WARM_ENV = 'HAPPY_INITIAL_APP_WARM';

export type AppWarmSpawnParam = { version: 1 };

/** What a warm session's runner hands its provider loop: the mode fixed at spawn, which its provider starts on. */
export type ClaudeAppWarmStart = { mode: EnhancedMode };

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Throws on anything but `{ version: 1 }`: a dropped request would start a session nobody can give a turn. */
export function parseAppWarm(value: unknown): AppWarmSpawnParam | undefined {
    if (value === undefined) return undefined;
    if (!isPlainObject(value)) throw new Error('App warm must be an object');
    if (Object.keys(value).some(key => key !== 'version')) throw new Error('App warm has an unknown field');
    if (value.version !== 1) throw new Error('App warm version must be 1');
    return { version: 1 };
}

export function appWarmSeed(): Record<string, string> {
    return { [APP_WARM_ENV]: JSON.stringify({ version: 1 }) };
}

/**
 * Read once and delete, like every `HAPPY_INITIAL_` seed. A malformed seed, or one without an app profile,
 * throws: the daemon validated both, and a warm session without its profile would run unrestricted.
 */
export function consumeAppWarmSeed(env: NodeJS.ProcessEnv, appProfile: unknown): AppWarmSpawnParam | null {
    const raw = env[APP_WARM_ENV];
    delete env[APP_WARM_ENV];
    if (raw === undefined) return null;
    let value: unknown;
    try {
        value = JSON.parse(raw);
    } catch {
        throw new Error('App warm seed is not JSON');
    }
    const warm = parseAppWarm(value) ?? null;
    if (warm && !appProfile) throw new Error('A warm session needs an app profile');
    return warm;
}

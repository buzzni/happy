/**
 * aplus-dev-studio specs/agent-app-session-prewarm — an agent-app session started ahead of its turn.
 *
 * An app session (claude/appProfile.ts) is run-once: it answers one end-user turn and exits. A warm one is
 * spawned before that turn exists, so it starts without an initial prompt and takes its one turn as the first
 * message the platform sends. Everything the profile fixes is still fixed at spawn; the turn brings only its
 * content and, through the daemon, the end user's MCP caller grant (spec D7).
 */
import type { EnhancedMode } from './loop';
import type { AppWarmTurnTake } from '@/daemon/appWarmTurnGrants';
import { logger } from '@/ui/logger';

/** Advertised in machine metadata beside `appProfile`; an older daemon would refuse a run-once spawn without a prompt. */
export const APP_WARM_CAPABILITY = { version: 1 as const };

export const APP_WARM_ENV = 'HAPPY_INITIAL_APP_WARM';

export type AppWarmSpawnParam = { version: 1 };

/** The spawn seed: the request, and the capability this launch takes its turn grant with (daemon/appWarmTurnGrants.ts). */
export type AppWarmSeed = { version: 1; launchToken: string };

/** How long the first message waits for its turn grant before the turn ends unrun (spec D7 step 6). */
export const APP_WARM_TURN_GRANT_TIMEOUT_MS = 5_000;
const APP_WARM_TURN_GRANT_POLL_MS = 50;

/**
 * What a warm session's runner hands its provider loop: the mode fixed at spawn, which its provider starts on, and
 * the step that installs the turn's end-user caller grant before the first message reaches the provider.
 */
export type ClaudeAppWarmStart = {
    mode: EnhancedMode;
    /** True once the session's caller grant is the turn's; false when none came in time. */
    takeTurnGrant: () => Promise<boolean>;
};

/** The turn could not get the end user's identity, so it did not run. Ends the run-once session. */
export class AppWarmTurnError extends Error {
    constructor(reason: string) {
        super(`This app session did not get its turn's end-user grant (${reason}); the turn did not run.`);
        this.name = 'AppWarmTurnError';
    }
}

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

export function appWarmSeed(launchToken: string): Record<string, string> {
    return { [APP_WARM_ENV]: JSON.stringify({ version: 1, launchToken }) };
}

/**
 * Read once and delete, like every `HAPPY_INITIAL_` seed. A malformed seed, or one without an app profile,
 * throws: the daemon validated both, and a warm session without its profile would run unrestricted.
 */
export function consumeAppWarmSeed(env: NodeJS.ProcessEnv, appProfile: unknown): AppWarmSeed | null {
    const raw = env[APP_WARM_ENV];
    delete env[APP_WARM_ENV];
    if (raw === undefined) return null;
    let value: unknown;
    try {
        value = JSON.parse(raw);
    } catch {
        throw new Error('App warm seed is not JSON');
    }
    if (!isPlainObject(value)) throw new Error('App warm seed must be an object');
    const { launchToken, ...request } = value;
    parseAppWarm(request);
    if (typeof launchToken !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(launchToken)) {
        throw new Error('App warm seed has no launch capability');
    }
    if (!appProfile) throw new Error('A warm session needs an app profile');
    return { version: 1, launchToken };
}

/**
 * Takes the turn's caller grant from the daemon and makes it the session's (`install`): every MCP config fetch after
 * this one carries the end user. Waits while the daemon has none yet (the platform sends it just before the message)
 * or is briefly unreachable, up to the bound; a refusal ends the wait at once. Every failure is logged, never silent.
 */
export async function installAppWarmTurnGrant(input: {
    take: () => Promise<AppWarmTurnTake | { status: 'unavailable'; error: string }>;
    install: (grant: string) => Promise<void>;
    timeoutMs?: number;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
}): Promise<{ ok: true } | { ok: false; reason: 'refused' | 'timeout' }> {
    const now = input.now ?? Date.now;
    const sleep = input.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    const deadline = now() + (input.timeoutMs ?? APP_WARM_TURN_GRANT_TIMEOUT_MS);
    let lastUnavailable: string | null = null;
    while (true) {
        const taken = await input.take();
        if (taken.status === 'granted') {
            await input.install(taken.grant);
            return { ok: true };
        }
        if (taken.status === 'refused') {
            logger.warn('[app-warm] The daemon refused this session its turn grant; the turn does not run');
            return { ok: false, reason: 'refused' };
        }
        if (taken.status === 'unavailable') lastUnavailable = taken.error;
        if (now() >= deadline) {
            logger.warn(`[app-warm] No turn grant within ${input.timeoutMs ?? APP_WARM_TURN_GRANT_TIMEOUT_MS}ms`
                + `${lastUnavailable ? ` (daemon: ${lastUnavailable})` : ''}; the turn does not run without the end user's identity`);
            return { ok: false, reason: 'timeout' };
        }
        await sleep(APP_WARM_TURN_GRANT_POLL_MS);
    }
}

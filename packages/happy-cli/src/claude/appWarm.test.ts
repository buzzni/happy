import { describe, expect, it, vi } from 'vitest';
import { fstatSync, mkdtempSync, openSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { APP_WARM_ENV, appWarmSeed, consumeAppWarmSeed, installAppWarmTurnGrant, parseAppWarm, takeAppWarmLaunchCapability, takeAppWarmLaunchToken } from './appWarm';
import { APP_WARM_LAUNCH_FD_ENV } from '@/daemon/appWarmTurnGrants';

const appProfile = { version: 1 as const, mcpServers: ['shopping'], systemPrompt: '너는 쇼핑 도우미다.' };

describe('parseAppWarm', () => {
    it('accepts version 1 and nothing else', () => {
        expect(parseAppWarm(undefined)).toBeUndefined();
        expect(parseAppWarm({ version: 1 })).toEqual({ version: 1 });
        expect(() => parseAppWarm({ version: 2 })).toThrow(/version/);
        expect(() => parseAppWarm({ version: 1, prompt: 'x' })).toThrow(/unknown field/);
        expect(() => parseAppWarm(true)).toThrow(/object/);
    });
});

describe('consumeAppWarmSeed', () => {
    it('reads the seed once and deletes it', () => {
        const env: NodeJS.ProcessEnv = { ...appWarmSeed() };

        expect(consumeAppWarmSeed(env, appProfile)).toEqual({ version: 1 });
        expect(APP_WARM_ENV in env).toBe(false);
        expect(consumeAppWarmSeed(env, appProfile)).toBeNull();
    });

    it('refuses a warm session without an app profile', () => {
        expect(() => consumeAppWarmSeed({ ...appWarmSeed() }, undefined)).toThrow(/app profile/);
    });

    it('refuses a malformed seed rather than starting an ordinary session', () => {
        expect(() => consumeAppWarmSeed({ [APP_WARM_ENV]: 'not json' }, appProfile)).toThrow(/JSON/);
        expect(() => consumeAppWarmSeed({ [APP_WARM_ENV]: '{"version":2}' }, appProfile)).toThrow(/version/);
        // The capability never travels in the environment (review 2026-11-30 #1).
        expect(() => consumeAppWarmSeed({ [APP_WARM_ENV]: '{"version":1,"launchToken":"t"}' }, appProfile)).toThrow(/unknown field/);
    });
});

describe('takeAppWarmLaunchToken', () => {
    it('reads the capability off its inherited descriptor once and closes it', async () => {
        const file = join(mkdtempSync(join(tmpdir(), 'app-warm-launch-')), 'pipe');
        writeFileSync(file, 'A'.repeat(43));
        const fd = openSync(file, 'r');
        const env: NodeJS.ProcessEnv = { [APP_WARM_LAUNCH_FD_ENV]: String(fd) };

        await expect(takeAppWarmLaunchToken(env)).resolves.toBe('A'.repeat(43));
        expect(APP_WARM_LAUNCH_FD_ENV in env).toBe(false);
        expect(() => fstatSync(fd)).toThrow();
    });

    it('refuses a warm session that got no capability, and leaves other sessions alone', async () => {
        await expect(takeAppWarmLaunchCapability({}, true)).rejects.toThrow(/launch capability/);
        await expect(takeAppWarmLaunchCapability({}, false)).resolves.toBe('');
    });

    it('has nothing without a descriptor or with a malformed one', async () => {
        await expect(takeAppWarmLaunchToken({})).resolves.toBeNull();
        await expect(takeAppWarmLaunchToken({ [APP_WARM_LAUNCH_FD_ENV]: 'x' })).resolves.toBeNull();
        await expect(takeAppWarmLaunchToken({ [APP_WARM_LAUNCH_FD_ENV]: '1' })).resolves.toBeNull();
    });
});

// spec D7 step 4-6: the grant comes from the daemon, within a bound, or the turn does not run.
describe('installAppWarmTurnGrant', () => {
    const clock = () => {
        let now = 0;
        return { now: () => now, sleep: async (ms: number) => { now += ms; } };
    };
    const installInto = (env: NodeJS.ProcessEnv) => async (grant: string) => { env.HAPPY_APLUS_MCP_CALLER_GRANT = grant; };

    it('waits while the daemon has no grant yet, then installs it as the session caller grant', async () => {
        const env: NodeJS.ProcessEnv = { HAPPY_APLUS_MCP_CALLER_GRANT: 'spawn-grant-without-end-user' };
        const take = vi.fn()
            .mockResolvedValueOnce({ status: 'pending' })
            .mockResolvedValueOnce({ status: 'granted', grant: 'end-user-grant' });

        await expect(installAppWarmTurnGrant({ take, install: installInto(env), ...clock() })).resolves.toEqual({ ok: true });
        expect(env.HAPPY_APLUS_MCP_CALLER_GRANT).toBe('end-user-grant');
        expect(take).toHaveBeenCalledTimes(2);
    });

    it('gives up at the bound and leaves the spawn grant alone', async () => {
        const env: NodeJS.ProcessEnv = { HAPPY_APLUS_MCP_CALLER_GRANT: 'spawn-grant-without-end-user' };
        const take = vi.fn().mockResolvedValue({ status: 'pending' });

        await expect(installAppWarmTurnGrant({ take, install: installInto(env), ...clock() })).resolves.toEqual({ ok: false, reason: 'timeout' });
        expect(env.HAPPY_APLUS_MCP_CALLER_GRANT).toBe('spawn-grant-without-end-user');
        expect(take.mock.calls.length).toBeGreaterThan(10);
    });

    // Review 2026-11-30 #4: the bound holds against a request that never answers, and a grant after it is not used.
    it('gives up at the bound on a request that never answers, and aborts it', async () => {
        const install = vi.fn();
        let seen: AbortSignal | undefined;
        const stalled = vi.fn(({ signal }: { signal: AbortSignal }) => { seen = signal; return new Promise<never>(() => {}); });
        const startedAt = Date.now();

        await expect(installAppWarmTurnGrant({ take: stalled, install, timeoutMs: 100 })).resolves.toEqual({ ok: false, reason: 'timeout' });
        expect(Date.now() - startedAt).toBeLessThan(1_000);
        expect(seen?.aborted).toBe(true);
        expect(install).not.toHaveBeenCalled();
    });

    it('does not install a grant that arrived after the bound', async () => {
        const time = clock();
        const install = vi.fn();
        const late = vi.fn(async () => { await time.sleep(6_000); return { status: 'granted' as const, grant: 'end-user-grant' }; });

        await expect(installAppWarmTurnGrant({ take: late, install, ...time })).resolves.toEqual({ ok: false, reason: 'timeout' });
        expect(install).not.toHaveBeenCalled();
    });

    it('stops at a refusal and keeps asking through an unreachable daemon until the bound', async () => {
        const env: NodeJS.ProcessEnv = {};
        await expect(installAppWarmTurnGrant({ take: vi.fn().mockResolvedValue({ status: 'refused' }), install: installInto(env), ...clock() }))
            .resolves.toEqual({ ok: false, reason: 'refused' });

        const unreachable = vi.fn()
            .mockResolvedValueOnce({ status: 'unavailable', error: 'Request failed: ECONNRESET' })
            .mockResolvedValueOnce({ status: 'granted', grant: 'end-user-grant' });
        await expect(installAppWarmTurnGrant({ take: unreachable, install: installInto(env), ...clock() })).resolves.toEqual({ ok: true });
        expect(env.HAPPY_APLUS_MCP_CALLER_GRANT).toBe('end-user-grant');
    });
});

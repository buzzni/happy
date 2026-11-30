import { describe, expect, it, vi } from 'vitest';
import { APP_WARM_ENV, appWarmSeed, consumeAppWarmSeed, installAppWarmTurnGrant, parseAppWarm } from './appWarm';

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
        const env: NodeJS.ProcessEnv = { ...appWarmSeed('launch-token') };

        expect(consumeAppWarmSeed(env, appProfile)).toEqual({ version: 1, launchToken: 'launch-token' });
        expect(APP_WARM_ENV in env).toBe(false);
        expect(consumeAppWarmSeed(env, appProfile)).toBeNull();
    });

    it('refuses a warm session without an app profile', () => {
        expect(() => consumeAppWarmSeed({ ...appWarmSeed('launch-token') }, undefined)).toThrow(/app profile/);
    });

    it('refuses a malformed seed rather than starting an ordinary session', () => {
        expect(() => consumeAppWarmSeed({ [APP_WARM_ENV]: 'not json' }, appProfile)).toThrow(/JSON/);
        expect(() => consumeAppWarmSeed({ [APP_WARM_ENV]: '{"version":2,"launchToken":"t"}' }, appProfile)).toThrow(/version/);
        expect(() => consumeAppWarmSeed({ [APP_WARM_ENV]: '{"version":1}' }, appProfile)).toThrow(/launch/);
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

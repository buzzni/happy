import { describe, expect, it } from 'vitest';
import { APP_WARM_ENV, appWarmSeed, consumeAppWarmSeed, parseAppWarm } from './appWarm';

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
    });
});

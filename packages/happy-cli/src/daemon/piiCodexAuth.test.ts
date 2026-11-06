import { expect, it } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolvePiiCodexLaunch } from './piiCodexAuth';
import type { PiiChildLaunch } from './piiChildBootstrap';

const launch = (root: string): PiiChildLaunch => ({ version: 1, mode: 'host-masking', agent: 'codex',
    projectId: 'project', sessionId: 'session', providerId: 'provider', directory: root, stateRoot: root, state: 'create' });
const auth = (expired = false) => ({ auth_mode: 'chatgpt', tokens: { account_id: 'account',
    access_token: 'synthetic.' + Buffer.from(JSON.stringify({ sub: 'synthetic-user', exp: Math.floor(Date.now() / 1000) + (expired ? -30 : 3600) })).toString('base64url') + '.token' } });
async function fixture(run: (root: string, home: string) => Promise<void>) {
    const root = await mkdtemp(join(tmpdir(), 'pii-selected-auth-')); const home = join(root, '.codex');
    try { await mkdir(home); await writeFile(join(home, 'auth.json'), JSON.stringify(auth()), { mode: 0o600 }); await run(root, home); }
    finally { await rm(root, { recursive: true, force: true }); }
}
it('loads only the explicitly selected daemon personal account into private handoff', () => fixture(async (root, home) => {
    const original = launch(root);
    const value = await resolvePiiCodexLaunch({ launch: original, personalSelected: true, homeDir: root,
        daemonEnvironment: {}, childEnvironment: { CODEX_HOME: home } });
    expect(value.oauth).toMatchObject({ route: 'codex-chatgpt', accountId: 'account' });
    expect(value.oauth!.expiresAt).toBeGreaterThan(Date.now());
    expect(original).not.toHaveProperty('oauth');
}));
it.each(['selection', 'profile', 'auth-path', 'expired', 'file-mode', 'mixed-api-key'])('refuses ambiguous or unusable personal custody: %s', reason => fixture(async (root, home) => {
    if (reason === 'expired') await writeFile(join(home, 'auth.json'), JSON.stringify(auth(true)), { mode: 0o600 });
    if (reason === 'file-mode') { const { chmod } = await import('node:fs/promises'); await chmod(join(home, 'auth.json'), 0o644); }
    await expect(resolvePiiCodexLaunch({ launch: launch(root), personalSelected: reason !== 'selection', homeDir: root,
        daemonEnvironment: {}, childEnvironment: { CODEX_HOME: reason === 'profile' ? '/other/account' : home,
            ...(reason === 'auth-path' ? { CODEX_CLI_AUTH_PATH: '/other/auth.json' } : {}),
            ...(reason === 'mixed-api-key' ? { OPENAI_API_KEY: 'synthetic-conflict' } : {}) } })).rejects.toThrow('pii-provider-auth');
}));
it('keeps API-key execution and non-Codex handoffs outside personal OAuth resolution', () => fixture(async root => {
    const original = launch(root);
    expect(await resolvePiiCodexLaunch({ launch: original, personalSelected: false, homeDir: root,
        daemonEnvironment: {}, childEnvironment: { OPENAI_API_KEY: 'synthetic-key' } })).toBe(original);
    const claude = { ...original, agent: 'claude' as const };
    expect(await resolvePiiCodexLaunch({ launch: claude, personalSelected: false, homeDir: root,
        daemonEnvironment: {}, childEnvironment: {} })).toBe(claude);
}));

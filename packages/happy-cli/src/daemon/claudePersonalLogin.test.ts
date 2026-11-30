import { afterEach, describe, expect, it } from 'vitest';
import { chmod, link, mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { groupAccountIdentity } from './aiCredentialGroupAdapters';
import { readClaudePersonalLogin } from './claudePersonalLogin';
import { serializeAppliedClaudeProvenance, serializeInvalidatedClaudeProvenance } from './aiCredentialProvenance';

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
const now = 1_800_000_000_000;

async function fixture() {
    const home = await mkdtemp(join(tmpdir(), 'claude-personal-')); roots.push(home);
    await mkdir(join(home, '.claude')); await mkdir(join(home, '.happy'));
    const credentials = join(home, '.claude', '.credentials.json'), config = join(home, '.claude.json');
    const writeCredentials = async (oauth: Record<string, unknown> = {}) => {
        await rm(credentials, { force: true });
        await writeFile(credentials, JSON.stringify({ claudeAiOauth: { accessToken: 'sk-ant-oat01-synthetic-personal', refreshToken: 'sk-ant-ort01-never-read',
            expiresAt: now + 3_600_000, scopes: ['user:inference', 'user:profile', 'user:sessions:claude_code'], ...oauth } }), { mode: 0o600 });
        await chmod(credentials, 0o600);
    };
    const writeConfig = async (account: Record<string, unknown> = {}) => writeFile(config, JSON.stringify({ oauthAccount: {
        emailAddress: 'person@example.com', organizationUuid: 'personal-org', ...account } }), { mode: 0o600 });
    await writeCredentials(); await writeConfig();
    const provenance = async (recorded: number, current: number, identity: [string, string, string]) => {
        await writeFile(join(home, '.happy', 'ai-credential-provenance.json'), serializeAppliedClaudeProvenance({ generation: recorded,
            companyId: 'company', bundleId: 'bundle', bundleVersion: 1, identities: [JSON.stringify(identity)] }));
        await writeFile(join(home, '.happy', 'ai-credential-apply-generations.json'), JSON.stringify({ version: 1, generations: { claude: current } }));
    };
    const read = (env: Record<string, string | undefined> = {}, platform: NodeJS.Platform = 'linux') => readClaudePersonalLogin({ homeDir: home, env, platform, now: () => now });
    return { home, credentials, config, writeCredentials, writeConfig, provenance, read };
}

describe("positive proof of the machine owner's own Claude login", () => {
    it('reads the native login with its identity and never its refresh credential', async () => {
        const f = await fixture(), login = await f.read();
        expect(login).toMatchObject({ accessToken: 'sk-ant-oat01-synthetic-personal', expiresAt: now + 3_600_000 });
        expect(login!.accountRef).toMatch(/^[a-f0-9]{64}$/);
        expect(JSON.stringify(login)).not.toContain('never-read');
        expect(JSON.stringify(login)).not.toContain('person@example.com');
    });
    it('follows the same credential directory overrides as the native CLI', async () => {
        const f = await fixture(), secure = join(f.home, 'secure'); await mkdir(secure);
        await writeFile(join(secure, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'sk-ant-oat01-secure-dir', expiresAt: now + 3_600_000,
            scopes: ['user:inference', 'user:profile'] } }), { mode: 0o600 });
        expect((await f.read({ CLAUDE_SECURESTORAGE_CONFIG_DIR: secure }))?.accessToken).toBe('sk-ant-oat01-secure-dir');
        expect(await f.read({ CLAUDE_SECURESTORAGE_CONFIG_DIR: 'relative' })).toBeNull();
    });
    it.each(['win32'] as const)('has no proof on %s (Windows custody is separate)', async platform => {
        const f = await fixture(); expect(await f.read({}, platform)).toBeNull();
    });
    it.each([
        ['expired', { expiresAt: now - 1 }], ['about to expire', { expiresAt: now + 30_000 }],
        ['setup-token shaped', { scopes: ['user:inference'] }], ['missing scopes', { scopes: undefined }],
        ['unknown-only scopes', { scopes: ['custom:scope'] }], ['missing inference scope', { scopes: ['user:profile', 'user:sessions:claude_code'] }],
        ['malformed scope element', { scopes: ['user:inference', 'user:profile', 7] }],
        ['non-printable token', { accessToken: 'bad token' }], ['missing token', { accessToken: undefined }],
    ])('refuses a %s credential', async (_name, oauth) => {
        const f = await fixture(); await f.writeCredentials(oauth); expect(await f.read()).toBeNull();
    });
    it.each([
        ['managed setup-token slot', { emailAddress: 'slot-1@setup-token.local' }], ['missing organisation', { organizationUuid: undefined }],
        ['missing email', { emailAddress: undefined }],
    ])('refuses a %s identity', async (_name, account) => {
        const f = await fixture(); await f.writeConfig(account); expect(await f.read()).toBeNull();
    });
    it('refuses an organisation account the credential journal or applied provenance owns', async () => {
        const f = await fixture(), identity = groupAccountIdentity('claude', { email: 'person@example.com', organizationUuid: 'personal-org' } as never);
        await writeFile(join(f.home, '.happy', 'ai-credential-groups.json'), JSON.stringify({ version: 1, entries: [
            { provider: 'claude', pending: false, desired: [], owned: [identity], managed: [] }] }));
        expect(await f.read()).toBeNull();
        await writeFile(join(f.home, '.happy', 'ai-credential-groups.json'), JSON.stringify({ version: 1, entries: [] }));
        expect(await f.read()).not.toBeNull();
        await f.provenance(3, 3, ['PERSON@example.com', 'personal-org', 'Person Org']);
        expect(await f.read()).toBeNull();
        await f.provenance(3, 3, ['other@example.com', 'company-org', 'Company']);
        expect(await f.read()).not.toBeNull(); // an active record of another organisation's accounts
    });
    it.each([
        ['an apply in progress', async (f: Awaited<ReturnType<typeof fixture>>) => {
            await writeFile(join(f.home, '.happy', 'ai-credential-provenance.json'), serializeInvalidatedClaudeProvenance(4));
            await writeFile(join(f.home, '.happy', 'ai-credential-apply-generations.json'), JSON.stringify({ version: 1, generations: { claude: 4 } })); }],
        ['a stale generation', async (f: Awaited<ReturnType<typeof fixture>>) => f.provenance(3, 4, ['other@example.com', 'company-org', 'Company'])],
        ['a lost provenance write after an apply', async (f: Awaited<ReturnType<typeof fixture>>) => {
            await writeFile(join(f.home, '.happy', 'ai-credential-apply-generations.json'), JSON.stringify({ version: 1, generations: { claude: 2 } })); }],
        ['an incomplete record', async (f: Awaited<ReturnType<typeof fixture>>) => {
            await writeFile(join(f.home, '.happy', 'ai-credential-provenance.json'), JSON.stringify({ version: 1, claude: { state: 'applied', generation: 3 } }));
            await writeFile(join(f.home, '.happy', 'ai-credential-apply-generations.json'), JSON.stringify({ version: 1, generations: { claude: 3 } })); }],
    ])('refuses when provenance is %s, since org ownership is then unknown', async (_name, arrange) => {
        const f = await fixture(); await arrange(f); expect(await f.read()).toBeNull();
    });
    it.each([['pending', true], ['unknown', undefined]])('refuses a %s journal entry as evidence of who owns the login', async (_name, pending) => {
        const f = await fixture();
        await writeFile(join(f.home, '.happy', 'ai-credential-groups.json'), JSON.stringify({ version: 1, entries: [
            { provider: 'claude', pending, desired: [], owned: [], managed: [] }] }));
        expect(await f.read()).toBeNull();
    });
    it('refuses an oversized private file instead of reading past its declared bound', async () => {
        const f = await fixture();
        await rm(f.credentials); await writeFile(f.credentials, JSON.stringify({ claudeAiOauth: { accessToken: 'sk-ant-oat01-synthetic-personal',
            expiresAt: now + 3_600_000, scopes: ['user:inference', 'user:profile'], padding: 'x'.repeat(70_000) } }), { mode: 0o600 });
        expect(await f.read()).toBeNull();
    });
    it.each(['journal', 'provenance'])('refuses when the %s is unreadable as evidence', async name => {
        const f = await fixture();
        await writeFile(join(f.home, '.happy', name === 'journal' ? 'ai-credential-groups.json' : 'ai-credential-provenance.json'), '{not json');
        expect(await f.read()).toBeNull();
    });
    it.skipIf(process.platform === 'win32')('refuses links, shared permissions and another owner of the private file', async () => {
        const f = await fixture(), elsewhere = join(f.home, 'elsewhere.json');
        await chmod(f.credentials, 0o640); expect(await f.read()).toBeNull();
        await f.writeCredentials(); await link(f.credentials, join(f.home, 'second-link')); expect(await f.read()).toBeNull();
        await rm(join(f.home, 'second-link'));
        await f.writeCredentials(); await rm(f.credentials, { force: true });
        await writeFile(elsewhere, '{}', { mode: 0o600 }); await symlink(elsewhere, f.credentials); expect(await f.read()).toBeNull();
        await rm(f.credentials); await f.writeCredentials(); await chmod(f.config, 0o666); expect(await f.read()).toBeNull();
    });
});

describe('macOS: a fresh Keychain read through the optional cswap active-credential contract', () => {
    const answer = (nonce: string, patch: Record<string, unknown> = {}) => JSON.stringify({ version: 1, nonce, source: 'keychain', degraded: false,
        email: 'person@example.com', organizationUuid: 'personal-org', accessToken: 'sk-ant-oat01-keychain-personal', expiresAt: now + 3_600_000,
        scopes: ['user:inference', 'user:profile'], ...patch });
    async function mac(respond: (nonce: string) => string | Promise<string>) {
        const f = await fixture(); await rm(f.credentials); // macOS never reads the plaintext credential file
        const calls: string[][] = [];
        const cswap = async (args: string[]) => { calls.push(args); return respond(args[args.indexOf('--nonce') + 1]); };
        return { ...f, calls, read: () => readClaudePersonalLogin({ homeDir: f.home, env: {}, platform: 'darwin', now: () => now, cswap }) };
    }
    it('accepts only a fresh Keychain read bound to the request nonce and the profile identity', async () => {
        const f = await mac(nonce => answer(nonce)), login = await f.read();
        expect(login).toMatchObject({ accessToken: 'sk-ant-oat01-keychain-personal', expiresAt: now + 3_600_000 });
        expect(f.calls).toHaveLength(1);
        expect(f.calls[0].slice(0, 2)).toEqual(['active-credential', '--nonce']);
        expect(f.calls[0][2]).toMatch(/^[A-Za-z0-9_-]{43}$/);
    });
    it.each([
        ['a replayed answer', () => answer('x'.repeat(43))],
        ['a plaintext-file source', (nonce: string) => answer(nonce, { source: 'file' })],
        ['a degraded read', (nonce: string) => answer(nonce, { degraded: true })],
        ['another identity than the profile', (nonce: string) => answer(nonce, { email: 'other@example.com' })],
        ['a setup-token shaped credential', (nonce: string) => answer(nonce, { scopes: ['user:inference'] })],
        ['an expiring credential', (nonce: string) => answer(nonce, { expiresAt: now + 1000 })],
        ['a refusal code', () => JSON.stringify({ version: 1, error: 'active_credential_keychain_unavailable' })],
        ['an older cswap without the command', () => { throw new Error('unrecognized arguments'); }],
        ['non-JSON output', () => 'not json'],
    ])('refuses %s', async (_name, respond) => {
        expect(await (await mac(respond)).read()).toBeNull();
    });
    it('still refuses an organisation-owned identity after a fresh read', async () => {
        const f = await mac(nonce => answer(nonce));
        await f.provenance(5, 5, ['person@example.com', 'personal-org', 'Org']);
        expect(await f.read()).toBeNull();
    });
    it('has no macOS proof without the cswap executor', async () => {
        const f = await fixture();
        expect(await readClaudePersonalLogin({ homeDir: f.home, env: {}, platform: 'darwin', now: () => now })).toBeNull();
    });
});

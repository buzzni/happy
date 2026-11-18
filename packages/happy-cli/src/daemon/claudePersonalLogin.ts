import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { groupAccountIdentity } from './aiCredentialGroupAdapters';
import { readActiveClaudeProvenance } from './aiCredentialProvenance';
import { managedSetupTokenId } from './claudeSetupToken';

/** The selected login's identity and current access token. The refresh credential is never read into it. */
export type ClaudePersonalLogin = { accountRef: string; accessToken: string; expiresAt: number };
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
// Scopes an interactive native login carries; a setup-token holds inference alone.
const INTERACTIVE_SCOPES = ['user:inference', 'user:profile'];

/** No-follow, single-link, owner-only file read to at most `limit` bytes, even if it grows after fstat.
 * Every returned buffer is zeroed by the caller. ENOENT is distinguished for optional files.
 */
async function readOwned(path: string, secret: boolean, limit: number, owned: Buffer[]): Promise<Buffer | 'missing'> {
    let handle;
    try { handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing'; throw error; }
    try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit || stat.uid !== process.getuid?.()
            || (secret ? (stat.mode & 0o777) !== 0o600 : (stat.mode & 0o022) !== 0)) throw new Error('claude-personal-file');
        const buffer = Buffer.alloc(limit + 1); owned.push(buffer);
        let length = 0;
        while (length <= limit) {
            const { bytesRead } = await handle.read(buffer, length, limit + 1 - length, length);
            if (!bytesRead) break;
            length += bytesRead;
        }
        if (length > limit) throw new Error('claude-personal-file');
        return buffer.subarray(0, length);
    } finally { await handle.close(); }
}

/** Accounts an organisation apply owns or installed on this machine are never "this machine's own login".
 * An unfinished journal entry or a provenance record that is not active for the current apply generation
 * leaves ownership unknown, which is not evidence of a personal login.
 */
async function organisationOwned(homeDir: string, email: string, organization: string, owned: Buffer[]): Promise<boolean> {
    const journal = await readOwned(join(homeDir, '.happy', 'ai-credential-groups.json'), false, 4 * 1024 * 1024, owned);
    if (journal !== 'missing') {
        const value: unknown = JSON.parse(journal.toString('utf8'));
        if (!object(value) || value.version !== 1 || !Array.isArray(value.entries)) throw new Error('claude-personal-journal');
        const identity = groupAccountIdentity('claude', { email, organizationUuid: organization });
        for (const entry of value.entries) {
            if (!object(entry) || (entry.provider !== 'claude' && entry.provider !== 'codex')) throw new Error('claude-personal-journal');
            if (entry.provider !== 'claude') continue;
            if (entry.pending !== false) throw new Error('claude-personal-journal');
            for (const field of ['desired', 'owned', 'managed', 'managedHeld'] as const) {
                const ids = entry[field];
                if (ids === undefined && field === 'managedHeld') continue;
                if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string')) throw new Error('claude-personal-journal');
                if (ids.includes(identity)) return true;
            }
        }
    }
    const read = async (path: string) => {
        const bytes = await readOwned(path, false, 1024 * 1024, owned);
        if (bytes === 'missing') throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        return bytes.toString('utf8');
    };
    const provenance = await readOwned(join(homeDir, '.happy', 'ai-credential-provenance.json'), false, 1024 * 1024, owned);
    const generations = await readOwned(join(homeDir, '.happy', 'ai-credential-apply-generations.json'), false, 1024 * 1024, owned);
    if (provenance === 'missing') {
        if (generations === 'missing') return false; // No organisation apply was ever reserved here.
        const value: unknown = JSON.parse(generations.toString('utf8'));
        if (!object(value) || value.version !== 1 || !object(value.generations)) throw new Error('claude-personal-provenance');
        if (value.generations.claude !== undefined) throw new Error('claude-personal-provenance'); // An apply whose record was lost.
        return false;
    }
    const active = await readActiveClaudeProvenance({ homeDir, readFile: read });
    if (!active) throw new Error('claude-personal-provenance');
    return [...active.identities].some(row => {
        const [knownEmail, knownOrganization] = JSON.parse(row) as [string, string, string];
        return knownEmail.toLowerCase() === email.toLowerCase() && knownOrganization === organization;
    });
}

/** Positive proof for an explicit `machine-personal` Claude selection: the native login of the daemon owner, which no
 * organisation apply owns. Linux reads the native credential file; macOS asks the optional `cswap active-credential`
 * contract for a fresh read of the active profile's Keychain item (never its plaintext fallback, a degraded read or a
 * backup), bound to a request nonce and the profile identity. No capture, switch, write or refresh. `null` means
 * unproven; callers must refuse rather than substitute another credential.
 */
export async function readClaudePersonalLogin(input: { homeDir: string; env: Record<string, string | undefined>; platform?: NodeJS.Platform; now?: () => number;
    /** Runs `cswap <args>` and returns stdout; required for the macOS proof. */
    cswap?: (args: string[]) => Promise<string> }): Promise<ClaudePersonalLogin | null> {
    const owned: Buffer[] = [];
    try {
        const platform = input.platform ?? process.platform;
        if ((platform !== 'linux' && platform !== 'darwin') || !isAbsolute(input.homeDir)) return null;
        const configDir = input.env.CLAUDE_CONFIG_DIR || undefined;
        const credentialDir = input.env.CLAUDE_SECURESTORAGE_CONFIG_DIR || configDir || join(input.homeDir, '.claude');
        if (!isAbsolute(credentialDir) || (configDir && !isAbsolute(configDir))) return null;
        const config = await readOwned(configDir ? join(configDir, '.claude.json') : join(input.homeDir, '.claude.json'), false, 16 * 1024 * 1024, owned);
        if (config === 'missing') return null;
        const settings: unknown = JSON.parse(config.toString('utf8'));
        const account = object(settings) && object(settings.oauthAccount) ? settings.oauthAccount : null;
        const email = account?.emailAddress, organization = account?.organizationUuid;
        if (typeof email !== 'string' || !email.includes('@') || /@setup-token\.local$/i.test(email) || managedSetupTokenId(email) !== null
            || typeof organization !== 'string' || !organization) return null;
        let oauth: Record<string, unknown> | null;
        if (platform === 'darwin') {
            if (!input.cswap) return null;
            const nonce = randomBytes(32).toString('base64url');
            const answer: unknown = JSON.parse(await input.cswap(['active-credential', '--nonce', nonce]));
            if (!object(answer) || answer.version !== 1 || answer.nonce !== nonce || answer.source !== 'keychain' || answer.degraded !== false
                || answer.email !== email || answer.organizationUuid !== organization) return null;
            oauth = { accessToken: answer.accessToken, expiresAt: answer.expiresAt, scopes: answer.scopes };
        } else {
            const credentials = await readOwned(join(credentialDir, '.credentials.json'), true, 65536, owned);
            if (credentials === 'missing') return null;
            const stored: unknown = JSON.parse(credentials.toString('utf8'));
            oauth = object(stored) && object(stored.claudeAiOauth) ? stored.claudeAiOauth : null;
        }
        const now = (input.now ?? Date.now)();
        if (!oauth || typeof oauth.accessToken !== 'string' || !/^[\x21-\x7e]{1,16384}$/.test(oauth.accessToken)
            || typeof oauth.expiresAt !== 'number' || !Number.isFinite(oauth.expiresAt) || oauth.expiresAt <= now + 60_000
            || !Array.isArray(oauth.scopes) || oauth.scopes.some(scope => typeof scope !== 'string' || !/^[a-z][a-z0-9_:.-]{0,127}$/.test(scope))
            || !INTERACTIVE_SCOPES.every(scope => (oauth.scopes as string[]).includes(scope))) return null;
        if (await organisationOwned(input.homeDir, email, organization, owned)) return null;
        return { accountRef: createHash('sha256').update(JSON.stringify(['claude-personal', email.toLowerCase(), organization])).digest('hex'),
            accessToken: oauth.accessToken, expiresAt: oauth.expiresAt };
    } catch { return null; }
    finally { for (const buffer of owned) buffer.fill(0); }
}

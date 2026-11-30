import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import type { PiiChildLaunch } from './piiChildBootstrap';

/** Read only the daemon's selected file; caller environment cannot choose another account. */
export async function resolvePiiCodexLaunch(input: {
    launch: PiiChildLaunch; personalSelected: boolean; homeDir: string;
    daemonEnvironment: NodeJS.ProcessEnv; childEnvironment: NodeJS.ProcessEnv;
}): Promise<PiiChildLaunch> {
    if (input.launch.agent !== 'codex') return input.launch;
    if (input.childEnvironment.OPENAI_API_KEY?.trim()) {
        if (input.personalSelected || input.launch.oauth) throw new Error('pii-provider-auth');
        return input.launch;
    }
    let bytes: Buffer | undefined;
    try {
        if (!input.personalSelected) throw new Error();
        const home = input.daemonEnvironment.CODEX_HOME || join(input.homeDir, '.codex');
        const file = input.daemonEnvironment.CODEX_CLI_AUTH_PATH || join(home, 'auth.json');
        if (!isAbsolute(home) || !isAbsolute(file)) throw new Error();
        for (const [name, expected] of [['CODEX_HOME', home], ['CODEX_CLI_AUTH_PATH', file]] as const) {
            const supplied = input.childEnvironment[name];
            if (supplied && (!isAbsolute(supplied) || resolve(supplied) !== resolve(expected))) throw new Error();
        }
        const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
        try {
            const stat = await handle.stat();
            if (!stat.isFile() || stat.nlink !== 1 || stat.size > 65536
                || (process.platform !== 'win32' && (stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o600))) throw new Error();
            bytes = await handle.readFile(); if (bytes.length > 65536) throw new Error();
        } finally { await handle.close(); }
        const auth = JSON.parse(bytes.toString('utf8'));
        const { access_token: accessToken, account_id: accountId } = auth.tokens ?? {};
        if (!['chatgpt', 'chatgptAuthTokens'].includes(auth.auth_mode) || auth.OPENAI_API_KEY
            || typeof accessToken !== 'string' || !/^[\x21-\x7e]{1,8192}$/.test(accessToken)
            || typeof accountId !== 'string' || !/^[\x21-\x7e]{1,256}$/.test(accountId)) throw new Error();
        // Expiry is a fail-closed freshness bound, not a local signature/entitlement assertion.
        const claims = JSON.parse(Buffer.from(accessToken.split('.')[1], 'base64url').toString('utf8'));
        if (typeof claims.exp !== 'number' || typeof claims.sub !== 'string' || !/^[\x21-\x7e]{1,256}$/.test(claims.sub)) throw new Error();
        const expiresAt = claims.exp * 1000;
        if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) throw new Error();
        return { ...input.launch, oauth: { route: 'codex-chatgpt', subject: claims.sub, accessToken, accountId, expiresAt } };
    } catch { throw new Error('pii-provider-auth'); }
    finally { bytes?.fill(0); }
}

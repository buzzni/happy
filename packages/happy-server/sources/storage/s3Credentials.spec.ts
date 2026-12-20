/**
 * Which credentials the S3 clients use, and when web-identity credentials are
 * refreshed.
 *
 * The STS exchange itself belongs to the SDK; these tests replace only its
 * `fetchCredentials` and drive everything around it — the selection, the
 * refresh margin, the single in-flight refresh — plus one real minio client
 * signing with the provider, so the hand-off to the SDK is the shipped one.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { Client } from 'minio';
import { IamAwsProvider } from 'minio/dist/esm/IamAwsProvider.mjs';
import { Credentials } from 'minio/dist/esm/Credentials.mjs';
import {
    EarlyRefreshIamAwsProvider,
    S3_CREDENTIAL_REFRESH_MARGIN_MS,
    s3CredentialMode,
    s3CredentialOptions,
} from './s3Credentials';

const MINUTE = 60_000;
const WEB_IDENTITY = { AWS_WEB_IDENTITY_TOKEN_FILE: '/var/run/secrets/eks.amazonaws.com/serviceaccount/token', AWS_ROLE_ARN: 'arn:aws:iam::000000000000:role/fixture' };

/** A provider whose STS call is replaced; each call issues a new key that expires `lifetimeMs` later. */
function stubbedProvider(clock: { now: number }, lifetimeMs = 60 * MINUTE) {
    const provider = new EarlyRefreshIamAwsProvider(S3_CREDENTIAL_REFRESH_MARGIN_MS, () => clock.now);
    let issued = 0;
    const fetchCredentials = vi.fn(async function (this: { accessExpiresAt: string }) {
        issued += 1;
        this.accessExpiresAt = new Date(clock.now + lifetimeMs).toISOString();
        return new Credentials({ accessKey: `ASIA${issued}`, secretKey: `secret-${issued}`, sessionToken: `token-${issued}` });
    });
    (provider as unknown as { fetchCredentials: typeof fetchCredentials }).fetchCredentials = fetchCredentials;
    return { provider, fetchCredentials };
}

describe('choosing S3 credentials', () => {
    it('uses static keys whenever both are set, even with web identity present', () => {
        const env = { S3_ACCESS_KEY: 'AKIAFIXTURE', S3_SECRET_KEY: 'fixture', ...WEB_IDENTITY };
        expect(s3CredentialMode(env)).toBe('static');
        const factory = vi.fn();
        expect(s3CredentialOptions(env, factory)).toEqual({ accessKey: 'AKIAFIXTURE', secretKey: 'fixture' });
        expect(factory).not.toHaveBeenCalled();
    });

    it('uses web identity when the keys are empty or absent', () => {
        for (const keys of [{}, { S3_ACCESS_KEY: '', S3_SECRET_KEY: '' }, { S3_ACCESS_KEY: ' ', S3_SECRET_KEY: 'x' }]) {
            const env = { ...keys, ...WEB_IDENTITY };
            expect(s3CredentialMode(env)).toBe('web-identity');
            const provider = new EarlyRefreshIamAwsProvider();
            const options = s3CredentialOptions(env, () => provider);
            expect(options).toEqual({ credentialsProvider: provider });
            expect(options).not.toHaveProperty('accessKey');
        }
    });

    it('needs both the token file and the role for web identity', () => {
        expect(s3CredentialMode({ AWS_WEB_IDENTITY_TOKEN_FILE: WEB_IDENTITY.AWS_WEB_IDENTITY_TOKEN_FILE })).toBe('none');
        expect(s3CredentialMode({ AWS_ROLE_ARN: WEB_IDENTITY.AWS_ROLE_ARN })).toBe('none');
    });

    it('falls back to the previous behaviour (anonymous) with neither', () => {
        expect(s3CredentialMode({})).toBe('none');
        expect(s3CredentialOptions({})).toEqual({ accessKey: '', secretKey: '' });
    });
});

describe('refreshing web-identity credentials', () => {
    it('relies on SDK internals that still exist', () => {
        expect(new IamAwsProvider({})).toHaveProperty('accessExpiresAt', '');
        // A minio upgrade that renames these would silently disable the margin.
        expect(typeof (IamAwsProvider.prototype as unknown as { fetchCredentials: unknown }).fetchCredentials).toBe('function');
    });

    it('keeps credentials while more than the margin remains, then refreshes', async () => {
        const clock = { now: Date.parse('2026-12-17T00:00:00Z') };
        const { provider, fetchCredentials } = stubbedProvider(clock);

        expect((await provider.getCredentials()).getAccessKey()).toBe('ASIA1');
        clock.now += 39 * MINUTE; // 21 minutes left
        expect((await provider.getCredentials()).getAccessKey()).toBe('ASIA1');
        expect(fetchCredentials).toHaveBeenCalledTimes(1);

        clock.now += 2 * MINUTE; // 19 minutes left: a 15-minute URL signed now would still be safe, but only just
        expect((await provider.getCredentials()).getAccessKey()).toBe('ASIA1');
        await vi.waitFor(async () => expect((await provider.getCredentials()).getAccessKey()).toBe('ASIA2'));
        expect(fetchCredentials).toHaveBeenCalledTimes(2);
    });

    it('serves safe cached keys during a slow refresh and waits near the URL lifetime', async () => {
        const clock = { now: Date.now() };
        const { provider, fetchCredentials } = stubbedProvider(clock);
        const first = await provider.getCredentials();
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        const issue = fetchCredentials.getMockImplementation()!;
        fetchCredentials.mockImplementationOnce(async function (this: { accessExpiresAt: string }) {
            await gate;
            return issue.call(this);
        });
        clock.now += 41 * MINUTE;
        expect(await provider.getCredentials()).toBe(first);
        expect(await provider.getCredentials()).toBe(first);
        clock.now += 4 * MINUTE;
        const waiting = provider.getCredentials();
        release();
        expect((await waiting).getAccessKey()).toBe('ASIA2');
        expect(fetchCredentials).toHaveBeenCalledTimes(2);
    });

    it('never signs with credentials that expire within the margin', async () => {
        const clock = { now: Date.parse('2026-12-17T00:00:00Z') };
        const { provider } = stubbedProvider(clock);
        for (let step = 0; step < 200; step++) {
            const creds = await provider.getCredentials();
            const remaining = Date.parse((provider as unknown as { accessExpiresAt: string }).accessExpiresAt) - clock.now;
            expect(creds.getAccessKey()).toBeTruthy();
            expect(remaining).toBeGreaterThan(15 * MINUTE);
            clock.now += 37_000;
        }
    });

    it('makes one STS call for many concurrent requests', async () => {
        const clock = { now: Date.parse('2026-12-17T00:00:00Z') };
        const { provider, fetchCredentials } = stubbedProvider(clock);
        const all = await Promise.all(Array.from({ length: 20 }, () => provider.getCredentials()));
        expect(new Set(all.map((c) => c.getAccessKey()))).toEqual(new Set(['ASIA1']));
        expect(fetchCredentials).toHaveBeenCalledTimes(1);
    });

    it('keeps serving still-valid credentials when a refresh fails, and fails once they are nearly gone', async () => {
        const clock = { now: Date.parse('2026-12-17T00:00:00Z') };
        const { provider, fetchCredentials } = stubbedProvider(clock);
        await provider.getCredentials();
        fetchCredentials.mockRejectedValue(new Error('Failed to get Credentials: sts unavailable'));

        clock.now += 50 * MINUTE; // 10 minutes left
        expect((await provider.getCredentials()).getAccessKey()).toBe('ASIA1');

        clock.now += 9.5 * MINUTE; // 30 seconds left
        await expect(provider.getCredentials()).rejects.toThrow(/sts unavailable/);
    });

    it('refreshes on the next call when the expiry cannot be read', async () => {
        const clock = { now: Date.parse('2026-12-17T00:00:00Z') };
        const { provider, fetchCredentials } = stubbedProvider(clock);
        fetchCredentials.mockImplementation(async function (this: { accessExpiresAt: string }) {
            this.accessExpiresAt = '';
            return new Credentials({ accessKey: 'ASIAX', secretKey: 's', sessionToken: 't' });
        });
        await provider.getCredentials();
        await provider.getCredentials();
        expect(fetchCredentials).toHaveBeenCalledTimes(2);
    });
});

describe('a minio client signing with web-identity credentials', () => {
    let server: Server;
    let port: number;
    const seen: { authorization?: string; token?: string }[] = [];

    beforeAll(async () => {
        server = createServer((req, res) => {
            seen.push({
                authorization: req.headers.authorization,
                token: req.headers['x-amz-security-token'] as string | undefined,
            });
            res.writeHead(200).end();
        });
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
        port = (server.address() as { port: number }).port;
    });

    afterAll(async () => {
        await new Promise<void>((r) => server.close(() => r()));
    });

    function client(provider: EarlyRefreshIamAwsProvider) {
        return new Client({
            endPoint: '127.0.0.1',
            port,
            useSSL: false,
            region: 'ap-northeast-2',
            ...s3CredentialOptions(WEB_IDENTITY, () => provider),
        });
    }

    it('sends the session token on requests', async () => {
        const { provider } = stubbedProvider({ now: Date.now() });
        await expect(client(provider).bucketExists('fixture')).resolves.toBe(true);
        const last = seen.at(-1)!;
        expect(last.authorization).toContain('Credential=ASIA1/');
        expect(last.token).toBe('token-1');
    });

    it('puts the session token in presigned URLs and POST policies', async () => {
        const { provider } = stubbedProvider({ now: Date.now() });
        const c = client(provider);

        const url = new URL(await c.presignedGetObject('fixture', 'sessions/s/attachments/a.enc', 15 * 60));
        expect(url.searchParams.get('X-Amz-Credential')).toMatch(/^ASIA1\//);
        expect(url.searchParams.get('X-Amz-Security-Token')).toBe('token-1');

        const policy = c.newPostPolicy();
        policy.setBucket('fixture');
        policy.setKey('sessions/s/attachments/b.enc');
        policy.setExpires(new Date(Date.now() + 15 * 60 * 1000));
        const post = await c.presignedPostPolicy(policy);
        expect(post.formData['x-amz-security-token']).toBe('token-1');
        expect(post.formData['x-amz-credential']).toMatch(/^ASIA1\//);
    });
});

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { PrismaClient } from '@prisma/client';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import fastify from 'fastify';
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import type { Fastify } from '@/app/api/types';

/**
 * aplus-dev-studio-desktop specs/org-ip-access-control — end to end through the real auth decorator:
 * the web server pushes an organization account's allowed addresses, then that account's REST calls
 * from elsewhere are refused with the code every client shows as "access restricted".
 */
const state = vi.hoisted(() => {
    process.env.INTERNAL_FEED_TOKEN = 'internal-secret-for-test';
    process.env.HANDY_MASTER_SECRET = 'test-master-secret-not-a-production-key';
    return { client: null as unknown };
});
vi.mock('@/storage/db', () => ({
    get db() { return state.client; },
}));

import { auth } from '@/app/auth/auth';
import { enableAuthentication } from '@/app/api/utils/enableAuthentication';
import { accountRoutes } from '@/app/api/routes/accountRoutes';
import { internalIpAccessRoutes } from '@/app/api/routes/internalIpAccessRoutes';

const ORG_ACCOUNT = 'org-account';
const PERSONAL_ACCOUNT = 'personal-account';
let sql: string;
let app: Fastify;
let orgToken: string;
let personalToken: string;

beforeAll(async () => {
    const require = createRequire(resolve('package.json'));
    sql = (await promisify(execFile)(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'diff', '--from-empty', '--to-schema-datamodel', 'prisma/schema.prisma', '--script'],
        { env: { ...process.env, DATABASE_URL: 'postgresql://unused:unused@localhost:5432/unused' }, maxBuffer: 1024 * 1024 })).stdout;
    await auth.init();
    orgToken = await auth.createToken(ORG_ACCOUNT);
    personalToken = await auth.createToken(PERSONAL_ACCOUNT);
    const instance = fastify();
    instance.setValidatorCompiler(validatorCompiler);
    instance.setSerializerCompiler(serializerCompiler);
    const typed = instance.withTypeProvider<ZodTypeProvider>() as unknown as Fastify;
    enableAuthentication(typed);
    accountRoutes(typed);
    internalIpAccessRoutes(typed);
    await typed.ready();
    app = typed;
});
afterAll(async () => { await app?.close(); });

beforeEach(async () => {
    const pg = new PGlite();
    await pg.exec(sql);
    const client = new PrismaClient({ adapter: new PrismaPGlite(pg) });
    state.client = client;
    for (const id of [ORG_ACCOUNT, PERSONAL_ACCOUNT]) await client.account.create({ data: { id, publicKey: id } });
});

function push(entries: { cidr: string }[] | null, secret = 'internal-secret-for-test', extra: { remoteWorkBlocked?: boolean } = {}) {
    return app.inject({
        method: 'POST', url: '/v1/internal/account-ip-access',
        headers: { 'x-internal-token': secret },
        payload: { accountId: ORG_ACCOUNT, entries, ...extra },
    });
}

function profile(token: string, ip: string) {
    return app.inject({
        method: 'GET', url: '/v1/account/profile',
        headers: { authorization: `Bearer ${token}`, 'x-forwarded-for': ip },
    });
}

describe('organization account IP access', () => {
    it('refuses a push without the shared secret', async () => {
        expect((await push([{ cidr: '203.0.113.0/24' }], 'wrong')).statusCode).toBe(401);
    });

    it('refuses the organization account from outside and lets it in from inside', async () => {
        const pushed = await push([{ cidr: '203.0.113.0/24' }]);
        expect(pushed.statusCode).toBe(200);
        expect(pushed.json()).toMatchObject({ ok: true });

        const outside = await profile(orgToken, '198.51.100.9');
        expect(outside.statusCode).toBe(403);
        expect(outside.json()).toMatchObject({ code: 'ORGANIZATION_IP_NOT_ALLOWED', clientIp: '198.51.100.9' });

        expect((await profile(orgToken, '203.0.113.25')).statusCode).toBe(200);
    });

    it('leaves accounts without a rule alone', async () => {
        await push([{ cidr: '203.0.113.0/24' }]);
        expect((await profile(personalToken, '198.51.100.9')).statusCode).toBe(200);
    });

    it('lets the web server call for itself from inside the network, but judges relayed and outside callers', async () => {
        await push([{ cidr: '203.0.113.0/24' }]);
        const direct = (remoteAddress: string, headers: Record<string, string> = {}) => app.inject({
            method: 'GET', url: '/v1/account/profile', remoteAddress,
            headers: { authorization: `Bearer ${orgToken}`, ...headers },
        });
        expect((await direct('10.4.5.6')).statusCode).toBe(200);
        expect((await direct('10.4.5.6', { 'x-forwarded-for': '198.51.100.9' })).statusCode).toBe(403);
        expect((await direct('198.51.100.7')).statusCode).toBe(403);
    });

    it('lets the account\'s app calls in from anywhere when remote work is allowed, and stores the choice (R18)', async () => {
        expect((await push([{ cidr: '203.0.113.0/24' }], undefined, { remoteWorkBlocked: false })).statusCode).toBe(200);
        expect((await profile(orgToken, '198.51.100.9')).statusCode).toBe(200);
        const row = await (state.client as PrismaClient).accountIpAccessRule.findUniqueOrThrow({ where: { accountId: ORG_ACCOUNT } });
        expect(row.remoteWorkBlocked).toBe(false);
        await push([{ cidr: '203.0.113.0/24' }]);
        expect((await profile(orgToken, '198.51.100.9')).statusCode).toBe(403);
    });

    it('refuses a work PC credential from outside the list on REST when remote work is allowed, as on its socket (R18)', async () => {
        const daemon = await auth.workMachineExecutionIssuer!.mint({
            purpose: 'daemon', accountId: ORG_ACCOUNT, machineId: 'machine-1', deviceId: 'device-1', generation: 1, expiresAt: Date.now() + 60_000,
        }, Date.now());
        const asWorkPc = (ip: string) => profile(daemon, ip);

        await push([{ cidr: '203.0.113.0/24' }], undefined, { remoteWorkBlocked: false });
        const outside = await asWorkPc('198.51.100.9');
        expect(outside.statusCode).toBe(403);
        expect(outside.json()).toMatchObject({ code: 'ORGANIZATION_IP_NOT_ALLOWED', clientIp: '198.51.100.9' });
        expect((await asWorkPc('203.0.113.41')).statusCode).not.toBe(403);

        await push([{ cidr: '203.0.113.0/24' }]);
        expect((await asWorkPc('198.51.100.9')).statusCode).not.toBe(403);
    });

    it('lifts control when the web server pushes no list', async () => {
        await push([{ cidr: '203.0.113.0/24' }]);
        await push(null);
        expect((await profile(orgToken, '198.51.100.9')).statusCode).toBe(200);
    });
});

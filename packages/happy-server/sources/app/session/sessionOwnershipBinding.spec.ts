import { withSessionPiiModeMigration } from '@/testing/pgliteSessionModeFixture';
import { beforeAll, beforeEach, afterEach, afterAll, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { PrismaClient } from '@prisma/client';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import fastify from 'fastify';
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import nacl from 'tweetnacl';
import {
  sharedMachineRotationFixture as fixture, SessionExecutionTicketBodySchema, HappySessionCreateProofBodySchema,
  signRotationDocument, rotationDigest, rotationSha256, rotationBase64url, sessionTagHash, sessionCreateBodyHash,
  type HappySessionExecutionProof, type SessionExecutionCreateBody,
} from '@slopus/happy-wire';
import type { Fastify } from '@/app/api/types';

const state = vi.hoisted(() => ({ client: null as unknown, emitted: [] as unknown[] }));
vi.mock('@/storage/db', () => ({ get db() { return state.client; } }));
vi.mock('@/app/events/eventRouter', () => ({
  eventRouter: { emitUpdate: (v: unknown) => state.emitted.push(v) },
  buildNewSessionUpdate: (s: { id: string }, seq: number) => ({ sessionId: s.id, seq }),
}));
vi.mock('@/app/session/sessionDelete', () => ({ sessionDelete: vi.fn() }));
vi.mock('@/app/session/sessionArchive', () => ({ sessionArchive: vi.fn() }));
import { createExecutionBoundSession } from '@/app/session/sessionExecutionBinding';
import { createOwnershipBoundSession } from '@/app/session/sessionOwnershipBinding';
import { sessionOwnershipRoutes } from '@/app/api/routes/sessionOwnershipRoutes';
import { signOwnership, ownershipDigest, ownershipFresh, SessionOwnershipProofSchema, type SessionOwnershipProof } from '@session-ownership';
import { sessionRoutes } from '@/app/api/routes/sessionRoutes';
import { machineSessionOwnerRoutes } from '@/app/api/routes/machineSessionOwnerRoutes';

const studio = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(1));
const device = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(2));
let sql: string, migration: string, pg: PGlite, client: PrismaClient, app: Fastify;
const trustNames = ['HAPPY_EXECUTION_STUDIO_ORIGIN', 'HAPPY_EXECUTION_AUDIENCE', 'HAPPY_EXECUTION_STUDIO_PUBLIC_KEY', 'HAPPY_SESSION_OWNERSHIP_ENABLED', 'HAPPY_SESSION_OWNERSHIP_ISSUER', 'HAPPY_SESSION_OWNERSHIP_AUDIENCE', 'HAPPY_SESSION_OWNERSHIP_PUBLIC_KEYS'] as const;
const saved = trustNames.map(name => process.env[name]);
beforeAll(async () => {
  const require = createRequire(resolve('package.json'));
  sql = (await promisify(execFile)(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'diff', '--from-empty', '--to-schema-datamodel', 'prisma/schema.prisma', '--script'],
    { env: { ...process.env, XDG_CACHE_HOME: '/tmp/happy-rotation-prisma-cache', DATABASE_URL: 'postgresql://unused:unused@localhost:5432/unused' }, maxBuffer: 1024 * 1024 })).stdout;
  sql = await withSessionPiiModeMigration(sql);
  migration = await readFile('prisma/migrations/20261025000000_session_ownership/migration.sql', 'utf8');
});
beforeEach(async () => {
  pg = new PGlite(); await pg.exec(sql);
  // Exercise the actual additive migration against preexisting owner/machine/session rows.
  await pg.exec('DROP TABLE "SessionOwnershipBinding";');
  // Adapter 0.7.2 returns Uint8Array bytea cells; Prisma's Rust bridge expects
  // JSON arrays. Normalize only that adapter result in this test, preserving SQL.
  const adapter = new PrismaPGlite(pg), connect = adapter.connect.bind(adapter);
  adapter.connect = async () => {
    const driver = await connect();
    const normalize = (queryable: any) => {
      const queryRaw = queryable.queryRaw.bind(queryable);
      queryable.queryRaw = async (...args: unknown[]) => {
        const result = await queryRaw(...args);
        result.rows = result.rows.map((row: unknown[]) => row.map(cell => cell instanceof Uint8Array ? Array.from(cell) : cell));
        return result;
      };
      if (queryable.startTransaction) {
        const start = queryable.startTransaction.bind(queryable);
        queryable.startTransaction = async (...args: unknown[]) => normalize(await start(...args));
      }
      return queryable;
    };
    return normalize(driver);
  };
  client = new PrismaClient({ adapter }); state.client = client; state.emitted = [];
  for (const id of ['company-account', 'personal-account', 'outsider']) await client.account.create({ data: { id, publicKey: id } });
  await client.machine.create({ data: { id: 'machine-1', accountId: 'company-account', metadata: 'machine-ciphertext' } });
  await client.machine.create({ data: { id: 'machine-2', accountId: 'company-account', metadata: 'machine-ciphertext-2' } });
  await client.session.create({ data: { id: 'legacy', tag: 'legacy', accountId: 'personal-account', metadata: 'legacy-encrypted' } });
  await pg.exec(migration);
  process.env.HAPPY_EXECUTION_STUDIO_ORIGIN = 'https://studio.example';
  process.env.HAPPY_EXECUTION_AUDIENCE = 'https://happy.example';
  process.env.HAPPY_EXECUTION_STUDIO_PUBLIC_KEY = rotationBase64url(studio.publicKey);
  process.env.HAPPY_SESSION_OWNERSHIP_ENABLED = '1';
  process.env.HAPPY_SESSION_OWNERSHIP_ISSUER = 'https://studio.example';
  process.env.HAPPY_SESSION_OWNERSHIP_AUDIENCE = 'https://happy.example';
  process.env.HAPPY_SESSION_OWNERSHIP_PUBLIC_KEYS = JSON.stringify({[await rotationSha256(studio.publicKey)]: rotationBase64url(studio.publicKey)});
  const server = fastify(); server.setValidatorCompiler(validatorCompiler); server.setSerializerCompiler(serializerCompiler);
  app = server.withTypeProvider<ZodTypeProvider>() as unknown as Fastify;
  const authenticate = async (request: any, reply: any) => {
    const account = request.headers['x-test-account'];
    if (typeof account !== 'string') return reply.code(401).send({ error: 'Unauthorized' });
    request.userId = account;
    request.principal = { kind: request.headers['x-test-principal'] ?? 'account', accountId: account };
  };
  app.decorate('authenticate', authenticate); app.decorate('authenticateSessionScope', authenticate);
  sessionRoutes(app); machineSessionOwnerRoutes(app); sessionOwnershipRoutes(app); await app.ready();
});
afterEach(async () => { vi.restoreAllMocks(); await app?.close(); await client?.$disconnect(); await pg?.close(); });
afterAll(() => { trustNames.forEach((name, i) => { if (saved[i] === undefined) delete process.env[name]; else process.env[name] = saved[i]; }); });

async function signed(body: SessionExecutionCreateBody = fixture.createBody, ticketChanges: Record<string, unknown> = {}, deviceChanges: Record<string, unknown> = {}, studioKey = studio, deviceKey = device): Promise<HappySessionExecutionProof> {
  const now = Date.now();
  const hashes = { sessionTagHash: await sessionTagHash(body.tag), sessionCreateBodyHash: await sessionCreateBodyHash(body) };
  const ticketBody = SessionExecutionTicketBodySchema.parse({ ...fixture.executionProof.ticket.body, ...hashes,
    issuedAt: now, expiresAt: now + 60000, ...ticketChanges });
  const ticket = await signRotationDocument(ticketBody, studioKey.secretKey);
  const deviceBody = HappySessionCreateProofBodySchema.parse({ ...fixture.executionProof.deviceProof.body, ...hashes,
    ticketDigest: await rotationDigest(ticket), sessionOwnerAccountId: ticketBody.sessionOwnerAccountId, issuedAt: now, expiresAt: now + 60000, ...deviceChanges });
  return { ticket, deviceProof: await signRotationDocument(deviceBody, deviceKey.secretKey) };
}
const createBody = { tag: 'owned', metadata: 'ciphertext', agentState: null };
async function proof(body: SessionExecutionCreateBody = createBody, changes: Record<string, unknown> = {}): Promise<SessionOwnershipProof> {
  const now = Date.now();
  return SessionOwnershipProofSchema.parse(signOwnership({ version: 1, type: 'saycode-session-ownership',
    issuer: 'https://studio.example', audience: 'https://happy.example', keyId: await rotationSha256(studio.publicKey),
    intentId: 'intent', operationId: 'op', creationRequestId: 'request', ownershipPolicy: 'prefer-owned',
    subject: { issuer: 'https://studio.example', userId: 'alice' }, companyId: 'company-1', projectId: 'project',
    machineId: 'machine-1', machineAccountId: 'company-account', sessionAccountId: 'personal-account',
    parentHubSessionId: null, spawnDigest: 'a'.repeat(64), nonce: rotationBase64url(new Uint8Array(32)),
    tagHash: await sessionTagHash(body.tag), createBodyHash: await sessionCreateBodyHash(body),
    issuedAt: now, expiresAt: now + 60000, ...changes,
  }, studio.secretKey));
}
function create(ownershipProof: unknown, body: unknown = createBody, extra: object = {}, account = 'personal-account') {
  return app.inject({ method: 'POST', url: '/v1/sessions', headers: { 'x-test-account': account },
    payload: { ...(body as object), ownershipProof, ...extra } });
}
async function assertion(type: string, fields: object) {
  const now = Date.now();
  return signOwnership({ type, version: 1, issuer: 'https://studio.example', audience: 'https://happy.example',
    keyId: await rotationSha256(studio.publicKey), issuedAt: now, expiresAt: now + 60000, ...fields }, studio.secretKey);
}
async function lookup(id: string, account = 'personal-account') {
  return app.inject({ method: 'POST', url: '/v1/session-ownership/lookup', payload: await assertion('saycode-session-ownership-lookup', {
    subject: { issuer: 'https://studio.example', userId: 'alice' }, sessions: [{ sessionId: id, sessionAccountId: account }],
  }) });
}
async function confirm(id: string, bindingId: string, digest: string, userId = 'alice') {
  return app.inject({ method: 'POST', url: `/v1/session-ownership/${id}/confirm`, payload: await assertion('saycode-session-ownership-confirm', {
    requestId: 'confirmation', sessionId: id, bindingId, createDigest: digest, operationId: 'op',
    sessionAccountId: 'personal-account', subject: { issuer: 'https://studio.example', userId },
  }) });
}
async function empty() {
  expect(await client.session.count()).toBe(1);
  expect(await client.sessionOwnershipBinding.count()).toBe(0);
  expect(await client.sessionExecutionBinding.count()).toBe(0);
  expect(state.emitted).toHaveLength(0);
}

describe('T4o creation ownership at the HTTP and SQL boundary', () => {
  it('binds a signed canonical masking mode to the session row and refuses mode substitution', async () => {
    const body = { ...createBody, piiMode: 'host-masking' as const };
    const signed = await proof(body, { piiMode: 'host-masking' });
    const created = await createOwnershipBoundSession('personal-account', body, signed);
    expect(created.session).toMatchObject({ piiProtection: true, piiMode: 'host-masking' });
    expect(state.emitted).toEqual([expect.objectContaining({ sessionProtection: true })]);
    expect((await createOwnershipBoundSession('personal-account', body, signed)).session.id).toBe(created.session.id);
    await expect(createOwnershipBoundSession('personal-account', { ...body, piiMode: 'isolated' }, signed)).rejects.toThrow();
    await expect(createOwnershipBoundSession('personal-account', body, await proof(body))).rejects.toThrow();
    await expect(createOwnershipBoundSession('personal-account', body, await proof(body, { piiMode: 'host-masking', projectId: null }))).rejects.toThrow();
  });

  it('refuses protection downgrades and scope changes when inheriting a confirmed parent', async () => {
    const parentBody={...createBody,tag:'protected-parent',piiMode:'host-masking' as const};
    const parent=await createOwnershipBoundSession('personal-account',parentBody,await proof(parentBody,{piiMode:'host-masking'}));
    await confirm(parent.session.id,parent.ownership.ownershipBindingId,parent.ownership.createDigest);
    const childBody={...createBody,tag:'fork-child',piiMode:'none' as const};
    const changes={parentHubSessionId:parent.session.id,intentId:'child-intent',operationId:'child-op',nonce:rotationBase64url(new Uint8Array(32).fill(9))};
    expect((await create(await proof(childBody,changes),childBody)).statusCode).toBe(403);
    const protectedChild={...childBody,piiMode:'host-masking' as const};
    await expect(createOwnershipBoundSession('personal-account',protectedChild,await proof(protectedChild,{...changes,piiMode:'host-masking',machineId:'machine-2'}))).rejects.toMatchObject({statusCode:403});
    await expect(createOwnershipBoundSession('personal-account',protectedChild,await proof(protectedChild,{...changes,piiMode:'host-masking',projectId:'other'}))).rejects.toMatchObject({statusCode:403});
    const child=await createOwnershipBoundSession('personal-account',protectedChild,await proof(protectedChild,{...changes,piiMode:'host-masking'}));
    expect(child.session.piiMode).toBe('host-masking');
    expect((await lookup(parent.session.id)).json().sessions[0].protection).toEqual({projectId:'project',machineId:'machine-1',machineAccountId:'company-account',companyId:'company-1',piiMode:'host-masking'});
  });

  it('requires project ownership alongside the device execution proof for masking', async () => {
    const body = { ...fixture.createBody, piiMode: 'host-masking' as const };
    const execution = await signed(body);
    await expect(createExecutionBoundSession('personal-account', body, execution)).rejects.toThrow();
    const owned = await proof(body, { piiMode: 'host-masking' });
    const result = await createOwnershipBoundSession('personal-account', body, owned, execution);
    expect(result.session).toMatchObject({ piiProtection: true, piiMode: 'host-masking' });
    expect(await client.sessionExecutionBinding.count()).toBe(1);
    expect(await client.sessionOwnershipBinding.count()).toBe(1);
    expect(state.emitted).toEqual([expect.objectContaining({ sessionProtection: true })]);
  });

  it.skipIf(!process.env.OWNERSHIP_PRODUCER_FIXTURE)('accepts the actual A+ intent/seal output without re-signing', async () => {
    const artifact = JSON.parse(await readFile(process.env.OWNERSHIP_PRODUCER_FIXTURE!, 'utf8')) as {
      publicKey: string; body: SessionExecutionCreateBody; proof: SessionOwnershipProof;
    };
    const p = artifact.proof;
    process.env.HAPPY_SESSION_OWNERSHIP_ISSUER = p.issuer;
    process.env.HAPPY_SESSION_OWNERSHIP_AUDIENCE = p.audience;
    vi.spyOn(Date, 'now').mockReturnValue(p.issuedAt);
    process.env.HAPPY_SESSION_OWNERSHIP_PUBLIC_KEYS = JSON.stringify({ [p.keyId]: artifact.publicKey });
    await client.machine.create({ data: { id: p.machineId, accountId: p.machineAccountId, metadata: 'synthetic' } });
    // Protected HTTP rollout stays closed; exercise the real transactional receiver
    // with the producer's signature unchanged, not a locally re-signed mock.
    const created = await createOwnershipBoundSession(p.sessionAccountId, artifact.body, p);
    expect(created.ownership).toMatchObject({ registrationState: 'pending', createDigest: p.createBodyHash });
    expect(created.session.piiMode).toBe(artifact.body.piiMode ?? 'none');
    expect((await createOwnershipBoundSession(p.sessionAccountId, artifact.body, p)).session.id).toBe(created.session.id);
    expect(await ownershipDigest(p)).toBe((await client.sessionOwnershipBinding.findFirstOrThrow()).proofDigest);
  });
  it('leaves legacy creation unowned and refuses malformed proofs instead of unsigned downgrade', async () => {
    const legacy = await app.inject({ method: 'POST', url: '/v1/sessions', headers: { 'x-test-account': 'personal-account' },
      payload: { tag: 'legacy', metadata: 'legacy-encrypted' } });
    expect(legacy.statusCode).toBe(200);
    expect((await lookup('legacy')).json().sessions[0].ownership).toMatchObject({ state: 'unknown', ownerSubject: null });
    for (const bad of [{}, null, { subject: 'alice' }]) expect((await create(bad)).statusCode).toBe(400);
    await empty();
  });
  it('holds the immutable candidate pending, confirms only the original subject, and retries exactly', async () => {
    const p = await proof(); const first = await create(p); expect(first.statusCode, first.body).toBe(200);
    const { session, ownership } = first.json();
    expect(ownership.registrationState).toBe('pending');
    expect((await lookup(session.id)).json().sessions[0].ownership).toMatchObject({ state: 'pending', ownerSubject: null });
    expect((await create(p)).json().session.id).toBe(session.id);
    expect(state.emitted).toHaveLength(1);
    expect((await confirm(session.id, ownership.ownershipBindingId, ownership.createDigest, 'bob')).statusCode).toBe(403);
    expect((await confirm(session.id, ownership.ownershipBindingId, ownership.createDigest)).json().ownership)
      .toMatchObject({ state: 'confirmed', ownerSubject: { userId: 'alice' } });
    const time = (await client.sessionOwnershipBinding.findUniqueOrThrow({ where: { sessionId: session.id } })).confirmedAt;
    expect((await confirm(session.id, ownership.ownershipBindingId, ownership.createDigest)).statusCode).toBe(200);
    expect((await client.sessionOwnershipBinding.findUniqueOrThrow({ where: { sessionId: session.id } })).confirmedAt).toEqual(time);
    expect((await lookup(session.id, 'outsider')).json().sessions[0]).toMatchObject({ binding: null, ownership: { state: 'unavailable', ownerSubject: null } });
  });
  it('rejects preemption, re-registration and attaching a new operation to an old session', async () => {
    const legacyBody = { ...createBody, tag: 'legacy' };
    expect((await create(await proof(legacyBody), legacyBody)).statusCode).toBe(409);
    await empty();
    const p = await proof(); expect((await create(p)).statusCode).toBe(200);
    expect((await create(await proof(createBody, { subject: { issuer: 'https://studio.example', userId: 'bob' } }))).statusCode).toBe(409);
    expect((await create(await proof(createBody, { operationId: 'new-op', intentId: 'new-intent' }))).statusCode).toBe(409);
    expect(await client.sessionOwnershipBinding.count()).toBe(1);
  });
  it('rejects tampered, expired, wrong-account, wrong-machine, foreign-subject and untrusted-key documents', async () => {
    const p = await proof();
    expect((await create({ ...p, subject: { ...p.subject, userId: 'bob' } })).statusCode).toBe(403);
    expect((await create(p, { ...createBody, metadata: 'changed' })).statusCode).toBe(403);
    expect((await create(p, createBody, {}, 'company-account')).statusCode).toBe(403);
    for (const changes of [{ machineAccountId: 'outsider' }, { machineId: 'absent' },
      { subject: { issuer: 'https://other.example', userId: 'alice' } },
      { issuedAt: Date.now() - 120000, expiresAt: Date.now() - 60001 }]) {
      expect((await create(await proof(createBody, changes))).statusCode).toBe(403);
    }
    expect((await create(await proof(createBody, { keyId: 'f'.repeat(64) }))).statusCode).toBe(503);
    expect((await create({ ...p, metadata: 'not-in-contract' })).statusCode).toBe(400);
    await empty();
  });
  it('rolls back both proofs on a mismatched machine and preserves the strict execution body validator', async () => {
    const body = fixture.createBody;
    const execution = await signed(body);
    expect((await create(await proof(body, { machineId: 'machine-2' }), body, { executionProof: execution })).statusCode).toBe(403);
    await empty();
    expect((await create(await proof(body), body, { executionProof: { ...execution, ticket: {} } })).statusCode).toBe(400);
    await empty();
    expect((await create(await proof(body), { ...body, extra: 1 }, { executionProof: execution })).statusCode).toBe(400);
    await empty();
    const p = await proof(body); const result = await create(p, body, { executionProof: execution });
    expect(result.statusCode, result.body).toBe(200);
    expect((await create(p, body, { executionProof: execution })).json().session.id).toBe(result.json().session.id);
    expect(await client.sessionExecutionBinding.count()).toBe(1);
    expect(await client.sessionOwnershipBinding.count()).toBe(1);
  });
  it('rejects shared account confirmations without a signed A+ assertion', async () => {
    const result = await create(await proof());
    const response = await app.inject({ method: 'POST', url: `/v1/session-ownership/${result.json().session.id}/confirm`,
      headers: { 'x-test-account': 'company-account' }, payload: {} });
    expect(response.statusCode).toBe(400);
  });
  it('checks ownership freshness again at commit when an execution proof is also present', async () => {
    const body = fixture.createBody, p = await proof(body, { expiresAt: Date.now() + 1000 });
    const execution = await signed(body);
    state.client = client.$extends({ query: { account: {
      async update({ args, query }) {
        const result = await query(args);
        vi.spyOn(Date, 'now').mockReturnValue(p.expiresAt);
        return result;
      },
    } } });
    expect((await create(p, body, { executionProof: execution })).statusCode).toBe(403);
    await empty();
  });
  it('does not resurrect a deleted session or allow direct owner replacement', async () => {
    const p = await proof(); const first = await create(p); const id = first.json().session.id;
    await expect(client.sessionOwnershipBinding.update({ where: { sessionId: id }, data: { ownerUserId: 'bob' } })).rejects.toThrow();
    await client.session.delete({ where: { id } });
    expect((await create(p)).statusCode).toBe(409);
    expect(await client.sessionOwnershipBinding.count()).toBe(1);
    expect((await lookup(id)).json().sessions[0].ownership.state).toBe('unavailable');
  });
  it('converges concurrent identical creates and refuses operation reuse for another ciphertext/tag', async () => {
    const p = await proof(); const results = await Promise.all([create(p), create(p)]);
    expect(results.map(r => r.statusCode)).toEqual([200, 200]);
    expect(results[0].json().session.id).toBe(results[1].json().session.id);
    const body = { ...createBody, tag: 'other' };
    expect((await create(await proof(body), body)).statusCode).toBe(409);
    expect(state.emitted).toHaveLength(1);
  });
  it('advertises only configured capability and keeps ordinary creation available when disabled', async () => {
    expect((await app.inject('/v1/session-ownership/capabilities')).json().sessionOwnershipV1).toBe(true);
    process.env.HAPPY_SESSION_OWNERSHIP_ENABLED = '0';
    expect((await app.inject('/v1/session-ownership/capabilities')).json().sessionOwnershipV1).toBe(false);
    expect((await create(await proof())).statusCode).toBe(503);
    const legacy = await app.inject({ method: 'POST', url: '/v1/sessions', headers: { 'x-test-account': 'personal-account' },
      payload: { tag: 'legacy', metadata: 'legacy-encrypted' } });
    expect(legacy.statusCode).toBe(200);
  });
  it('checks private machine credentials against the authoritative Happy account', async () => {
    const query = (account: string) => app.inject({ method: 'POST', url: '/v1/session-ownership/machine-identity',
      headers: { 'x-test-account': account }, payload: { machineId: 'machine-1' } });
    expect((await query('company-account')).json().machine).toEqual({ machineId: 'machine-1', accountId: 'company-account' });
    expect((await query('personal-account')).json().machine).toBeNull();
  });

  it('rejects an existing signed legacy create proof once its target requires device execution authority', async () => {
    const signed = await proof();
    const before = await client.session.count();
    await client.workMachineExecution.create({ data: {
      machineId: 'machine-1', accountId: 'company-account', deviceId: 'current-device', generation: 1,
    } });
    expect((await create(signed)).statusCode).toBe(403);
    for (const data of [{ drainingAt: new Date() }, { frozenAt: new Date() }]) {
      await client.workMachineExecution.update({ where: { machineId: 'machine-1' }, data });
      expect((await create(await proof())).statusCode).toBe(403);
    }
    expect(await client.session.count()).toBe(before);
    expect(await client.sessionOwnershipBinding.count()).toBe(0);
  });
});

it('accepts bounded future ownership clock skew but never extends an expired document', () => {
    const now = 1000000;
    for (const offset of [2000, 60000, 60001]) {
        const value = { issuedAt: now + offset, expiresAt: now + offset + 60000 };
        expect(ownershipFresh(value, now)).toBe(offset <= 60000);
    }
    expect(ownershipFresh({ issuedAt: now - 60000, expiresAt: now }, now)).toBe(false);
    expect(ownershipFresh({ issuedAt: now - 60001, expiresAt: now - 1 }, now)).toBe(false);
});

it('accepts a proof and confirm/lookup assertions from an A+ clock two seconds ahead', async () => {
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const times = { issuedAt: now + 2000, expiresAt: now + 62000 };
    const p = await proof(createBody, times);
    const created = await create(p);
    expect(created.statusCode, created.body).toBe(200);
    const { session, ownership } = created.json();
    const confirmed = await app.inject({ method: 'POST', url: `/v1/session-ownership/${session.id}/confirm`,
        payload: await assertion('saycode-session-ownership-confirm', { ...times,
            requestId: 'confirmation', sessionId: session.id, bindingId: ownership.ownershipBindingId,
            createDigest: ownership.createDigest, operationId: 'op', sessionAccountId: 'personal-account',
            subject: { issuer: 'https://studio.example', userId: 'alice' } }) });
    expect(confirmed.statusCode, confirmed.body).toBe(200);
    const inspected = await app.inject({ method: 'POST', url: '/v1/session-ownership/lookup',
        payload: await assertion('saycode-session-ownership-lookup', { ...times,
            subject: { issuer: 'https://studio.example', userId: 'alice' },
            sessions: [{ sessionId: session.id, sessionAccountId: 'personal-account' }] }) });
    expect(inspected.statusCode, inspected.body).toBe(200);
    expect(inspected.json().sessions[0].ownership).toMatchObject({ state: 'confirmed', ownerSubject: { userId: 'alice' } });
});

it.skipIf(!process.env.OWNERSHIP_ISSUER_SOURCE)('round trips Studio issuance, Happy binding, confirmation and lookup without re-signing', async () => {
    const root = process.env.OWNERSHIP_ISSUER_SOURCE!;
    const { createOwnershipIssuer } = await import(/* @vite-ignore */ root + '/server/sessionOwnershipIssuer.ts');
    const { createMachineRotationSigner } = await import(/* @vite-ignore */ root + '/server/claudeSetupTokenMachineSigner.ts');
    const { generateKeyPairSync } = await import('node:crypto');
    const issuerDb = new PGlite();
    try {
        await issuerDb.exec(await readFile(root + '/prisma/migrations/20261106000000_session_ownership_issuance/migration.sql', 'utf8'));
        const signer = createMachineRotationSigner({ privateKeyBase64: generateKeyPairSync('ed25519').privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'), studioOrigin: 'https://studio.example', happyOrigin: 'https://happy.example' });
        process.env.HAPPY_SESSION_OWNERSHIP_ISSUER = signer.studioOrigin;
        process.env.HAPPY_SESSION_OWNERSHIP_AUDIENCE = signer.happyOrigin;
        process.env.HAPPY_SESSION_OWNERSHIP_PUBLIC_KEYS = JSON.stringify({ [signer.keyId]: signer.publicKey });
        const issuer = createOwnershipIssuer({
            database: { transaction: (work: any) => issuerDb.transaction(tx => work({ query: async (text: string, values: unknown[]) => (await tx.query(text, values)).rows })) },
            signer: () => signer, account: async () => 'personal-account',
            authorize: async () => ({ companyId: null, projectId: 'project', machineId: 'machine-1', machineAccountId: 'company-account', sessionAccountId: 'personal-account', piiMode: 'host-masking' }),
            happy: async (path: string, payload: any) => {
                const reply = await app.inject({ method: 'POST', url: '/v1/session-ownership' + path, payload });
                expect(reply.statusCode, reply.body).toBe(200); return reply.json();
            },
        });
        const intent = await issuer.intent('alice', { operationId: 'op-live', creationRequestId: 'create-live', ownershipPolicy: 'require-owned', projectId: 'project', machineId: 'machine-1', parentHubSessionId: null, normalizedSpawnDigest: 'a'.repeat(64) });
        const body = { ...createBody, piiMode: 'host-masking' as const };
        const prepared = { preparationId: 'prepared', operationId: intent.operationId, intentDigest: await ownershipDigest(intent), sessionCreateBodyHash: await sessionCreateBodyHash(body), sessionTagHash: await sessionTagHash(body.tag) };
        const sealed = await issuer.seal('alice', intent.intentId, prepared);
        const created = await createOwnershipBoundSession('personal-account', body, sealed);
        const input = { requestId: intent.creationRequestId, intentId: intent.intentId, bindingId: created.ownership.ownershipBindingId, createDigest: created.ownership.createDigest };
        const result = await issuer.confirm('alice', created.session.id, input);
        const { OwnershipConfirmedReceiptSchema, verifyOwnership } = await import('@session-ownership');
        const receipt = OwnershipConfirmedReceiptSchema.parse(result.receipt);
        expect(verifyOwnership(receipt, Buffer.from(signer.publicKey, 'base64url'))).toBe(true);
        expect(await issuer.lookup('alice', { sessionIds: [created.session.id] })).toMatchObject({ ownership: [{ state: 'confirmed', bindingId: input.bindingId }] });
        expect((await issuer.confirm('alice', created.session.id, input)).receipt).toMatchObject({ sessionId: created.session.id, createDigest: input.createDigest });
        expect(await client.sessionOwnershipBinding.count()).toBe(1);
        const forkIntent=await issuer.intent('alice',{operationId:'op-fork',creationRequestId:'create-fork',ownershipPolicy:'require-owned',projectId:'project',machineId:'machine-1',parentHubSessionId:created.session.id,normalizedSpawnDigest:'b'.repeat(64)});
        const forkBody={...body,tag:'owned-fork'};
        const forkPrepared={preparationId:'fork-prepared',operationId:forkIntent.operationId,intentDigest:await ownershipDigest(forkIntent),sessionCreateBodyHash:await sessionCreateBodyHash(forkBody),sessionTagHash:await sessionTagHash(forkBody.tag)};
        const forkProof=await issuer.seal('alice',forkIntent.intentId,forkPrepared);
        const fork=await createOwnershipBoundSession('personal-account',forkBody,forkProof);
        const forkInput={requestId:forkIntent.creationRequestId,intentId:forkIntent.intentId,bindingId:fork.ownership.ownershipBindingId,createDigest:fork.ownership.createDigest};
        expect((await issuer.confirm('alice',fork.session.id,forkInput)).receipt.parentHubSessionId).toBe(created.session.id);
        expect(fork.session.piiMode).toBe('host-masking');
        await client.session.delete({where:{id:created.session.id}});
        expect((await issuer.confirm('alice',fork.session.id,forkInput)).state).toBe('confirmed');
        expect(await client.sessionOwnershipBinding.count()).toBe(2);
    } finally { await issuerDb.close(); }
});

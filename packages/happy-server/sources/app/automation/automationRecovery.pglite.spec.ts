import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { markScriptReady } from './scriptExecutionService';
import { claimAutomationExecutionQuestion } from './automationExecutionQuestionService';
import { PGlite } from '@electric-sql/pglite';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { PrismaClient } from '@prisma/client';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { withSessionPiiModeMigration } from '@/testing/pgliteSessionModeFixture';
let sql: string;
let pg: PGlite;
let client: PrismaClient;
beforeAll(async () => {
    const require = createRequire(resolve('package.json'));
    sql = (await promisify(execFile)(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'diff', '--from-empty', '--to-schema-datamodel', 'prisma/schema.prisma', '--script'],
        { windowsHide: true, env: { ...process.env, DATABASE_URL: 'postgresql://unused:unused@localhost:5432/unused' }, maxBuffer: 1024 * 1024 })).stdout;
    sql = await withSessionPiiModeMigration(sql);
});

beforeEach(async () => {
    pg = new PGlite(); await pg.exec(sql);
    client = new PrismaClient({ adapter: new PrismaPGlite(pg) });
    await client.account.create({ data: { id: 'owner', publicKey: 'owner' } });
    await client.machine.create({ data: { id: 'pc', accountId: 'owner', metadata: 'm', automationProtocolVersion: 5,
        automationPublicKey: key, automationKeyVersion: 2, automationContextIsolationVersion: 1 } });
    await client.project.create({ data: { id: '프로젝트', accountId: 'owner', name: '업무', config: { machineId: 'pc' },
        automationViewerPublicKey: viewer, automationViewerKeyVersion: 1 } });
    await client.automation.createMany({ data: ['a', 'b', 'c'].map(id => ({ ...fields, id, paused: id === 'b',
        enabledAt: new Date(1000), runRequestedAt: id === 'a' ? new Date(2000) : null, appliedRevision: 3 })) });
    await client.sessionFollowup.create({ data: { ...fields, id: 'f', sessionId: 'session', step: 4,
        currentRound: 2, totalRounds: 5, lastObservedSeq: 10, responseBoundarySeq: 8, status: 'WAITING' } });
});
afterEach(async () => { await client?.$disconnect(); await pg?.close(); });

import { recoveryPage, recoverAccess } from './automationRecovery';
import { activateAutomationAdoption } from './automationService';
import { registerAutomationMachineKey, ackAutomationSync, syncAutomations } from './automationExecutionService';
import { createHash } from 'node:crypto';
const bytes = (size: number, first = 1) => { const a = new Uint8Array(size); a[0] = first; return a; };
const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64');
const key = bytes(32, 8), viewer = bytes(32, 9);
const fields = { projectId: '프로젝트', ownerAccountId: 'owner', machineAccountId: 'owner', machineId: 'pc',
    revision: 3, generation: 6, payloadCiphertext: bytes(50), viewerKeyVersion: 1,
    viewerKeyId: createHash('sha256').update(viewer).digest('base64url'), viewerKeyEnvelope: bytes(105),
    machineKeyEnvelope: bytes(137, 3), machineKeyVersion: 1 };
const replacement = { payloadCiphertext: b64(bytes(51)), viewerKeyEnvelope: b64(bytes(105)), machineKeyEnvelope: b64(bytes(137, 3)) };
const page = () => recoveryPage(client, 'owner', { machineId: 'pc' });

it('preserves the pending adoption handoff receipt across rotation without activating or acknowledging a new key', async () => {
    await client.machine.update({ where: { accountId_id: { accountId: 'owner', id: 'pc' } },
        data: { automationKeyVersion: 1, automationPublicKey: bytes(32, 3) } });
    for (const id of ['a', 'b']) {
        await client.automation.update({ where: { id }, data: { legacyMigrationPending: true, legacyDesiredPaused: false,
            paused: true, legacyMachineId: 'pc', legacyAutomationId: 'local-' + id, appliedRevision: id === 'a' ? 3 : 0 } });
    }
    await client.$transaction(tx => registerAutomationMachineKey(tx, 'owner', 'pc',
        { expectedKeyVersion: 1, publicKey: key, protocolVersion: 5, contextIsolationVersion: 1 }));
    expect(await client.automation.findUnique({ where: { id: 'a' } })).toMatchObject({
        legacyMigrationPending: true, paused: true, appliedRevision: 3, machineKeyVersion: 1 });
    expect(await client.automation.findUnique({ where: { id: 'c' } })).toMatchObject({ appliedRevision: 0 });
    const activate = (id: string) => client.$transaction(tx => activateAutomationAdoption(tx, 'owner', fields.projectId, id, 3));
    expect(await activate('b')).toMatchObject({ ok: false, error: 'migration-not-applied' });
    expect(await activate('a')).toMatchObject({ ok: true, value: { revision: 4, generation: 7, legacyMigrationPending: false } });
    const item = (await page()).items.find(row => row.id === 'a');
    expect(item?.expected).toMatchObject({ revision: 4, machineKeyVersion: 1, targetKeyVersion: 2 });
    expect(await client.$transaction(tx => recoverAccess(tx, 'owner', { ...item!.expected, replacement }))).toBe(true);
    expect(await client.automation.findUnique({ where: { id: 'a' } })).toMatchObject({
        legacyMigrationPending: false, paused: false, appliedRevision: 0, machineKeyVersion: 2 });
});

describe('key handoff', () => {
    it('discovers pre-existing stalls despite applied revision, preserves progress, and refuses stale writes', async () => {
        expect((await recoveryPage(client, 'other', { machineId: 'pc' })).items).toEqual([]);
        const { items } = await page();
        expect(items.map(i => i.id).sort()).toEqual(['a', 'b', 'c', 'f']);
        const commit = (id: string) => client.$transaction(tx => recoverAccess(tx, 'owner', {
            ...items.find(i => i.id === id)!.expected, replacement,
        }));
        await client.automation.update({ where: { id: 'c' }, data: { revision: 4, deletedAt: new Date() } });
        expect(await commit('c')).toBe(false);
        expect(await commit('a')).toBe(true);
        expect(await commit('a')).toBe(false);
        const stale = { automationId: 'a', revision: 3, machineKeyVersion: 1 };
        expect(await ackAutomationSync(client, 'owner', 'pc', [stale])).toMatchObject({ value: { acknowledged: 0 } });
        expect(await commit('b')).toBe(true);
        expect(await commit('f')).toBe(true);
        expect(await client.sessionFollowup.findUnique({ where: { id: 'f' } })).toMatchObject({
            status: 'WAITING', step: 4, generation: 6, responseBoundarySeq: 8, currentRound: 2, machineKeyVersion: 2 });
        expect(await client.automation.findUnique({ where: { id: 'a' } })).toMatchObject({
            revision: 3, generation: 6, enabledAt: new Date(1000), runRequestedAt: new Date(2000), machineKeyVersion: 2, appliedRevision: 0 });
        expect(await client.automation.findUnique({ where: { id: 'b' } })).toMatchObject({ paused: true, generation: 6 });
        expect((await page()).items).toEqual([]);
        expect(await syncAutomations(client, 'owner', 'pc', { afterSeq: 0n, limit: 100 })).toMatchObject({
            ok: true, value: { changes: [{ machineKeyVersion: 2, revision: 3 }, { machineKeyVersion: 2, paused: true }] } });
    });
});

it('renews both script envelopes without changing its revision, pause, schedule cursor or admission', async () => {
    const encrypted = { version: 2 as const, ciphertext: b64(bytes(51, 2)), viewerKeyEnvelope: b64(bytes(105, 2)), machineKeyEnvelope: b64(bytes(137, 3)) };
    const digest = 'a'.repeat(64);
    const admission = { artifactId: 'code', digest, schedule: null, inputSchema: {}, externalEnabled: false };
    await client.automation.create({ data: { ...fields, id: 'script', scriptRegistrationKey: 'collect', paused: true, payloadVersion: 3,
        payloadCiphertext: bytes(51, 2), viewerKeyEnvelope: bytes(105, 2) } });
    await client.scriptArtifact.create({ data: { projectId: fields.projectId, id: 'code', digest, encrypted } });
    await client.scriptAutomationRevision.create({ data: { automationId: 'script', revision: 3, artifactId: 'code', digest,
        admission, payloadCiphertext: JSON.stringify(encrypted), scheduleInitialized: true, nextRunAt: 12345, ready: true } });
    const row = (await page()).items.find(i => i.id === 'script')!;
    const updated = { ...encrypted, ciphertext: b64(bytes(52, 2)) };
    const result = await client.$transaction(tx => recoverAccess(tx, 'owner', { ...row.expected,
        replacement: { viewerKeyEnvelope: updated.viewerKeyEnvelope, machineKeyEnvelope: updated.machineKeyEnvelope, payloadCiphertext: updated.ciphertext },
        artifact: { id: 'code', digest, encrypted: updated },
    }));
    expect(result).toBe(true);
    for (const worker of [undefined, 'retired']) {
        await expect(client.$transaction(tx => markScriptReady(tx, 'owner', 'pc', 'script', 3, Date.now(), worker))).rejects.toThrow('KEY_VERSION_CONFLICT');
    }
    expect(await client.scriptAutomationRevision.findFirst()).toMatchObject({ revision: 3, admission, ready: false,
        nextRunAt: 12345, scheduleInitialized: true, payloadCiphertext: JSON.stringify(updated) });
    expect(await client.scriptArtifact.findFirst()).toMatchObject({ encrypted: updated });
    expect(await client.automation.findUnique({ where: { id: 'script' } })).toMatchObject({ generation: 6, paused: true, machineKeyVersion: 2 });
});

it('recovers only the unclaimed question of a current isolated run, preserving request id and original deduplication hash', async () => {
    const id = '67bd047e-a2a9-4b8a-a9b9-67a27991163a';
    await client.automation.update({ where: { id: 'a' }, data: { payloadVersion: 6, machineKeyVersion: 2 } });
    await client.automationExecutionQuestion.create({ data: { id, requestedByAccountId: 'owner', automationId: 'a',
        generation: 6, revision: 3, machineId: 'pc', machineAccountId: 'owner', displaySessionId: 'original', sourceRunId: 'source',
        encrypted: { ...replacement, viewerKeyId: fields.viewerKeyId, viewerKeyVersion: 1, machineKeyVersion: 1, payloadVersion: 6 }, requestHash: 'same' } });
    const item = (await page()).items.find(i => i.id === id);
    expect(item?.expected.kind).toBe('question');
    const commit = () => client.$transaction(tx => recoverAccess(tx, 'owner', { ...item!.expected, replacement }));
    await client.automationExecutionQuestion.update({ where: { id }, data: { runId: id } });
    expect(await commit()).toBe(false);
    await client.automationExecutionQuestion.update({ where: { id }, data: { runId: null } });
    expect(await commit()).toBe(true);
    expect(await commit()).toBe(false);
    const inventory = await recoveryPage(client, 'owner', { machineId: 'pc', currentOnly: true });
    expect(inventory.items.find(row => row.id === id)?.expected).toMatchObject({ kind: 'question', machineKeyVersion: 2 });
    await expect(client.$transaction(tx => claimAutomationExecutionQuestion(tx, 'owner', 'pc', id, 'a'.repeat(43)))).rejects.toThrow('AUTOMATION_QUESTION_TARGET_UNAVAILABLE');
    expect(await client.automationExecutionQuestion.findUnique({ where: { id } })).toMatchObject({
        id, runId: null, sourceRunId: 'source', displaySessionId: 'original', requestHash: 'same', encrypted: { machineKeyVersion: 2 } });
});

import { hashScriptInput } from '@slopus/happy-wire/scriptServiceToken';
import { decryptScriptValue } from '@slopus/happy-wire';
import nacl from 'tweetnacl';

it('preserves a scheduled script slot and its empty input, refusing external or claimed work', async () => {
    const machine = nacl.box.keyPair();
    await client.machine.updateMany({ data: { automationPublicKey: new Uint8Array(machine.publicKey) } });
    const encrypted = { version: 2 as const, ciphertext: b64(bytes(52, 2)), viewerKeyEnvelope: b64(bytes(105, 2)), machineKeyEnvelope: b64(bytes(137, 3)) };
    const digest = 'b'.repeat(64);
    const admission = { artifactId: 'artifact', digest, schedule: { kind: 'interval', minutes: 15, enabled: true }, inputSchema: {}, externalEnabled: false };
    await client.automation.create({ data: { ...fields, id: 'timer', scriptRegistrationKey: 'daily', paused: false, payloadVersion: 3,
        payloadCiphertext: bytes(51, 2), viewerKeyEnvelope: bytes(105, 2) } });
    await client.scriptArtifact.create({ data: { projectId: fields.projectId, id: 'artifact', digest, encrypted } });
    const script = { automationId: 'timer', revision: 3, artifactId: 'artifact', digest, admission, ready: true,
        payloadCiphertext: JSON.stringify({ ...encrypted, ciphertext: b64(bytes(51, 2)) }), scheduleInitialized: true, nextRunAt: 12345 };
    await client.scriptAutomationRevision.create({ data: script });
    const snapshot = { ...script, machineId: 'pc', machineAccountId: 'owner', projectId: fields.projectId, registrationKey: 'daily' };
    await client.scriptInvocation.create({ data: { id: 'scheduled', automationId: 'timer', revision: 3, generation: 6, trigger: 'API',
        requestedBy: 'schedule:timer', idempotencyKey: '3:9999', scheduledFor: 9999, createdAt: 10000, bodyHash: hashScriptInput({}), snapshot,
        inputCiphertext: 'obsolete' } });
    const candidate = (await page()).items.find(item => item.id === 'timer')!;
    const commit = () => client.$transaction(tx => recoverAccess(tx, 'owner', { ...candidate.expected,
        replacement: { viewerKeyEnvelope: encrypted.viewerKeyEnvelope, machineKeyEnvelope: encrypted.machineKeyEnvelope, payloadCiphertext: encrypted.ciphertext },
        artifact: { id: 'artifact', digest, encrypted } }));
    expect(await commit()).toBe(false);
    await client.scriptInvocation.updateMany({ data: { trigger: 'SCHEDULE', status: 'CLAIMED' } });
    expect(await commit()).toBe(false);
    await client.scriptInvocation.updateMany({ data: { status: 'QUEUED', bodyHash: hashScriptInput({ tampered: true }) } });
    expect(await commit()).toBe(false);
    await client.scriptInvocation.updateMany({ data: { bodyHash: hashScriptInput({}) } });
    expect(await commit()).toBe(true);
    const rows = await client.scriptInvocation.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: 'scheduled', scheduledFor: 9999, createdAt: 10000, idempotencyKey: '3:9999', status: 'QUEUED',
        snapshot: { ...snapshot, payloadCiphertext: JSON.stringify(encrypted) } });
    expect(decryptScriptValue({ encrypted: JSON.parse(rows[0].inputCiphertext), recipient: 'machine', secretKey: machine.secretKey,
        context: { projectId: fields.projectId, resourceId: rows[0].id, purpose: 'input' } })).toEqual({});
});

it('enumerates only live current originals for approval migration, separately from repair candidates', async () => {
    await client.automation.update({ where: { id: 'a' }, data: { machineKeyVersion: 2 } });
    await client.automation.update({ where: { id: 'b' }, data: { machineKeyVersion: 2, legacyMigrationPending: true } });
    await client.sessionFollowup.update({ where: { id: 'f' }, data: { machineKeyVersion: 2 } });
    const inventory = { machineId: 'pc', currentOnly: true } as const;
    expect((await recoveryPage(client, 'owner', inventory)).items.map(row => row.id)).toEqual(['a', 'f']);
    expect((await recoveryPage(client, 'other', inventory)).items).toEqual([]);
    expect((await page()).items.map(row => row.id)).toEqual(['c']);
});

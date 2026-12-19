import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { PrismaClient } from '@prisma/client';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { withSessionPiiModeMigration } from '@/testing/pgliteSessionModeFixture';
import { automationRunDeliveryRecord } from './automationRunDeliveryRecord';

/**
 * A result delivery the channel host refused is recorded on the run it belongs to
 * (Saycode specs/automation-result-delivery-shared-pc R4). Only the machine that
 * claimed the run may write it.
 */

const OWNER = 'owner-1';
const PROJECT = 'project-1';

let sql: string;
let pg: PGlite;
let client: PrismaClient;

beforeAll(async () => {
    const require = createRequire(resolve('package.json'));
    sql = (await promisify(execFile)(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'diff', '--from-empty', '--to-schema-datamodel', 'prisma/schema.prisma', '--script'],
        { env: { ...process.env, DATABASE_URL: 'postgresql://unused:unused@localhost:5432/unused' }, maxBuffer: 1024 * 1024 })).stdout;
    sql = await withSessionPiiModeMigration(sql);
});

beforeEach(async () => {
    pg = new PGlite(); await pg.exec(sql);
    await pg.exec(`
        INSERT INTO "Account" ("id", "publicKey", "updatedAt") VALUES ('${OWNER}', '${OWNER}', now()), ('other', 'other', now());
        INSERT INTO "Project" ("id", "accountId", "name", "updatedAt") VALUES ('${PROJECT}', '${OWNER}', 'p1', now());
        INSERT INTO "Automation" ("id", "projectId", "ownerAccountId", "payloadCiphertext", "viewerKeyId", "viewerKeyVersion",
            "viewerKeyEnvelope", "machineKeyVersion", "machineKeyEnvelope", "updatedAt")
        VALUES ('automation-1', '${PROJECT}', '${OWNER}', '\\x00'::bytea, 'k', 1, '\\x00'::bytea, 1, '\\x00'::bytea, now());
        INSERT INTO "AutomationRun" ("id", "automationId", "generation", "scheduledFor", "machineAccountId", "machineId",
            "status", "claimTokenHash", "claimExpiresAt", "claimedAt", "updatedAt")
        VALUES ('run-1', 'automation-1', 1, now(), '${OWNER}', 'machine-1', 'COMPLETED', '\\x01'::bytea, now(), now(), now());
    `);
    client = new PrismaClient({ adapter: new PrismaPGlite(pg) });
});
afterEach(async () => { await client?.$disconnect(); await pg?.close(); });

const stored = async () => (await client.automationRun.findUniqueOrThrow({ where: { id: 'run-1' } })).deliveryCode;

describe('automationRunDeliveryRecord', () => {
    it('records the refusal on the claiming machine\'s run and names its project', async () => {
        const result = await automationRunDeliveryRecord(client, OWNER, 'machine-1', { runId: 'run-1', code: 'NOT_OWNER' });

        expect(result).toEqual({ ok: true, value: { projectId: PROJECT, automationId: 'automation-1', changed: true } });
        expect(await stored()).toBe('NOT_OWNER');
    });

    it('keeps the latest value: a retry that went through clears it, and a repeat changes nothing', async () => {
        await automationRunDeliveryRecord(client, OWNER, 'machine-1', { runId: 'run-1', code: 'NOT_READY' });
        expect(await automationRunDeliveryRecord(client, OWNER, 'machine-1', { runId: 'run-1', code: 'NOT_READY' }))
            .toEqual({ ok: true, value: expect.objectContaining({ changed: false }) });

        await automationRunDeliveryRecord(client, OWNER, 'machine-1', { runId: 'run-1', code: null });
        expect(await stored()).toBeNull();
    });

    it.each([
        ['another machine of the account', OWNER, 'machine-2'],
        ['another account', 'other', 'machine-1'],
    ])('refuses %s', async (_label, accountId, machineId) => {
        expect(await automationRunDeliveryRecord(client, accountId, machineId, { runId: 'run-1', code: 'NOT_OWNER' }))
            .toEqual({ ok: false, error: 'run-not-found' });
        expect(await stored()).toBeNull();
    });
});

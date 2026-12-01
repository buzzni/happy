import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { PrismaClient } from '@prisma/client';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { withSessionPiiModeMigration } from '@/testing/pgliteSessionModeFixture';
import { listAutomationRuns } from './automationService';

/**
 * Project run history against a real schema: the page must match one
 * project-wide newest-first ordering, and the number of statements that read
 * AutomationRun must not grow with the project's automation count (soft-deleted
 * automations are never removed, so a per-automation read only ever grows).
 */

const OWNER = 'owner-1';
const PROJECT = 'project-1';
const OTHER_PROJECT = 'project-2';
const AUTOMATIONS = 40;

let sql: string;
let pg: PGlite;
let client: PrismaClient;
let runReads: number;

beforeAll(async () => {
    const require = createRequire(resolve('package.json'));
    sql = (await promisify(execFile)(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'diff', '--from-empty', '--to-schema-datamodel', 'prisma/schema.prisma', '--script'],
        { env: { ...process.env, DATABASE_URL: 'postgresql://unused:unused@localhost:5432/unused' }, maxBuffer: 1024 * 1024 })).stdout;
    sql = await withSessionPiiModeMigration(sql);
});

beforeEach(async () => {
    pg = new PGlite(); await pg.exec(sql);
    await pg.exec(`
        INSERT INTO "Account" ("id", "publicKey", "updatedAt") VALUES ('${OWNER}', '${OWNER}', now());
        INSERT INTO "Project" ("id", "accountId", "name", "updatedAt") VALUES
            ('${PROJECT}', '${OWNER}', 'p1', now()), ('${OTHER_PROJECT}', '${OWNER}', 'p2', now());
        INSERT INTO "Automation" ("id", "projectId", "ownerAccountId", "payloadCiphertext", "viewerKeyId", "viewerKeyVersion",
            "viewerKeyEnvelope", "machineKeyVersion", "machineKeyEnvelope", "deletedAt", "updatedAt")
        SELECT 'automation-' || i, CASE WHEN i = 0 THEN '${OTHER_PROJECT}' ELSE '${PROJECT}' END, '${OWNER}', '\\x00'::bytea, 'k', 1,
            '\\x00'::bytea, 1, '\\x00'::bytea, CASE WHEN i % 7 = 3 THEN now() ELSE NULL END, now()
        FROM generate_series(0, ${AUTOMATIONS}) AS i;
        -- automation-1 has a long history; every other automation has a few runs.
        INSERT INTO "AutomationRun" ("id", "automationId", "generation", "scheduledFor", "machineAccountId", "machineId",
            "status", "claimTokenHash", "claimExpiresAt", "claimedAt", "updatedAt")
        SELECT 'run-' || a || '-' || r, 'automation-' || a, 1,
            timestamp '2026-11-01' + ((a * 37 + r * 11) % 500) * interval '1 minute',
            '${OWNER}', 'machine-1', 'COMPLETED', decode(md5(a || '-' || r), 'hex'), now(),
            -- (a * 13 + r * 29) % 400 repeats, so claimedAt ties across automations fall back to scheduledFor.
            timestamp '2026-11-01' + ((a * 13 + r * 29) % 400) * interval '1 minute', now()
        FROM generate_series(0, ${AUTOMATIONS}) AS a, generate_series(0, 200) AS r
        WHERE a = 1 OR r < 3;
    `);
    const query = pg.query.bind(pg);
    runReads = 0;
    pg.query = ((text: string, ...rest: unknown[]) => {
        if (/FROM\s+"public"\."AutomationRun"|FROM\s+"AutomationRun"/i.test(text)) runReads++;
        return (query as (...args: unknown[]) => unknown)(text, ...rest);
    }) as typeof pg.query;
    client = new PrismaClient({ adapter: new PrismaPGlite(pg) });
});
afterEach(async () => { await client?.$disconnect(); await pg?.close(); });

async function expectedPage(limit: number, automationId?: string) {
    const rows = await client.automationRun.findMany({
        where: { automation: { projectId: PROJECT }, ...(automationId ? { automationId } : {}) },
        orderBy: [{ claimedAt: 'desc' }, { scheduledFor: 'desc' }],
    });
    return rows.slice(0, limit);
}

describe('listAutomationRuns on a real schema', () => {
    it.each([1, 20, 100])('returns the project-wide newest page of %i in a bounded number of statements', async limit => {
        const expected = await expectedPage(limit);
        runReads = 0;

        const result = await listAutomationRuns(client as never, OWNER, PROJECT, { limit });

        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.value.map(run => [run.claimedAt.getTime(), run.scheduledFor.getTime()]))
            .toEqual(expected.map(run => [run.claimedAt.getTime(), run.scheduledFor.getTime()]));
        expect(runReads).toBeLessThanOrEqual(2);
        expect(result.value.every(run => run.automationId !== 'automation-0')).toBe(true);
        expect(result.value[0]).toEqual(await client.automationRun.findUnique({ where: { id: result.value[0].id } }));
    });

    it('filters to one automation of the project and reads no runs for a foreign one', async () => {
        const own = await listAutomationRuns(client as never, OWNER, PROJECT, { automationId: 'automation-1', limit: 20 });
        expect(own).toEqual({ ok: true, value: await expectedPage(20, 'automation-1') });

        runReads = 0;
        await expect(listAutomationRuns(client as never, OWNER, PROJECT, { automationId: 'automation-0', limit: 20 }))
            .resolves.toEqual({ ok: true, value: [] });
        expect(runReads).toBeLessThanOrEqual(1);
    });
});

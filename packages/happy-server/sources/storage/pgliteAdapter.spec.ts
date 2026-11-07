import { expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { PrismaClient } from '@prisma/client';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { Prisma6PGlite } from './pgliteAdapter';

it('round-trips standalone machine envelopes through real Prisma CRUD and transactions', async () => {
    const require = createRequire(resolve('package.json'));
    const { stdout } = await promisify(execFile)(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'diff', '--from-empty', '--to-schema-datamodel', 'prisma/schema.prisma', '--script'],
        { env: { ...process.env, DATABASE_URL: 'postgresql://unused:unused@localhost:5432/unused' }, maxBuffer: 1024 * 1024 });
    const pg = new PGlite();
    const client = new PrismaClient({ adapter: new Prisma6PGlite(pg) });
    try {
        await pg.exec(stdout);
        await client.account.create({ data: { id: 'qa', publicKey: 'qa' } });
        const original = new Uint8Array([0, 1, 127, 128, 255]);
        const machine = await client.machine.create({ data: { id: 'qa-win', accountId: 'qa', metadata: 'encrypted', dataEncryptionKey: original } });
        expect([...machine.dataEncryptionKey!]).toEqual([...original]);
        expect([...(await client.machine.findUniqueOrThrow({ where: { id: machine.id } })).dataEncryptionKey!]).toEqual([...original]);
        await client.$transaction(async tx => {
            const updated = await tx.machine.update({ where: { id: machine.id }, data: { dataEncryptionKey: new Uint8Array([255, 0]) } });
            expect([...updated.dataEncryptionKey!]).toEqual([255, 0]);
            expect([...(await tx.machine.findUniqueOrThrow({ where: { id: machine.id } })).dataEncryptionKey!]).toEqual([255, 0]);
        });
        await expect(client.$transaction(async tx => {
            await tx.machine.update({ where: { id: machine.id }, data: { dataEncryptionKey: new Uint8Array() } });
            throw new Error('rollback');
        })).rejects.toThrow('rollback');
        expect([...(await client.machine.findUniqueOrThrow({ where: { id: machine.id } })).dataEncryptionKey!]).toEqual([255, 0]);
        const rows = await client.$queryRawUnsafe<{ empty: Uint8Array; absent: Uint8Array | null; keys: Uint8Array[] }[]>("SELECT decode('', 'hex') AS empty, NULL::bytea AS absent, ARRAY[decode('00ff', 'hex'), decode('', 'hex')] AS keys");
        expect([...rows[0].empty]).toEqual([]);
        expect(rows[0].absent).toBeNull();
        expect(rows[0].keys.map(value => [...value])).toEqual([[0, 255], []]);
    } finally { await client.$disconnect(); await pg.close(); }
}, 30_000);

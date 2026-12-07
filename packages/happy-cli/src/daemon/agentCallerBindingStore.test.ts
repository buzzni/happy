import { afterEach, describe, expect, it } from 'vitest';
import { chmod, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import nacl from 'tweetnacl';
import { createAgentCallerBindingStore, type StoredCallerBinding } from './agentCallerBindingStore';

const record: StoredCallerBinding = { pid: 42, processStartedAt: 1_000,
    caller: { callerBindingId: 'binding-1', sessionId: 'source', runtimeId: 'runtime', machineId: 'machine', happyAccountId: 'account',
        scope: '/프로젝트/한글 폴더', depth: 0, hostEpoch: 'epoch-1', callerPublicKey: Buffer.from(nacl.sign.keyPair().publicKey).toString('base64url') },
    identity: { machineId: 'machine', happyAccountId: 'account', epoch: 'e1' } };
const homes: string[] = [];
async function home() { const dir = await mkdtemp(join(tmpdir(), 'caller-bindings-')); homes.push(dir); return dir; }
afterEach(async () => { await Promise.all(homes.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });

describe('agent caller binding store', () => {
    it('reads back what it saved, owner-only', async () => {
        const file = join(await home(), 'daemon', 'owner-contact-bindings.json');
        const store = createAgentCallerBindingStore(file);
        expect(await store.load()).toEqual([]);
        await store.save([record]);
        expect(await createAgentCallerBindingStore(file).load()).toEqual([record]);
        if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600);
        await store.save([]);
        expect(await store.load()).toEqual([]);
    });
    it('keeps the newest bindings within what it can read back', async () => {
        const file = join(await home(), 'owner-contact-bindings.json');
        const store = createAgentCallerBindingStore(file);
        const records = Array.from({ length: 1025 }, (_, index) => ({ ...record, pid: index + 1,
            caller: { ...record.caller, callerBindingId: `binding-${index + 1}`, sessionId: `session-${index + 1}` } }));
        await store.save(records);
        expect(await store.load()).toEqual(records.slice(1));
    });
    it('treats a file it cannot trust as empty', async () => {
        const dir = await home(), file = join(dir, 'owner-contact-bindings.json');
        const store = createAgentCallerBindingStore(file);
        await writeFile(file, '{not json', { mode: 0o600 });
        expect(await store.load()).toEqual([]);
        await writeFile(file, JSON.stringify({ version: 1, bindings: [{ ...record, caller: { ...record.caller, depth: -1 } }] }), { mode: 0o600 });
        expect(await store.load()).toEqual([]);
        if (process.platform === 'win32') return;
        await store.save([record]); await chmod(file, 0o644);
        expect(await store.load()).toEqual([]);
        const elsewhere = join(dir, 'elsewhere.json');
        await writeFile(elsewhere, await readFile(file, 'utf8'), { mode: 0o600 }); await rm(file); await symlink(elsewhere, file);
        expect(await store.load()).toEqual([]);
    });
});

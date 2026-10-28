import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, readdir, readFile, chmod, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PiiKeyCustody } from './keyCustody';
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function directory() { const root = await mkdtemp(join(tmpdir(), 'pii-keys-')); roots.push(root); return root; }
describe('PII key custody', () => {
    it('uses a 0600 file only when headless Secret Service absence is established', async () => {
        const root = await directory(); const loadNative = vi.fn();
        const keys = new PiiKeyCustody(root, { platform: 'linux', headlessServiceAbsent: () => true, loadNative });
        const created = await keys.create('a'); expect(created.key).toHaveLength(32); expect(created.backend).toBe('file');
        expect(await keys.read('a', 'file')).toEqual(created.key); expect(loadNative).not.toHaveBeenCalled();
        const path = join(root, (await readdir(root))[0]); await chmod(path, 0o644);
        await expect(keys.read('a', 'file')).rejects.toThrow('pii-key-unavailable');
        await chmod(path, 0o600); await unlink(path);
        await expect(keys.read('a', 'file')).rejects.toThrow('pii-key-unavailable');
    });
    it('pins Secret Service and never falls back on a locked store or missing existing key', async () => {
        const root = await directory(); const options: unknown[] = [];
        class Entry {
            constructor(_service: string, _id: string, option: unknown) { options.push(option); }
            async getSecret(): Promise<number[] | null> { throw new Error('locked synthetic'); }
            async setSecret() {} async deleteCredential() { return false; }
        }
        const keys = new PiiKeyCustody(root, { platform: 'linux', headlessServiceAbsent: () => false, loadNative: async () => ({ AsyncEntry: Entry }) });
        await expect(keys.create('a')).rejects.toThrow('pii-key-unavailable');
        await expect(keys.read('a', 'secret-service')).rejects.toThrow('pii-key-unavailable');
        expect(options).toEqual([{ linux: { store: 'secret-service' } }, { linux: { store: 'secret-service' } }]);
        expect(await readdir(root)).toEqual([]);
    });
    it('never loads keyring on Windows and stores only DPAPI output', async () => {
        const root = await directory(); const loadNative = vi.fn();
        const dpapi = vi.fn(async (operation: 'protect' | 'unprotect', data: Buffer) => operation === 'protect' ? Buffer.concat([Buffer.from('wrapped:'), data]) : data.subarray(8));
        const keys = new PiiKeyCustody(root, { platform: 'win32', loadNative, dpapi, protectDirectory: async () => {} });
        const result = await keys.create('a'); expect(result.backend).toBe('dpapi');
        expect(await keys.read('a', result.backend)).toEqual(result.key); expect(loadNative).not.toHaveBeenCalled();
        expect(await readFile(join(root, (await readdir(root))[0]), 'utf8')).toContain('wrapped:');
        expect(dpapi.mock.calls.map(call => call[0])).toEqual(['protect', 'unprotect']);
    });
    it.skipIf(process.platform !== 'win32')('reapplies private ACLs without privileged Set-Acl during DPAPI reads and deletion', async () => {
        const root = await directory(); const keys = new PiiKeyCustody(root);
        const created = await keys.create('synthetic-windows-repeat');
        expect(created.backend).toBe('dpapi');
        expect(await keys.read('synthetic-windows-repeat', 'dpapi')).toEqual(created.key);
        expect(await keys.read('synthetic-windows-repeat', 'dpapi')).toEqual(created.key);
        await keys.remove('synthetic-windows-repeat', 'dpapi');
        expect(await readdir(root)).toEqual([]);
    });

});

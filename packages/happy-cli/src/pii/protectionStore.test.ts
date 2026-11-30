import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, readdir, readFile, writeFile, rm, unlink, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PiiProtectionStore } from './protectionStore';
import { PiiRequestMasker } from './request';
import { PiiKeyCustody } from './keyCustody';

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function setup() {
    const root = await mkdtemp(join(tmpdir(), 'pii-store-')); roots.push(root);
    const keys = new PiiKeyCustody(join(root, 'keys'), { platform: 'linux', headlessServiceAbsent: () => true });
    return { root, keys, store: new PiiProtectionStore(join(root, 'records'), keys) };
}
const populated = () => {
    const masker = new PiiRequestMasker();
    masker.mask({ messages: [{ content: 'M87654321' }] }).commitExposure();
    masker.mask({ messages: [{ content: 'account 777-555-123456' }] }).commitExposure();
    return masker;
};
describe('local encrypted protection lifetime', () => {
    it('resumes SECRET mappings and field context from encrypted storage', async () => {
        const { root, store } = await setup();
        const masker = new PiiRequestMasker();
        const request = { messages: [{ content: [{ type: 'tool_use', input: { password: 'syntheticSecretOnly' } }] }] };
        const masked = masker.mask(request); masked.commitExposure();
        await store.create('secret-provider', 'session', masker);
        const disk = await Promise.all((await readdir(join(root, 'records'))).map(name => readFile(join(root, 'records', name), 'utf8')));
        expect(disk.join('')).not.toContain('syntheticSecretOnly');
        const resumed = await store.load('secret-provider');
        expect(resumed.mask(request)).toMatchObject({ body: masked.body, previouslyExposed: false });
        expect(resumed.table.restore('⟦SECRET_1⟧')).toBe('syntheticSecretOnly');
    });
    it('encrypts the full snapshot and resumes exposure warnings and spelling numbers', async () => {
        const { root, store } = await setup();
        await store.create('provider-a', 'session-a', populated());
        const disk = await Promise.all((await readdir(join(root, 'records'))).map(name => readFile(join(root, 'records', name), 'utf8')));
        expect(disk.join('')).not.toContain('777-555-123456'); expect(disk.join('')).not.toContain('M87654321');
        const resumed = await store.load('provider-a');
        expect(resumed.mask({ messages: [{ content: 'Passport M87654321 777555123456' }] })).toMatchObject({ previouslyExposed: true,
            body: { messages: [{ content: 'Passport ⟦PASSPORT_1⟧ ⟦ACCOUNT_1.2⟧' }] } });
    });
    it('retains shared provider state until the final reference and gives forks independent keys', async () => {
        const { store } = await setup();
        await store.create('provider-a', 'old', populated()); await store.attach('provider-a', 'continued');
        await store.fork('provider-a', 'provider-b', 'fork');
        await store.release('provider-a', 'old'); expect((await store.load('provider-a')).table.size).toBe(1);
        await store.release('provider-a', 'continued'); await expect(store.load('provider-a')).rejects.toThrow('pii-protection-unavailable');
        expect((await store.load('provider-b')).table.size).toBe(1);
    });
    it('refuses corruption, missing mapping/key and cross-provider envelope substitution', async () => {
        const { root, store } = await setup();
        await store.create('provider-a', 'a', populated()); await store.create('provider-b', 'b', populated());
        const files = (await readdir(join(root, 'records'))).filter(name => name.endsWith('.json'));
        const first = join(root, 'records', files[0]), second = join(root, 'records', files[1]);
        const original = await readFile(first); await writeFile(second, original);
        await expect(store.load(files[0].startsWith(store.recordKey('provider-a')) ? 'provider-b' : 'provider-a')).rejects.toThrow('pii-protection-unavailable');
        await unlink(first); await expect(store.load(files[0].startsWith(store.recordKey('provider-a')) ? 'provider-a' : 'provider-b')).rejects.toThrow('pii-protection-unavailable');
        await expect(store.create('provider-a', 'new', populated())).rejects.toThrow('pii-protection-unavailable');
    });
    it('refuses symlinked private storage', async () => {
        const { root, keys } = await setup(); await symlink(root, join(root, 'linked'));
        const store = new PiiProtectionStore(join(root, 'linked'), keys);
        await expect(store.create('a', 'b', populated())).rejects.toThrow('pii-protection-unavailable');
    });
    it('rejects stale writers and never recreates a missing key', async () => {
        const { root, store } = await setup(); await store.create('a', 'session', populated());
        const first = await store.load('a'), stale = await store.load('a');
        first.mask({ messages: [{ content: 'Passport M12345678' }] }).commitExposure();
        await store.save('a', 'session', first);
        await expect(store.save('a', 'session', stale)).rejects.toThrow('pii-protection-unavailable');
        expect((await store.load('a')).table.size).toBe(2);
        const keyFiles = await readdir(join(root, 'keys')); await unlink(join(root, 'keys', keyFiles[0]));
        await expect(store.load('a')).rejects.toThrow('pii-protection-unavailable');
        expect(await readdir(join(root, 'keys'))).toEqual([]);
    });
    it('detects authentication tag tampering and preserves the protected marker', async () => {
        const { root, store } = await setup(); await store.create('a', 'session', populated());
        const file = join(root, 'records', store.recordKey('a') + '.json');
        const envelope = JSON.parse(await readFile(file, 'utf8')); envelope.tag = Buffer.alloc(16).toString('base64');
        await writeFile(file, JSON.stringify(envelope));
        await expect(store.load('a')).rejects.toThrow('pii-protection-unavailable');
        expect(await readFile(join(root, 'records', store.recordKey('a') + '.protected'), 'utf8')).toBe('pii-v1');
    });

});

it('keeps provider namespaces stable across reloads and distinct across independent keys', async () => {
    const { root, keys, store } = await setup();
    await store.create('provider', 'session');
    const first = await store.providerNamespace('provider', 'session');
    expect(first).toMatch(/^[a-f0-9]{64}$/);
    const reopened = new PiiProtectionStore(join(root, 'records'), keys);
    expect(await reopened.providerNamespace('provider', 'session')).toBe(first);
    await expect(reopened.providerNamespace('provider', 'unbound')).rejects.toThrow('pii-protection-unavailable');
    await store.fork('provider', 'fork', 'fork-session');
    expect(await store.providerNamespace('fork', 'fork-session')).not.toBe(first);
    await store.release('provider', 'session');
    await expect(reopened.providerNamespace('provider', 'session')).rejects.toThrow('pii-protection-unavailable');
});

it('recovers an exact fork without replacing child mappings or requiring the deleted parent', async () => {
    const {root,keys,store}=await setup();
    const source=new PiiRequestMasker();source.mask({messages:[{content:'password=syntheticParent'}]}).commitExposure();
    await store.create('parent','parent-session',source);
    const sourceNamespace=await store.providerNamespace('parent','parent-session');
    await store.fork('parent','child','child-session');
    const child=await store.load('child');child.mask({messages:[{content:'password=syntheticChild'}]}).commitExposure();
    await store.save('child','child-session',child);
    const namespace=await store.providerNamespace('child','child-session');
    await store.fork('parent','child','child-session');
    expect((await store.load('child')).table.restore('⟦SECRET_2⟧')).toBe('syntheticChild');
    await store.release('parent','parent-session');
    const restarted=new PiiProtectionStore(join(root,'records'),keys);
    await restarted.fork('parent','child','child-session');
    expect(await restarted.providerNamespace('child','child-session')).toBe(namespace);
    expect(await restarted.inheritedProviderNamespaces('child','child-session')).toEqual([sourceNamespace]);
    expect((await restarted.load('child')).table.restore('⟦SECRET_1⟧')).toBe('syntheticParent');
    await expect(restarted.fork('other','child','child-session')).rejects.toThrow('pii-protection-unavailable');
    await expect(restarted.fork('parent','child','different-session')).rejects.toThrow('pii-protection-unavailable');
    await expect(restarted.fork('child','child','child-session')).rejects.toThrow('pii-protection-unavailable');
})

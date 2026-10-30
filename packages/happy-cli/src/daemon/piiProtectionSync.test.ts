import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PiiLaunchFence } from './piiLaunchFence';
import { synchronizePiiProtection } from './piiProtectionSync';
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
it('persists server evidence before launch and never removes it from an empty later snapshot', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pii-sync-')); roots.push(root);
    const directory = join(root, 'work'); await mkdir(directory);
    const fence = new PiiLaunchFence(join(root, 'state'));
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ version: 1, projects: [{ projectId: 'p', directory }] })));
    const refresh = () => synchronizePiiProtection({ configUrl: 'https://studio.test/api/me/mcp-config', token: 'synthetic', machineId: 'pc', fence, fetcher });
    fence.setSynchronizer(refresh);
    const start = vi.fn(async () => 'ordinary');
    await expect(fence.run({ directory }, start)).rejects.toThrow('pii-protection-not-ready');
    expect(fetcher).toHaveBeenCalledWith('https://studio.test/api/pii-protection/daemon/snapshot?machineId=pc&protocol=2', expect.objectContaining({ redirect: 'error', headers: { Authorization: 'Bearer synthetic' } }));
    fetcher.mockImplementation(async () => new Response('{"version":1,"projects":[]}'));
    await expect(fence.run({ directory }, start)).rejects.toThrow('pii-protection-not-ready');
    const restarted = new PiiLaunchFence(join(root, 'state'));
    await expect(restarted.run({ directory }, start)).rejects.toThrow('pii-protection-not-ready');
    expect(start).not.toHaveBeenCalled();
});
it('holds ordinary launches on fetch failure, invalid authority, oversized or malformed responses', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pii-sync-')); roots.push(root);
    const fence = new PiiLaunchFence(join(root, 'state'));
    const fetcher = vi.fn(async () => new Response('{"version":1,"projects":[]}'));
    const args = { configUrl: 'https://studio.test/api/me/mcp-config', token: 'synthetic', machineId: 'pc', fence, fetcher };
    fence.setSynchronizer(() => synchronizePiiProtection(args));
    const start = vi.fn(async () => 'ordinary');
    expect(await fence.run({ directory: root }, start)).toBe('ordinary');
    for (const response of [new Response('', { status: 404 }), new Response('{"version":3,"projects":[]}'), new Response('x'.repeat(1024 * 1024 + 1))]) {
        fetcher.mockImplementationOnce(async () => response);
        await expect(fence.run({ directory: root }, start)).rejects.toThrow('pii-protection-sync-required');
    }
    await expect(synchronizePiiProtection({ ...args, configUrl: 'http://remote.test/config' })).rejects.toThrow('pii-protection-sync-required');
    expect(start).toHaveBeenCalledTimes(1);
});

it('keeps ordinary launches concurrent when synchronization returns unchanged empty evidence', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pii-sync-')); roots.push(root);
    const fence = new PiiLaunchFence(join(root, 'state'));
    fence.setSynchronizer(() => synchronizePiiProtection({ configUrl: 'https://studio.test/config',
        token: 'synthetic', machineId: 'pc', fence, fetcher: async () => new Response('{"version":1,"projects":[]}') }));
    let release!: () => void; let ready!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { ready = resolve; });
    const first = fence.run({ directory: root }, async () => { ready(); await hold; });
    await started;
    const secondStart = vi.fn(async () => 'second');
    const second = fence.run({ directory: root }, secondStart);
    try { await vi.waitFor(() => expect(secondStart).toHaveBeenCalledOnce(), { timeout: 300 }); }
    finally { release(); await Promise.all([first, second]); }
});

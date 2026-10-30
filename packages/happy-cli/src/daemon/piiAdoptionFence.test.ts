import { ApiMachineClient } from '../api/apiMachine';
import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, rm, symlink, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PiiLaunchFence } from './piiLaunchFence';
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function setup() {
    const root = await mkdtemp(join(tmpdir(), 'pii-adoption-')); roots.push(root);
    const directory = join(root, 'project'); await mkdir(directory);
    const fenceRoot = join(root, 'state');
    return { root, directory, fenceRoot, fence: new PiiLaunchFence(fenceRoot) };
}
it('persists adopted protection across restarts and rejects stale installation snapshots', async () => {
    const { root, directory, fence, fenceRoot } = await setup();
    await fence.record({ projectId: 'p', changeId: '1', directory, sessionIds: [] });
    const input = { installationId: 'desktop-a', revision: '1', folders: [{ projectId: 'p', directory: join(root, 'adopted') }] };
    await fence.recordAdoptions(input);
    const restarted = new PiiLaunchFence(fenceRoot);
    await expect(restarted.recordAdoptions(input)).resolves.toMatchObject({ installationId: 'desktop-a', revision: '1', protectedProjectIds: ['p'] });
    await expect(restarted.recordAdoptions({ ...input, folders: [] })).rejects.toThrow('pii-adoption-stale');
    await restarted.recordAdoptions({ installationId: 'desktop-b', revision: '1', folders: [] });
    const launch = vi.fn();
    await expect(restarted.run({ directory: join(root, 'adopted') }, launch)).rejects.toThrow('pii-protection-not-ready');
    expect(launch).not.toHaveBeenCalled();
});
it('does not erase protected adopted evidence when a later snapshot omits it', async () => {
    const { root, directory, fence } = await setup();
    await fence.record({ projectId: 'p', changeId: '1', directory, sessionIds: [] });
    await fence.recordAdoptions({ installationId: 'a', revision: '1', folders: [{ projectId: 'p', directory: join(root, 'adopted') }] });
    expect((await fence.recordAdoptions({ installationId: 'a', revision: '2', folders: [] })).protectedProjectIds).toEqual(['p']);
    await expect(fence.recordAdoptions({ installationId: 'a', revision: '1', folders: [] })).rejects.toThrow('pii-adoption-stale');
    await expect(fence.run({ directory: join(root, 'adopted') }, vi.fn())).rejects.toThrow('pii-protection-not-ready');
});
it('rejects cross-project overlap with protected roots and other installations', async () => {
    const { root, directory, fence } = await setup();
    await fence.record({ projectId: 'p', changeId: '1', directory, sessionIds: [] });
    await expect(fence.recordAdoptions({ installationId: 'a', revision: '1', folders: [{ projectId: 'ordinary', directory }] })).rejects.toThrow('pii-adoption-overlap');
    await fence.recordAdoptions({ installationId: 'a', revision: '1', folders: [{ projectId: 'ordinary', directory: join(root, 'ordinary') }] });
    await expect(fence.recordAdoptions({ installationId: 'b', revision: '1', folders: [{ projectId: 'p', directory: join(root, 'ordinary', 'child') }] })).rejects.toThrow('pii-adoption-overlap');
});
it('checks newly learned protected roots against previously recorded ordinary adoptions', async () => {
    const { directory, fence } = await setup();
    await fence.recordAdoptions({ installationId: 'a', revision: '1', folders: [{ projectId: 'ordinary', directory }] });
    // Server protection evidence must still be persisted even when an overlap is discovered.
    await fence.record({ projectId: 'p', changeId: '1', directory, sessionIds: [] });
    await expect(fence.recordAdoptions({ installationId: 'a', revision: '2', folders: [{ projectId: 'ordinary', directory }] })).rejects.toThrow('pii-adoption-overlap');
    await expect(fence.run({ directory }, vi.fn())).rejects.toThrow('pii-protection-not-ready');
});

it('retains an adoption learned before its authoritative protection flag arrives', async () => {
    const { root, directory, fence, fenceRoot } = await setup();
    const adopted = join(root, 'early-adoption');
    await fence.recordAdoptions({ installationId: 'a', revision: '1', folders: [{ projectId: 'p', directory: adopted }] });
    await fence.record({ projectId: 'p', changeId: '1', directory, sessionIds: [] });
    expect((await fence.recordAdoptions({ installationId: 'a', revision: '2', folders: [] })).protectedProjectIds).toEqual(['p']);
    await expect(new PiiLaunchFence(fenceRoot).run({ directory: adopted }, vi.fn())).rejects.toThrow('pii-protection-not-ready');
});

it('routes the account machine RPC through durable adoption validation without claiming finalization', async () => {
    const { directory, fence } = await setup();
    await fence.record({ projectId: 'p', changeId: '1', directory, sessionIds: [] });
    const client = new ApiMachineClient('synthetic-token', { id: 'machine-1', encryptionKey: new Uint8Array(32), encryptionVariant: 'legacy' } as any);
    client.setRPCHandlers({ spawnSession: vi.fn(), stopSession: vi.fn(), requestShutdown: vi.fn(),
        portRegistry: { allocate() {}, get() {}, release() {}, list: () => [], sweep() {} },
        recordPiiAdoptions: async (input: unknown) => { await fence.recordAdoptions(input); return { recorded: true, finalized: false }; },
    } as any);
    const handler = (client as any).rpcHandlerManager.handlers.get('machine-1:pii:record-adoptions');
    expect(await handler({ installationId: 'a', revision: '1', folders: [{ projectId: 'p', directory }] })).toEqual({ recorded: true, finalized: false });
    await expect(handler({ installationId: 'a', revision: '1', folders: [] })).rejects.toThrow('pii-adoption-stale');
    await expect(handler({ installationId: 'b', revision: '1', folders: [], piiProtection: false })).rejects.toThrow('pii-protection-unavailable');
});

it('retains server-known ordinary roots for protected adoption checks across restart', async () => {
    const { root, directory, fence, fenceRoot } = await setup();
    const ordinary = join(root, 'ordinary');
    await fence.recordBatch([{ projectId: 'p', changeId: '1', directory, sessionIds: [] }], [{ projectId: 'ordinary', directory: ordinary }]);
    await expect(new PiiLaunchFence(fenceRoot).recordAdoptions({ installationId: 'a', revision: '1',
        folders: [{ projectId: 'p', directory: join(ordinary, 'child') }] })).rejects.toThrow('pii-adoption-overlap');
    await expect(fence.run({ directory: ordinary }, vi.fn())).rejects.toThrow('pii-protection-sync-required');
});


it('rechecks previously saved ordinary paths after filesystem aliases change', async () => {
    const { root, directory, fence } = await setup();
    const ordinary = join(root, 'ordinary'); const adopted = join(root, 'adopted');
    await mkdir(ordinary); await mkdir(adopted);
    await fence.recordBatch([{ projectId: 'p', changeId: '1', directory, sessionIds: [] }], [{ projectId: 'ordinary', directory: ordinary }]);
    await rm(ordinary, { recursive: true });
    await symlink(adopted, ordinary, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(fence.recordAdoptions({ installationId: 'a', revision: '1',
        folders: [{ projectId: 'p', directory: adopted }] })).rejects.toThrow('pii-adoption-overlap');
});


it('reads legacy evidence and explicitly versions the extended durable inventory', async () => {
    const { directory, fence, fenceRoot } = await setup();
    await fence.record({ projectId: 'p', changeId: '1', directory, sessionIds: [] });
    const path = join(fenceRoot, 'launch-fence.json');
    const current = JSON.parse(await readFile(path, 'utf8'));
    expect(current.version).toBe(2);
    delete current.folders; current.version = 1;
    await writeFile(path, JSON.stringify(current));
    const legacy = new PiiLaunchFence(fenceRoot);
    await expect(legacy.run({ directory }, vi.fn())).rejects.toThrow('pii-protection-not-ready');
    await legacy.recordAdoptions({ installationId: 'a', revision: '1', folders: [{ projectId: 'p', directory }] });
    expect(JSON.parse(await readFile(path, 'utf8')).version).toBe(2);
});

import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PiiLaunchFence } from './piiLaunchFence';
import { synchronizePiiProtection } from './piiProtectionSync';
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function setup() {
    const root = await mkdtemp(join(tmpdir(), 'pii-receipt-')); roots.push(root);
    const real = join(root, 'real'); await mkdir(real);
    const directory = join(root, 'link'); await symlink(real, directory);
    const state = join(root, 'state');
    const project = { projectId: 'p', changeId: '12', directory, state: 'pending' };
    return { root, real, directory, state, project, fence: new PiiLaunchFence(state) };
}
it('sends canonical receipt on the daemon connection only after durable write and retains it after restart', async () => {
    const s = await setup();
    const fetcher = vi.fn(async (input: string | URL | Request, options?: RequestInit) => {
        const url = String(input);
        if (new URL(url).pathname.endsWith('/snapshot')) return new Response(JSON.stringify({ version: 2, projects: [s.project] }));
        const disk = JSON.parse(await readFile(join(s.state, 'launch-fence.json'), 'utf8'));
        expect(disk.records).toContainEqual({ projectId: 'p', changeId: '12', directory: s.real, sessionIds: [] });
        expect(options?.redirect).toBe('error');
        expect(JSON.parse(options!.body as string)).toEqual({ projectId: 'p', changeId: '12', machineId: 'pc', directory: s.directory, canonicalDirectory: s.real, platform: process.platform });
        return new Response('{"recorded":true,"executionReady":false}');
    });
    await synchronizePiiProtection({ configUrl: 'https://studio.test/config', token: 'synthetic', machineId: 'pc', fence: s.fence, fetcher });
    expect(fetcher).toHaveBeenCalledTimes(2);
    await expect(new PiiLaunchFence(s.state).run({ directory: s.real }, async () => 'bad')).rejects.toThrow('pii-protection-not-ready');
});
it('sends no receipt when durable storage fails', async () => {
    const s = await setup(); await mkdir(s.state, { mode: 0o700 });
    await writeFile(join(s.state, 'launch-fence.json'), 'corrupt', { mode: 0o600 });
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ version: 2, projects: [s.project] })));
    await expect(synchronizePiiProtection({ configUrl: 'https://studio.test', token: 'synthetic', machineId: 'pc', fence: s.fence, fetcher })).rejects.toThrow('pii-protection-sync-required');
    expect(fetcher).toHaveBeenCalledTimes(1);
});
it('retains evidence and retries the same receipt if the ACK response was lost', async () => {
    const s = await setup(); const bodies: string[] = [];
    let fail = true;
    const fetcher = vi.fn(async (input: string | URL | Request, options?: RequestInit) => {
        const url = String(input);
        if (url.includes('/snapshot')) return new Response(JSON.stringify({ version: 2, projects: [s.project] }));
        bodies.push(options!.body as string);
        if (fail) { fail = false; throw new Error('lost'); }
        return new Response('{"recorded":true,"executionReady":false}');
    });
    const args = { configUrl: 'https://studio.test', token: 'synthetic', machineId: 'pc', fence: s.fence, fetcher };
    await expect(synchronizePiiProtection(args)).rejects.toThrow('pii-protection-sync-required');
    await synchronizePiiProtection({ ...args, fence: new PiiLaunchFence(s.state) });
    expect(bodies).toHaveLength(2); expect(bodies[0]).toBe(bodies[1]);
});

it.each(['expired', 'deleted'])('keeps %s evidence but does not ACK an ineligible receipt', async state => {
    const s = await setup();
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ version: 2, projects: [{ ...s.project, state }] })));
    await synchronizePiiProtection({ configUrl: 'https://studio.test', token: 'synthetic', machineId: 'pc', fence: s.fence, fetcher });
    expect(fetcher).toHaveBeenCalledTimes(1);
    await expect(new PiiLaunchFence(s.state).run({ directory: s.real }, async () => 'unsafe')).rejects.toThrow('pii-protection-not-ready');
});

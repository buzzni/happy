import nacl from 'tweetnacl';
import { signPiiReceipt } from './piiReceiptProof';
import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PiiLaunchFence } from './piiLaunchFence';
import { synchronizePiiProtection, recordAndAcknowledgePiiAdoptions, refreshPiiProject } from './piiProtectionSync';
const key = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(7));
const signReceipt = (receipt: Parameters<typeof signPiiReceipt>[0], audience: string) => signPiiReceipt(receipt, audience, key.secretKey, 1793370000000);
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
it.each(['pending', 'recorded'])('signs %s canonical evidence only after durable write and retains it after restart', async state => {
    const s = await setup(); s.project.state = state;
    const fetcher = vi.fn(async (input: string | URL | Request, options?: RequestInit) => {
        const url = String(input);
        if (new URL(url).pathname.endsWith('/snapshot')) return new Response(JSON.stringify({ version: 2, projects: [s.project] }));
        const disk = JSON.parse(await readFile(join(s.state, 'launch-fence.json'), 'utf8'));
        expect(disk.records).toContainEqual({ projectId: 'p', changeId: '12', directory: s.real, sessionIds: [] });
        expect(options?.redirect).toBe('error');
        expect(JSON.parse(options!.body as string)).toMatchObject({ proof: { version: 1, audience: 'https://studio.test', signature: expect.any(String) }, projectId: 'p', changeId: '12', machineId: 'pc', directory: s.directory, canonicalDirectory: s.real, platform: process.platform });
        return new Response('{"recorded":true,"executionReady":false}');
    });
    await synchronizePiiProtection({ configUrl: 'https://studio.test/config', token: 'synthetic', machineId: 'pc', fence: s.fence, fetcher, signReceipt });
    expect(fetcher).toHaveBeenCalledTimes(2);
    await expect(new PiiLaunchFence(s.state).run({ directory: s.real }, async () => 'bad')).rejects.toThrow('pii-protection-not-ready');
});
it('sends no receipt when durable storage fails', async () => {
    const s = await setup(); await mkdir(s.state, { mode: 0o700 });
    await writeFile(join(s.state, 'launch-fence.json'), 'corrupt', { mode: 0o600 });
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ version: 2, projects: [s.project] })));
    await expect(synchronizePiiProtection({ configUrl: 'https://studio.test', token: 'synthetic', machineId: 'pc', fence: s.fence, fetcher, signReceipt })).rejects.toThrow('pii-protection-sync-required');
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
    const args = { configUrl: 'https://studio.test', token: 'synthetic', machineId: 'pc', fence: s.fence, fetcher, signReceipt };
    await expect(synchronizePiiProtection(args)).rejects.toThrow('pii-protection-sync-required');
    await synchronizePiiProtection({ ...args, fence: new PiiLaunchFence(s.state) });
    expect(bodies).toHaveLength(2); expect(bodies[0]).toBe(bodies[1]);
});

it.each(['expired', 'deleted'])('keeps %s evidence but does not ACK an ineligible receipt', async state => {
    const s = await setup();
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ version: 2, projects: [{ ...s.project, state }] })));
    await synchronizePiiProtection({ configUrl: 'https://studio.test', token: 'synthetic', machineId: 'pc', fence: s.fence, fetcher, signReceipt });
    expect(fetcher).toHaveBeenCalledTimes(1);
    await expect(new PiiLaunchFence(s.state).run({ directory: s.real }, async () => 'unsafe')).rejects.toThrow('pii-protection-not-ready');
});

it('never posts an unsigned ACK when the device key is unavailable', async () => {
    const s = await setup();
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ version: 2, projects: [s.project] })));
    await expect(synchronizePiiProtection({ configUrl: 'https://studio.test', token: 'synthetic', machineId: 'pc', fence: s.fence, fetcher })).rejects.toThrow('pii-protection-sync-required');
    expect(fetcher).toHaveBeenCalledTimes(1);
    await expect(new PiiLaunchFence(s.state).run({ directory: s.real }, async () => 'bad')).rejects.toThrow('pii-protection-not-ready');
});

it('ACKs installation metadata only after local persistence and retries a lost response', async () => {
    const s = await setup(); const adopted = join(s.root, 'private-adopted');
    let loseResponse = true; const adoptionBodies: any[] = [];
    const fetcher = vi.fn(async (input: string | URL | Request, options?: RequestInit) => {
        if (String(input).includes('/snapshot')) return new Response(JSON.stringify({ version: 2, projects: [s.project] }));
        const body = JSON.parse(options!.body as string);
        if (!body.adoption) return new Response('{"recorded":true,"executionReady":false}');
        const disk = JSON.parse(await readFile(join(s.state, 'launch-fence.json'), 'utf8'));
        expect(disk.installations[0].folders).toEqual([{ projectId: 'p', directory: adopted }]);
        expect(options!.body as string).not.toContain(adopted);
        adoptionBodies.push(body);
        if (loseResponse) { loseResponse = false; throw new Error('lost'); }
        return new Response('{"recorded":true,"executionReady":false,"adoptionRecorded":true}');
    });
    const options = { configUrl: 'https://studio.test', token: 'synthetic', machineId: 'pc', fence: s.fence, signReceipt, fetcher };
    const inventory = { installationId: 'desktop-a', revision: '9', folders: [{ projectId: 'p', directory: adopted }] };
    await expect(recordAndAcknowledgePiiAdoptions(options, inventory)).rejects.toThrow('pii-protection-sync-required');
    expect(await recordAndAcknowledgePiiAdoptions({ ...options, fence: new PiiLaunchFence(s.state) }, inventory))
        .toEqual({ recorded: true, adoptionRecorded: true, finalized: false });
    expect(adoptionBodies).toHaveLength(2);
    expect(adoptionBodies[0]).toEqual(adoptionBodies[1]);
    expect(adoptionBodies[0].adoption).toEqual({ installationId: 'desktop-a', revision: '9' });
});

it('negotiates protocol 2 when an older server interprets the new version as legacy', async () => {
    const s = await setup();
    const requested: string[] = [];
    const fetcher = vi.fn(async (input: string | URL | Request) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith('/snapshot')) {
            requested.push(url.searchParams.get('protocol')!);
            return new Response(JSON.stringify(url.searchParams.get('protocol') !== '2'
                ? { version: 1, projects: [{ projectId: 'p', directory: s.directory }] }
                : { version: 2, projects: [s.project] }));
        }
        return new Response('{"recorded":true,"executionReady":false}');
    });
    await synchronizePiiProtection({ configUrl: 'https://studio.test', token: 'synthetic', machineId: 'pc', fence: s.fence, signReceipt, fetcher });
    expect(requested).toEqual(['5', '4', '3', '2']);
    expect(fetcher).toHaveBeenCalledTimes(5);
});

it('sends a distinct inventory-bound final ACK only after the target exists and is durable', async () => {
    const s = await setup();
    const sent: any[] = [];
    const fetcher = vi.fn(async (input: string | URL | Request, options?: RequestInit) => {
        if (String(input).includes('/snapshot')) return new Response(JSON.stringify({ version: 4, revision: '7', projects: [s.project], folders: [{ projectId: 'p', directory: s.directory }] }));
        const receipt = JSON.parse(options!.body as string); sent.push(receipt);
        const persisted = JSON.parse(await readFile(join(s.state, 'launch-fence.json'), 'utf8'));
        expect(persisted.records).toContainEqual(expect.objectContaining({ projectId: 'p', directory: s.real }));
        if (receipt.finalization) {
            expect(receipt.finalization).toEqual({ revision: '7', folders: [{ projectId: 'p', directory: s.directory, canonicalDirectory: s.real }] });
            expect(receipt.proof.signature).not.toBe(sent[0].proof.signature);
            return new Response('{"recorded":true,"executionReady":false,"folderFinalized":true,"revision":"7"}');
        }
        return new Response('{"recorded":true,"executionReady":false}');
    });
    expect(await refreshPiiProject({ configUrl: 'https://studio.test', token: 'synthetic', machineId: 'pc', fence: s.fence, signReceipt, fetcher }, { projectId: 'p' })).toEqual({ synchronized: true, projectId: 'p', machineId: 'pc', directory: s.directory, changeId: '12', revision: '7', executionReady: false });
    expect(sent).toHaveLength(2);
    expect(sent[0].finalization).toBeUndefined();
});

it('does not finalize an uncreated folder and retries finalization with the same change after creation', async () => {
    const s = await setup(); const directory = join(s.root, 'uncreated');
    const finals: any[] = [];
    const fetcher = vi.fn(async (input: string | URL | Request, options?: RequestInit) => {
        if (String(input).includes('/snapshot')) return new Response(JSON.stringify({ version: 4, revision: '7', projects: [{ ...s.project, directory }], folders: [{ projectId: 'p', directory }] }));
        const receipt = JSON.parse(options!.body as string);
        if (receipt.finalization) { finals.push(receipt); return new Response('{"recorded":true,"executionReady":false,"folderFinalized":true,"revision":"7"}'); }
        return new Response('{"recorded":true,"executionReady":false}');
    });
    const args = { configUrl: 'https://studio.test', token: 'synthetic', machineId: 'pc', fence: s.fence, signReceipt, fetcher };
    await synchronizePiiProtection(args); expect(finals).toHaveLength(0);
    await mkdir(directory); await synchronizePiiProtection(args);
    expect(finals).toHaveLength(1); expect(finals[0].changeId).toBe(s.project.changeId);
});

it('retries a lost final ACK and rejects a response bound to another inventory revision', async () => {
    const s = await setup(); let fail = true; let wrongRevision = false; const finalReceipts: any[] = [];
    const fetcher = vi.fn(async (input: string | URL | Request, options?: RequestInit) => {
        if (String(input).includes('/snapshot')) return new Response(JSON.stringify({ version: 4, revision: '7', projects: [{ ...s.project, state: 'recorded' }], folders: [{ projectId: 'p', directory: s.directory }] }));
        const receipt = JSON.parse(options!.body as string); finalReceipts.push(receipt);
        if (fail) throw new Error('synthetic lost response');
        return new Response(JSON.stringify({ recorded: true, executionReady: false, folderFinalized: true, revision: wrongRevision ? '8' : '7' }));
    });
    const args = { configUrl: 'https://studio.test', token: 'synthetic', machineId: 'pc', fence: s.fence, signReceipt, fetcher };
    await expect(synchronizePiiProtection(args)).rejects.toThrow('pii-protection-sync-required');
    fail = false; await synchronizePiiProtection(args);
    expect(finalReceipts[1]).toEqual(finalReceipts[0]);
    wrongRevision = true;
    await expect(synchronizePiiProtection(args)).rejects.toThrow('pii-protection-sync-required');
});

it('rejects malformed refresh scope and absent project without claiming synchronization', async () => {
    const s = await setup();
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ version: 4, revision: '7', projects: [], folders: [] })));
    const args = { configUrl: 'https://studio.test', token: 'synthetic', machineId: 'pc', fence: s.fence, signReceipt, fetcher };
    await expect(refreshPiiProject(args, { projectId: 'p', machineId: 'other' })).rejects.toThrow('pii-protection-sync-required');
    expect(fetcher).not.toHaveBeenCalled();
    await expect(refreshPiiProject({ ...args, signReceipt: undefined }, { projectId: 'p' })).rejects.toThrow('pii-protection-sync-required');
    expect(fetcher).not.toHaveBeenCalled();
    await expect(refreshPiiProject(args, { projectId: 'p' })).rejects.toThrow('pii-protection-sync-required');
});

it('serializes refreshes with periodic synchronization before fetching the next inventory', async () => {
    const s = await setup();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const fetcher = vi.fn(async () => { await gate; return new Response(JSON.stringify({ version: 4, revision: '7', projects: [], folders: [] })); });
    const args = { configUrl: 'https://studio.test', token: 'synthetic', machineId: 'pc', fence: s.fence, signReceipt, fetcher };
    const first = synchronizePiiProtection(args);
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    const second = refreshPiiProject(args, { projectId: 'p' }).catch(error => error.message);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(fetcher).toHaveBeenCalledTimes(1);
    release(); await first;
    expect(await second).toBe('pii-protection-sync-required');
    expect(fetcher).toHaveBeenCalledTimes(2);
});

it('does not report fresh confirmation when only legacy evidence was acknowledged', async () => {
    const s = await setup();
    const fetcher = vi.fn(async (url: string | URL | Request) => String(url).includes('/snapshot')
        ? new Response(JSON.stringify({ version: 2, projects: [s.project] }))
        : new Response('{"recorded":true,"executionReady":false}'));
    await expect(refreshPiiProject({ configUrl: 'https://studio.test', token: 'synthetic', machineId: 'pc', fence: s.fence, signReceipt, fetcher }, { projectId: 'p' })).rejects.toThrow('pii-protection-sync-required');
});

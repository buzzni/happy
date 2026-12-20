import { expect, it, vi } from 'vitest';
import { moveAutomations } from './projectAutomationMove';
import type { Tx } from '@/storage/inTx';

function fixture() {
    const project = { id: 'p', accountId: 'owner', config: { machineId: 'old', other: true }, automationMove: null };
    const update = vi.fn(({ data }) => Object.assign(project, data));
    const tx = {
        project: { findUnique: async () => project, update },
        automation: { findMany: async () => [] },
        automationRun: { findFirst: vi.fn(), updateMany: vi.fn() },
        automationExecutionQuestion: { findFirst: async () => null },
        sessionFollowup: { findMany: async () => [], updateMany: vi.fn(async () => ({ count: 0 })) },
    };
    return { tx: tx as unknown as Tx, project, update, expire: tx.automationRun.updateMany, run: tx.automationRun.findFirst };
}
const prepare = { action: 'prepare', source: 'old', target: 'new' } as const;
it('resumes one move, rejects stale cancellation and keeps unrelated settings', async () => {
    const { tx, project } = fixture();
    const move = (body: Parameters<typeof moveAutomations>[3]) => moveAutomations(tx, 'owner', 'p', body);
    const first = await move(prepare);
    expect(first.moveId).toBeTruthy();
    expect(await move(prepare)).toEqual(first);
    await expect(move({ ...prepare, action: 'cancel', moveId: 'stale' })).rejects.toThrow();
    expect(project.automationMove).toBeTruthy();
    await move({ ...prepare, action: 'commit', moveId: first.moveId!, directory: '/한글', rows: [] });
    expect(project.config).toMatchObject({ machineId: 'new', other: true });
    expect(project.automationMove).toBeNull();
});
it('refuses other users and active runs before freezing', async () => {
    const { tx, update, run } = fixture();
    await expect(moveAutomations(tx, 'other', 'p', prepare)).rejects.toThrow();
    run.mockResolvedValue({ id: 'active' });
    await expect(moveAutomations(tx, 'owner', 'p', prepare)).rejects.toThrow('automation-move-running');
    expect(update).not.toHaveBeenCalled();
});

it('moves a paused row in place and publishes one tombstone before the new generation', async () => {
    const { tx, project } = fixture();
    const bytes = new Uint8Array(32);
    Object.assign(project, { automationViewerPublicKey: bytes, automationViewerKeyVersion: 1 });
    const row = { id: 'a', projectId: 'p', runRequestedAt: new Date(0), revision: 8, generation: 4, paused: true, machineAccountId: 'owner', machineId: 'old', payloadVersion: 1 };
    const change = vi.fn();
    const last = new Date(Date.now() + 10000);
    Object.assign(tx.automationRun, { findFirst: async ({ orderBy }: { orderBy?: object }) => orderBy ? { scheduledFor: last } : null });
    Object.assign(tx, {
        machine: { findUnique: async () => ({ id: 'new', accountId: 'owner', automationPublicKey: bytes, automationKeyVersion: 2 }) },
        automation: {
            findMany: async () => [row], findFirst: async () => row,
            updateMany: vi.fn(async ({ data }) => {
                expect(data).not.toHaveProperty('paused');
                expect(data.enabledAt.getTime()).toBe(last.getTime() + 1);
                expect(data.generation).toEqual({ increment: 1 });
                return { count: 1 };
            }),
            findUnique: async () => ({ ...row, machineId: 'new', generation: 5, revision: 9 }),
        },
        automationChange: { create: change },
    });
    const { moveId } = await moveAutomations(tx, 'owner', 'p', prepare);
    const request = { ...prepare, action: 'commit' as const, moveId: moveId!, directory: '/작업' };
    await expect(moveAutomations(tx, 'owner', 'p', { ...request, rows: [] })).rejects.toThrow();
    expect(project.automationMove).toBeTruthy();
    const encrypted = Buffer.from(bytes).toString('base64');
    await moveAutomations(tx, 'owner', 'p', { ...request, rows: [{ id: 'a', expectedRevision: 8,
        payloadVersion: 1, payloadCiphertext: encrypted, viewerKeyId: 'viewer', viewerKeyVersion: 1,
        viewerKeyEnvelope: encrypted, machineKeyVersion: 2, machineKeyEnvelope: encrypted }] });
    expect(change.mock.calls.map(([{ data }]) => [data.automationId, data.machineId, data.kind, data.generation]))
        .toEqual([['a', 'old', 'TOMBSTONE', 5], ['a', 'new', 'UPSERT', 5]]);
});

it('keeps old schedules available until recovery can commit atomically', async () => {
    const { tx, update } = fixture();
    const result = await moveAutomations(tx, 'owner', 'p', { ...prepare, recovery: true });
    expect(result.moveId).toBeNull();
    expect(update).not.toHaveBeenCalled();
    await moveAutomations(tx, 'owner', 'p', { ...prepare, action: 'commit', moveId: null, directory: '/새 위치', rows: [] });
    expect(update).toHaveBeenCalledTimes(1);
});

it('clears expired claims and abandoned runs only in the moving project before checking for live runs', async () => {
    const { tx, run, expire } = fixture();
    let abandoned = false;
    expire.mockImplementation(({ where, data }) => {
        expect(where.automation).toEqual({ projectId: 'p' });
        if (where.status === 'CLAIMED') {
            expect(where.claimExpiresAt).toEqual({ lt: data.completedAt });
            expect(data.status).toBe('EXPIRED');
        } else {
            expect(where.status).toBe('RUNNING');
            expect(where.OR).toEqual([{ runLeaseExpiresAt: null }, { runLeaseExpiresAt: { lt: data.completedAt } }]);
            expect(data.status).toBe('ABANDONED');
            abandoned = true;
        }
        return { count: 1 };
    });
    run.mockImplementation(() => abandoned ? null : { id: 'old-run' });
    expect((await moveAutomations(tx, 'owner', 'p', prepare)).moveId).toBeTruthy();
    expect(tx.automationRun.updateMany).toHaveBeenCalledTimes(2);
});

it('inspects only live automation IDs before freezing', async () => {
    const { tx } = fixture();
    const findMany = vi.fn(async () => [{ id: 'a' }]);
    Object.assign(tx.automation, { findMany });
    expect(await moveAutomations(tx, 'owner', 'p', { action: 'inspect' })).toMatchObject({ count: 1, ids: ['a'] });
    expect(findMany).toHaveBeenCalledWith({ where: { projectId: 'p', deletedAt: null }, select: { id: true } });
});

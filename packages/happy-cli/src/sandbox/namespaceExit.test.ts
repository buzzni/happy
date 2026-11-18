import { afterEach, describe, expect, it } from 'vitest';
import { chmod, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { watchSandboxNamespace } from './namespaceExit';

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

async function fixtureProc() {
    const root = await mkdtemp(join(tmpdir(), 'pii-namespace-proc-')); roots.push(root);
    const put = async (pid: number, row: { ppid: number; state?: string; start?: number; nspid: number[]; comm?: string }) => {
        await mkdir(join(root, String(pid)), { recursive: true });
        const fields = [row.state ?? 'S', row.ppid, ...Array(17).fill(0), row.start ?? 100];
        await writeFile(join(root, String(pid), 'stat'), `${pid} (${row.comm ?? 'bwrap'}) ${fields.join(' ')} 0 0\n`);
        await writeFile(join(root, String(pid), 'status'), `Name:\t${row.comm ?? 'bwrap'}\nNSpid:\t${row.nspid.join('\t')}\n`);
    };
    const remove = (pid: number) => rm(join(root, String(pid)), { recursive: true, force: true });
    // sudo 10 → launcher 11 → outer bwrap 12 → namespace init 13 → bootstrap 14 → provider 15
    await put(10, { ppid: 1, nspid: [10], comm: 'sudo' });
    await put(11, { ppid: 10, nspid: [11], comm: 'node' });
    await put(12, { ppid: 11, nspid: [12] });
    await put(13, { ppid: 12, nspid: [13, 1] });
    await put(14, { ppid: 13, nspid: [14, 2], comm: 'node' });
    await put(15, { ppid: 14, nspid: [15, 3], comm: 'claude (cli)' });
    return { root, put, remove };
}

describe('host evidence that a launcher PID namespace exited', () => {
    it('confirms only after the namespace init itself is gone, even when the launcher chain exited first', async () => {
        const proc = await fixtureProc(), watch = watchSandboxNamespace(10, { proc: proc.root, intervalMs: 5 });
        await new Promise(resolve => setTimeout(resolve, 20)); // discovered while the tree runs
        for (const pid of [10, 11, 12, 14, 15]) await proc.remove(pid);
        let settled: boolean | undefined; const exited = watch.exited(1000).then(value => { settled = value; });
        await new Promise(resolve => setTimeout(resolve, 30));
        expect(settled).toBeUndefined(); // init 13 still alive: the kernel has not reaped every member
        await proc.remove(13); await exited;
        expect(settled).toBe(true);
    });
    it('accepts a zombie namespace init and rejects a recycled pid as the same process', async () => {
        const proc = await fixtureProc(), watch = watchSandboxNamespace(10, { proc: proc.root, intervalMs: 5 });
        await new Promise(resolve => setTimeout(resolve, 20));
        await proc.put(13, { ppid: 1, state: 'Z', nspid: [13, 1] });
        expect(await watch.exited(200)).toBe(true);
        const again = await fixtureProc(), recycled = watchSandboxNamespace(10, { proc: again.root, intervalMs: 5 });
        await new Promise(resolve => setTimeout(resolve, 20));
        await again.put(13, { ppid: 1, start: 999, nspid: [13] });
        expect(await recycled.exited(200)).toBe(true);
    });
    it.each(['unreadable', 'empty', 'malformed-start'])('treats an %s init record as unconfirmable, not as exited', async reason => {
        const proc = await fixtureProc(), watch = watchSandboxNamespace(10, { proc: proc.root, intervalMs: 5 });
        await new Promise(resolve => setTimeout(resolve, 20));
        const stat = join(proc.root, '13', 'stat');
        if (reason === 'unreadable') { if (process.getuid?.() === 0) return; await chmod(stat, 0); }
        if (reason === 'empty') await writeFile(stat, '');
        if (reason === 'malformed-start') await writeFile(stat, '13 (bwrap) S 12 ' + '0 '.repeat(17) + 'later 0 0\n');
        expect(await watch.exited(100)).toBe(false);
    });
    it('does not follow a recycled launcher pid into another process tree', async () => {
        const proc = await fixtureProc();
        for (const pid of [11, 12, 13, 14, 15]) await proc.remove(pid); // only the just-spawned launcher exists
        const watch = watchSandboxNamespace(10, { proc: proc.root, intervalMs: 5 });
        await proc.put(10, { ppid: 1, start: 555, nspid: [10], comm: 'other' }); // pid reused before discovery
        await proc.put(21, { ppid: 10, nspid: [21] });
        await proc.put(22, { ppid: 21, nspid: [22, 1] });
        await new Promise(resolve => setTimeout(resolve, 20));
        await proc.remove(22);
        expect(await watch.exited(60)).toBe(false);
    });
    it('never confirms a namespace it did not observe, and times out on one that stays alive', async () => {
        const proc = await fixtureProc();
        expect(await watchSandboxNamespace(99, { proc: proc.root, intervalMs: 5 }).exited(50)).toBe(false);
        const watch = watchSandboxNamespace(10, { proc: proc.root, intervalMs: 5 });
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(await watch.exited(50)).toBe(false);
    });
});

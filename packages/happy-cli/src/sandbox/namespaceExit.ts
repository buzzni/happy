import { readdirSync, readFileSync } from 'node:fs';

type ProcRecord = { kind: 'row'; ppid: number; state: string; start: string } | { kind: 'gone' } | { kind: 'unknown' };
function read(proc: string, pid: number): ProcRecord {
    let text: string;
    try { text = readFileSync(`${proc}/${pid}/stat`, 'utf8'); } catch (error) {
        // Only a missing process is evidence; a denied or failed read is not.
        const code = (error as NodeJS.ErrnoException).code;
        return code === 'ENOENT' || code === 'ESRCH' ? { kind: 'gone' } : { kind: 'unknown' };
    }
    // comm may contain spaces or parentheses; the fixed fields follow the last ')'.
    const end = text.lastIndexOf(')');
    const fields = end < 0 ? [] : text.slice(end + 2).trim().split(' ');
    if (!/^[A-Za-z]$/.test(fields[0] ?? '') || !/^\d+$/.test(fields[1] ?? '') || !/^\d+$/.test(fields[19] ?? '')) return { kind: 'unknown' };
    return { kind: 'row', state: fields[0], ppid: Number(fields[1]), start: fields[19] };
}
function isNamespaceInit(proc: string, pid: number): boolean {
    try {
        const line = readFileSync(`${proc}/${pid}/status`, 'utf8').split('\n').find(value => value.startsWith('NSpid:'));
        const ids = line?.slice('NSpid:'.length).trim().split(/\s+/) ?? [];
        return ids.length > 1 && ids.at(-1) === '1';
    } catch { return false; }
}

/** Host-side evidence that a launcher's PID namespace exited. The kernel lets a namespace init exit only after every
 * member was reaped, so its disappearance covers processes that never held the caller's pipes. The namespace is found
 * by walking /proc from the spawned launcher (bound to its start time) while it runs; one never observed is never
 * reported as exited, and an unreadable or malformed record is unconfirmable rather than gone.
 */
export function watchSandboxNamespace(rootPid: number, options: { proc?: string; intervalMs?: number } = {}) {
    const proc = options.proc ?? '/proc', interval = options.intervalMs ?? 20;
    const root = read(proc, rootPid), rootStart = root.kind === 'row' ? root.start : undefined;
    let init: { pid: number; start: string } | undefined;
    const discover = () => {
        if (init || !rootStart) return;
        let names: string[];
        try { names = readdirSync(proc); } catch { return; }
        const children = new Map<number, number[]>(), rows = new Map<number, Extract<ProcRecord, { kind: 'row' }>>();
        for (const name of names) {
            if (!/^\d+$/.test(name)) continue;
            const row = read(proc, Number(name));
            if (row.kind !== 'row') continue; // Unrelated unreadable processes are not part of this snapshot.
            rows.set(Number(name), row);
            children.set(row.ppid, [...(children.get(row.ppid) ?? []), Number(name)]);
        }
        // A recycled launcher pid leads into someone else's tree.
        if (rows.get(rootPid)?.start !== rootStart) return;
        const queue = [rootPid];
        while (queue.length) {
            for (const child of children.get(queue.shift()!) ?? []) {
                if (isNamespaceInit(proc, child)) { init = { pid: child, start: rows.get(child)!.start }; return; }
                queue.push(child);
            }
        }
    };
    const timer = setInterval(() => { discover(); if (init || !rootStart) clearInterval(timer); }, interval);
    timer.unref?.();
    discover();
    return {
        async exited(timeoutMs: number): Promise<boolean> {
            const deadline = Date.now() + timeoutMs;
            try {
                while (Date.now() < deadline) {
                    discover();
                    if (init) {
                        const row = read(proc, init.pid);
                        if (row.kind === 'unknown') return false;
                        if (row.kind === 'gone' || row.start !== init.start || row.state === 'Z' || row.state === 'X') return true;
                    }
                    await new Promise(resolve => setTimeout(resolve, interval));
                }
                return false;
            } finally { clearInterval(timer); }
        },
        stop: () => clearInterval(timer),
    };
}

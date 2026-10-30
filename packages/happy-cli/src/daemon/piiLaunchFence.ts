import { lstat, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, parse, relative, sep } from 'node:path';
import { z } from 'zod';
import { PiiPrivateFiles } from '../pii/privateFiles';
const id = z.string().min(1).max(256);
const recordSchema = z.object({ projectId: id, changeId: id, directory: z.string().min(1).max(8192), sessionIds: z.array(id).max(4096) }).strict();
const stateSchema = z.object({ version: z.literal(1), records: z.array(recordSchema).min(1).max(4096) }).strict();
type Record = z.infer<typeof recordSchema>;
interface Launch { projectId?: string; directory?: string; sessionId?: string; parentSessionId?: string; piiProtection?: unknown }
async function canonical(path: string): Promise<string> {
    if (!isAbsolute(path) || path.includes('\0')) throw new Error('pii-protection-unavailable');
    const root = parse(path).root;
    let resolved = await realpath(root);
    // Resolve one component at a time: lexical normalization before realpath would
    // incorrectly collapse a symlink followed by '..'. Only lstat ENOENT permits
    // an uncreated suffix; a dangling symlink must never produce a signed receipt.
    const components = path.slice(root.length).split(sep === '\\' ? /[\\/]/ : /\//);
    for (const component of components) {
        if (!component || component === '.') continue;
        if (component === '..') { resolved = dirname(resolved); continue; }
        const candidate = join(resolved, component);
        let exists = true;
        try { await lstat(candidate); }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            exists = false;
        }
        if (exists) {
            resolved = await realpath(candidate);
            if (!(await stat(resolved)).isDirectory()) throw new Error('pii-protection-unavailable');
        } else resolved = candidate;
    }
    return resolved;
}
function overlaps(left: string, right: string): boolean {
    // The protected-folder contract is conservatively case insensitive on macOS/Windows.
    if (process.platform === 'darwin' || process.platform === 'win32') {
        left = left.toLowerCase(); right = right.toLowerCase();
    }
    const contains = (parent: string, child: string) => {
        const suffix = relative(parent, child);
        return suffix === '' || (!isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith('../') && !suffix.startsWith('..\\'));
    };
    return contains(left, right) || contains(right, left);
}
/** Safety fence during rollout, NOT protection capability or permission to start a protected provider.
 * Only daemon-owned authoritative synchronization may call record; no RPC exposes it.
 * Until authoritative sync and final spawn support exist, persisted evidence also holds unknown paths.
 */
export class PiiLaunchFence {
    private readonly files: PiiPrivateFiles;
    private readonly presence: PiiPrivateFiles;
    private tail: Promise<unknown> = Promise.resolve();
    private admissions = new Set<Promise<void>>();
    private synchronize?: () => Promise<void>;
    setSynchronizer(synchronize: () => Promise<void>): void { this.synchronize = synchronize; }
    constructor(root: string) { this.files = new PiiPrivateFiles(root); this.presence = new PiiPrivateFiles(root + "-presence"); }
    private serial<T>(work: (readers: Promise<void>[]) => Promise<T>): Promise<T> {
        const readers = [...this.admissions];
        const next = this.tail.catch(() => {}).then(() => work(readers)); this.tail = next; return next;
    }
    private async read(): Promise<z.infer<typeof stateSchema> | null> {
        try { await lstat(this.files.root); }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
                try { await lstat(this.presence.root); }
                catch (missing) { if ((missing as NodeJS.ErrnoException).code === 'ENOENT') return null; }
            }
            throw new Error('pii-protection-unavailable');
        }
        try {
            await this.files.ensure();
            const state = stateSchema.parse(JSON.parse((await this.files.read('launch-fence.json', 2 * 1024 * 1024)).toString()));
            if (state.records.some(record => !isAbsolute(record.directory))) throw new Error();
            return state;
        } catch { throw new Error('pii-protection-unavailable'); }
    }
    async record(input: Record): Promise<void> { await this.recordBatch([input]); }
    recordBatch(inputs: Record[]): Promise<Record[]> {
        return this.serial(async readers => {
            try {
                const checked = z.array(recordSchema).max(4096).parse(structuredClone(inputs));
                for (const record of checked) record.directory = await canonical(record.directory);
                const previous = await this.read();
                const records = previous?.records ?? [];
                let changed = false;
                for (const record of checked) {
                    if (!records.some(old => JSON.stringify(old) === JSON.stringify(record))) { records.push(record); changed = true; }
                }
                if (!changed && !records.length) return checked;
                // Unchanged snapshots do not serialize ordinary launches. New evidence still
                // waits for previously admitted launches; later admissions wait on this writer.
                if (changed) await Promise.allSettled(readers);
                await this.presence.ensure();
                // Presence is evidence of prior protection, never an execution grant.
                // Atomic replacement also repairs an interrupted legacy exclusive write.
                await this.presence.write('recorded', Buffer.from('1'));
                if (!changed) return checked;
                const state = stateSchema.parse({ version: 1, records });
                const bytes = Buffer.from(JSON.stringify(state)); if (bytes.length > 2 * 1024 * 1024) throw new Error();
                await this.files.ensure(); await this.files.write('launch-fence.json', bytes);
                return checked;
            } catch { throw new Error('pii-protection-unavailable'); }
        });
    }
    run<T>(input: Launch, launch: () => Promise<T>): Promise<T> {
        return this.synchronize ? this.synchronize().then(() => this.admit(input, launch)) : this.admit(input, launch);
    }
    private admit<T>(input: Launch, launch: () => Promise<T>): Promise<T> {
        const priorWrites = this.tail;
        let release!: () => void;
        const admission = new Promise<void>(resolve => { release = resolve; });
        this.admissions.add(admission);
        return priorWrites.catch(() => {}).then(async () => {
            // Malformed/false claims cannot become an ordinary launch through coercion or schema stripping.
            if (input.piiProtection !== undefined) throw new Error('pii-protection-not-ready');
            const state = await this.read();
            if (!state) return launch(); // Rollout is closed and this daemon has never recorded protection.
            if (state.records.some(record => record.projectId === input.projectId || record.sessionIds.includes(input.sessionId ?? '') || record.sessionIds.includes(input.parentSessionId ?? ''))) throw new Error('pii-protection-not-ready');
            if (input.directory === undefined) throw new Error('pii-protection-sync-required');
            let directory: string;
            try { directory = await canonical(input.directory); } catch { throw new Error('pii-protection-unavailable'); }
            const protectedPath = state.records.some(record => overlaps(record.directory, directory));
            if (protectedPath) {
                throw new Error('pii-protection-not-ready');
            }
            throw new Error('pii-protection-sync-required');
        }).finally(() => { this.admissions.delete(admission); release(); });
    }
}

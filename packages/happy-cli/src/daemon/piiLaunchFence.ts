import { lstat, realpath } from 'node:fs/promises';
import { dirname, basename, isAbsolute, join, relative } from 'node:path';
import { z } from 'zod';
import { PiiPrivateFiles } from '../pii/privateFiles';
const id = z.string().min(1).max(256);
const recordSchema = z.object({ projectId: id, changeId: id, directory: z.string().min(1).max(8192), sessionIds: z.array(id).max(4096) }).strict();
const stateSchema = z.object({ version: z.literal(1), records: z.array(recordSchema).min(1).max(4096) }).strict();
type Record = z.infer<typeof recordSchema>;
interface Launch { projectId?: string; directory?: string; sessionId?: string; parentSessionId?: string; piiProtection?: unknown }
async function canonical(path: string): Promise<string> {
    if (!isAbsolute(path)) throw new Error('pii-protection-unavailable');
    let parent = path; const suffix: string[] = [];
    for (;;) {
        try { return join(await realpath(parent), ...suffix.reverse()); }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || dirname(parent) === parent) throw error;
            suffix.push(basename(parent)); parent = dirname(parent);
        }
    }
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
                try { if ((await this.presence.read('recorded', 1)).toString() !== '1') throw new Error(); }
                catch (error) {
                    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
                    await this.presence.write('recorded', Buffer.from('1'), true);
                }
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
            const protectedPath = state.records.some(record => {
                const suffix = relative(record.directory, directory);
                return suffix === '' || (!isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith('../') && !suffix.startsWith('..\\'));
            });
            if (protectedPath) {
                throw new Error('pii-protection-not-ready');
            }
            throw new Error('pii-protection-sync-required');
        }).finally(() => { this.admissions.delete(admission); release(); });
    }
}

import { lstat, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, parse, relative, sep } from 'node:path';
import { z } from 'zod';
import { PiiPrivateFiles } from '../pii/privateFiles';
const id = z.string().min(1).max(256);
const recordSchema = z.object({ piiMode: z.enum(['isolated', 'host-masking']).optional(), projectId: id, changeId: id, directory: z.string().min(1).max(8192), sessionIds: z.array(id).max(4096) }).strict();
const adoptionSchema = z.object({
    installationId: id,
    revision: z.string().regex(/^[1-9][0-9]{0,18}$/).refine(value => BigInt(value) <= 9223372036854775807n),
    folders: z.array(z.object({ projectId: id, directory: z.string().min(1).max(8192) }).strict()).max(4096),
}).strict();
const foldersSchema = z.array(z.object({ projectId: id, directory: z.string().min(1).max(8192) }).strict()).max(4096);
const stateSchema = z.object({ folders: foldersSchema.optional(), version: z.union([z.literal(1), z.literal(2)]), records: z.array(recordSchema).max(4096),
    installations: z.array(adoptionSchema.extend({ protectedProjectIds: z.array(id).max(4096).optional() })).max(256).optional(),
}).strict();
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
    private synchronize?: () => Promise<unknown>;
    setSynchronizer(synchronize: () => Promise<unknown>): void { this.synchronize = synchronize; }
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
            if ([...state.records, ...(state.folders ?? []), ...(state.installations ?? []).flatMap(item => item.folders)].some(record => !isAbsolute(record.directory))) throw new Error();
            if (new Set(state.installations?.map(item => item.installationId)).size !== (state.installations?.length ?? 0)) throw new Error();
            return state;
        } catch { throw new Error('pii-protection-unavailable'); }
    }
    async record(input: Record): Promise<void> { await this.recordBatch([input]); }
    recordBatch(inputs: Record[], folders: Array<{ projectId: string; directory: string }> = []): Promise<Record[]> {
        return this.serial(async readers => {
            try {
                const checked = z.array(recordSchema).max(4096).parse(structuredClone(inputs));
                for (const record of checked) record.directory = await canonical(record.directory);
                const roots = foldersSchema.parse(structuredClone(folders));
                const previous = await this.read();
                // Ordinary-only snapshots are not protection evidence and must not make
                // unrelated inaccessible or removed workspaces a launch prerequisite.
                if (!checked.length && !previous?.records.length) return checked;
                for (const folder of roots) folder.directory = await canonical(folder.directory);
                const allFolders = [...(previous?.folders ?? [])];
                for (const folder of roots) if (!allFolders.some(old => old.projectId === folder.projectId && old.directory === folder.directory)) allFolders.push(folder);
                const records = previous?.records ?? [];
                let changed = allFolders.length !== (previous?.folders?.length ?? 0);
                for (const record of checked) {
                    if (records.some(old => old.projectId === record.projectId && (old.piiMode ?? 'isolated') !== (record.piiMode ?? 'isolated'))) throw new Error('pii-mode-immutable');
                    if (!records.some(old => JSON.stringify(old) === JSON.stringify(record))) { records.push(record); changed = true; }
                }
                // A project may become known as protected after its installation inventory arrived.
                // Promote those paths before any later snapshot can omit them.
                for (const folder of (previous?.installations ?? []).flatMap(item => item.folders)) {
                    const authority = records.find(record => record.projectId === folder.projectId);
                    if (authority && !records.some(record => record.projectId === folder.projectId && record.directory === folder.directory)) {
                        records.push({ ...folder, changeId: authority.changeId, sessionIds: [] }); changed = true;
                    }
                }
                for (const installation of previous?.installations ?? []) {
                    const known = [...new Set([...(installation.protectedProjectIds ?? []),
                        ...installation.folders.filter(folder => records.some(record => record.projectId === folder.projectId)).map(folder => folder.projectId)])].sort();
                    if (known.length && JSON.stringify(known) !== JSON.stringify(installation.protectedProjectIds)) {
                        installation.protectedProjectIds = known; changed = true;
                    }
                }
                if (!records.length) return checked;
                // Unchanged snapshots do not serialize ordinary launches. New evidence still
                // waits for previously admitted launches; later admissions wait on this writer.
                if (changed) await Promise.allSettled(readers);
                await this.presence.ensure();
                // Presence is evidence of prior protection, never an execution grant.
                // Atomic replacement also repairs an interrupted legacy exclusive write.
                await this.presence.write('recorded', Buffer.from('1'));
                if (!changed) return checked;
                const state = stateSchema.parse({ ...previous, version: 2, records, folders: allFolders });
                const bytes = Buffer.from(JSON.stringify(state)); if (bytes.length > 2 * 1024 * 1024) throw new Error();
                await this.files.ensure(); await this.files.write('launch-fence.json', bytes);
                return checked;
            } catch { throw new Error('pii-protection-unavailable'); }
        });
    }
    /** Account-authorized host-local inventory. Installation IDs partition inventories, not permissions.
     * Protection comes from daemon evidence, never a Desktop-supplied boolean. Omission cannot
     * remove protected evidence: retirement requires a separate server-bound tombstone protocol.
     */
    recordAdoptions(input: unknown): Promise<{ installationId: string; revision: string; protectedProjectIds: string[] }> {
        return this.serial(async readers => {
            try {
                const checked = adoptionSchema.parse(structuredClone(input));
                for (const folder of checked.folders) folder.directory = await canonical(folder.directory);
                checked.folders.sort((a, b) => a.projectId.localeCompare(b.projectId) || a.directory.localeCompare(b.directory));
                if (new Set(checked.folders.map(item => JSON.stringify(item))).size !== checked.folders.length) throw new Error();
                const previous = await this.read();
                const installations = previous?.installations ?? [];
                const old = installations.find(item => item.installationId === checked.installationId);
                const sameInventory = old?.revision === checked.revision && JSON.stringify(old.folders) === JSON.stringify(checked.folders);
                if (old && (BigInt(checked.revision) < BigInt(old.revision)
                    || (checked.revision === old.revision && !sameInventory))) throw new Error('pii-adoption-stale');
                const records = previous?.records ?? [];
                const protectedProjects = new Set(records.map(record => record.projectId));
                const others = [...records, ...(previous?.folders ?? []), ...installations.filter(item => item.installationId !== checked.installationId).flatMap(item => item.folders)].map(folder => ({ ...folder }));
                for (const folder of others) folder.directory = await canonical(folder.directory);
                const all = [...others, ...checked.folders];
                for (const candidate of checked.folders) {
                    if (all.some(other => other.projectId !== candidate.projectId
                        && (protectedProjects.has(other.projectId) || protectedProjects.has(candidate.projectId))
                        && overlaps(other.directory, candidate.directory))) throw new Error('pii-adoption-overlap');
                }
                const evidence = { installationId: checked.installationId, revision: checked.revision,
                    protectedProjectIds: [...new Set([...(old?.protectedProjectIds ?? []),
                        ...[...(old?.folders ?? []), ...checked.folders].filter(folder => protectedProjects.has(folder.projectId)).map(folder => folder.projectId)])].sort() };
                if (sameInventory && JSON.stringify(old?.protectedProjectIds) === JSON.stringify(evidence.protectedProjectIds)) return evidence;
                // Keep positive adopted evidence even if this or another installation omits it later.
                for (const folder of checked.folders) {
                    const authority = records.find(record => record.projectId === folder.projectId);
                    if (authority && !records.some(record => record.projectId === folder.projectId && record.directory === folder.directory)) {
                        records.push({ ...folder, changeId: authority.changeId, sessionIds: [] });
                    }
                }
                const state = stateSchema.parse({ ...previous, version: 2, records,
                    installations: [...installations.filter(item => item.installationId !== checked.installationId), { ...checked, protectedProjectIds: evidence.protectedProjectIds }] });
                const bytes = Buffer.from(JSON.stringify(state));
                if (bytes.length > 2 * 1024 * 1024) throw new Error();
                await Promise.allSettled(readers);
                await this.presence.ensure(); await this.presence.write('recorded', Buffer.from('1'));
                await this.files.ensure(); await this.files.write('launch-fence.json', bytes);
                return evidence;
            } catch (error) {
                if (error instanceof Error && ['pii-adoption-stale', 'pii-adoption-overlap'].includes(error.message)) throw error;
                throw new Error('pii-protection-unavailable');
            }
        });
    }
    /** Finalization requires an existing target and the exact canonical roots already saved. */
    prepareFolderFinalization(input: Array<{ projectId: string; directory: string }>, projectId: string, changeId: string) {
        return this.serial(async () => {
            const folders = foldersSchema.parse(structuredClone(input));
            const state = await this.read();
            const target = folders.find(folder => folder.projectId === projectId);
            if (!state || !target) throw new Error('pii-protection-unavailable');
            try { if (!(await stat(await realpath(target.directory))).isDirectory()) throw new Error('pii-protection-unavailable'); }
            catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
            const canonicalFolders = [];
            for (const folder of folders) {
                const canonicalDirectory = await canonical(folder.directory);
                if (!state.folders?.some(saved => saved.projectId === folder.projectId && saved.directory === canonicalDirectory)) throw new Error('pii-protection-sync-required');
                canonicalFolders.push({ ...folder, canonicalDirectory });
            }
            const canonicalTarget = canonicalFolders.find(folder => folder.projectId === projectId)!;
            if (!state.records.some(record => record.projectId === projectId && record.changeId === changeId && record.directory === canonicalTarget.canonicalDirectory)) throw new Error('pii-protection-sync-required');
            return canonicalFolders;
        });
    }
    /** Validate after durable storage, so a conflict can never discard learned protection. */
    assertNoFolderOverlap(): Promise<void> {
        return this.serial(async () => {
            const state = await this.read();
            if (!state) return;
            const protectedProjects = new Set(state.records.map(record => record.projectId));
            const unique = new Map<string, { projectId: string; directory: string }>();
            for (const folder of [...state.records, ...(state.folders ?? []), ...(state.installations ?? []).flatMap(item => item.folders)]) {
                unique.set(JSON.stringify([folder.projectId, folder.directory]), folder);
            }
            const resolved = new Map<string, string>();
            const folders: Array<{ projectId: string; directory: string }> = [];
            for (const folder of unique.values()) {
                let directory = resolved.get(folder.directory);
                if (directory === undefined) { directory = await canonical(folder.directory); resolved.set(folder.directory, directory); }
                folders.push({ projectId: folder.projectId, directory });
            }
            // Ordinary/ordinary pairs are irrelevant. Avoid copying a suffix array for
            // every path, and resolve shared roots only once per validation.
            for (const candidate of folders.filter(folder => protectedProjects.has(folder.projectId))) {
                if (folders.some(other => other.projectId !== candidate.projectId
                    && overlaps(other.directory, candidate.directory))) throw new Error('pii-adoption-overlap');
            }
        });
    }
    run<T>(input: Launch, launch: () => Promise<T>): Promise<T> {
        return this.synchronize ? this.synchronize().then(() => this.admit(input, launch)) : this.admit(input, launch);
    }
    /** Only the daemon's private verified-owned-spawn dispatch may call this entry. */
    runOwnedHost<T>(binding: { projectId: string; sessionId: string; directory: string; mode: 'host-masking' }, launch: () => Promise<T>): Promise<T> {
        const input = { ...binding };
        return this.synchronize ? this.synchronize().then(() => this.admit(input, launch, true)) : this.admit(input, launch, true);
    }
    private admit<T>(input: Launch, launch: () => Promise<T>, ownedHost = false): Promise<T> {
        const priorWrites = this.tail;
        let release!: () => void;
        const admission = new Promise<void>(resolve => { release = resolve; });
        this.admissions.add(admission);
        return priorWrites.catch(() => {}).then(async () => {
            // Malformed/false claims cannot become an ordinary launch through coercion or schema stripping.
            if (input.piiProtection !== undefined) throw new Error('pii-protection-not-ready');
            const state = await this.read();
            if (ownedHost) {
                if (!state || !input.directory || !input.projectId || !input.sessionId) throw new Error('pii-protection-unavailable');
                const directory = await canonical(input.directory);
                if (!state.records.some(record => record.projectId === input.projectId && record.piiMode === 'host-masking' && record.directory === directory)
                    || state.records.some(record => record.projectId !== input.projectId && overlaps(record.directory, directory))) throw new Error('pii-protection-unavailable');
                return launch();
            }
            if (!state) return launch(); // Rollout is closed and this daemon has never recorded protection.
            if (state.records.some(record => record.projectId === input.projectId || record.sessionIds.includes(input.sessionId ?? '') || record.sessionIds.includes(input.parentSessionId ?? ''))) throw new Error('pii-protection-not-ready');
            if (input.directory === undefined) throw new Error('pii-protection-sync-required');
            let directory: string;
            try { directory = await canonical(input.directory); } catch { throw new Error('pii-protection-unavailable'); }
            const protectedProjects = new Set(state.records.map(record => record.projectId));
            const paths = [...state.records, ...(state.folders ?? []).filter(item => protectedProjects.has(item.projectId)), ...(state.installations ?? []).flatMap(item => item.folders).filter(item => protectedProjects.has(item.projectId))];
            const protectedPath = paths.some(record => overlaps(record.directory, directory));
            if (protectedPath) {
                throw new Error('pii-protection-not-ready');
            }
            throw new Error('pii-protection-sync-required');
        }).finally(() => { this.admissions.delete(admission); release(); });
    }
}

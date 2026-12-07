/** The caller bindings this daemon vouches for, kept on disk so a restart can vouch again for the very host
 * processes it issued them to (Desktop #3924). Lives in the daemon's own home, owner-only and written
 * atomically, like the owned-spawn journal whose lineage the daemon already trusts. Anything it cannot
 * trust reads as empty: a lost record only means a restarted daemon no longer vouches. */
import { constants } from 'node:fs';
import { chmod, mkdir, open, rename } from 'node:fs/promises';
import { dirname } from 'node:path';
import { z } from 'zod';
import { OwnershipCallerBindingSchema, ownershipId } from '@slopus/happy-wire';

const storedSchema = z.object({
    pid: z.number().int().positive(), processStartedAt: z.number().int().nonnegative(), caller: OwnershipCallerBindingSchema,
    identity: z.object({ machineId: ownershipId, happyAccountId: ownershipId, epoch: z.string().min(1) }).strict(),
}).strict();
const MAX_BINDINGS = 1024;
const fileSchema = z.object({ version: z.literal(1), bindings: z.array(storedSchema).max(MAX_BINDINGS) }).strict();
export type StoredCallerBinding = z.infer<typeof storedSchema>;
export interface AgentCallerBindingStore {
    load(): Promise<StoredCallerBinding[]>;
    save(records: StoredCallerBinding[]): Promise<void>;
}

export function createAgentCallerBindingStore(file: string): AgentCallerBindingStore {
    return {
        async load() {
            try {
                const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
                try {
                    const stat = await handle.stat();
                    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024
                        || process.platform !== 'win32' && (stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o600)) return [];
                    return fileSchema.parse(JSON.parse(await handle.readFile('utf8'))).bindings;
                } finally { await handle.close(); }
            } catch { return []; }
        },
        async save(records) {
            await mkdir(dirname(file), { recursive: true, mode: 0o700 });
            const temporary = `${file}.${process.pid}.tmp`;
            const handle = await open(temporary, 'w', 0o600);
            // Keeps the newest within what load() accepts: one record over the cap would make the whole file unreadable.
            try { await handle.writeFile(JSON.stringify({ version: 1, bindings: records.slice(-MAX_BINDINGS) })); await handle.sync(); }
            finally { await handle.close(); }
            await chmod(temporary, 0o600);
            await rename(temporary, file);
        },
    };
}

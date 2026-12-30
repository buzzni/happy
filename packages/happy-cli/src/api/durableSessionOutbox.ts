import { createHmac, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { decrypt, encrypt } from './encryption';
import { withOwnedFileLock } from '@/utils/ownedFileLock';
import { readCurrentBootIdSync } from '@/utils/bootIdentity';

export type DurableOutboxRow = { localId: string; content: string };
export type DurableOutboxScope = { root: string; server: string; sessionId: string; key: Uint8Array; variant: 'legacy' | 'dataKey' };
const MAX_FILE_BYTES = 64 * 1024 * 1024;
const MAX_ROWS = 20_000;
const filePattern = /^([0-9]{12})\.enc$/;
const corrupt = () => new Error('Session outbox cannot be safely recovered');
function safeDir(path: string) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    const s = lstatSync(path);
    if (!s.isDirectory() || s.isSymbolicLink() || (process.platform !== 'win32' && ((s.mode & 0o077) !== 0 || s.uid !== process.getuid?.()))) throw corrupt();
}
function syncDirectory(path: string) {
    if (process.platform === 'win32') return;
    const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY);
    try { fsyncSync(fd); } finally { closeSync(fd); }
}

function bindingFor(scope: DurableOutboxScope): string {
    if (scope.key.length !== 32 || !scope.sessionId) throw corrupt();
    return createHmac('sha256', scope.key).update(JSON.stringify(['session-outbox-v1', new URL(scope.server).origin, scope.sessionId, scope.variant])).digest('hex');
}

/**
 * Ciphertext-only, same-session journal. Caller must own an exclusive writer
 * fence for this session until its sender is quiesced. No token, plaintext
 * answer or provider invocation is persisted. Never drop a row on ambiguous ACK.
 */
export class DurableSessionOutbox {
    readonly directory: string;
    private readonly binding: string;
    private poisoned = false;
    private next = 1;
    private pendingBytes = 0;
    private rows = new Map<string, { name: string; bytes: number; row: DurableOutboxRow }>();
    private constructor(private readonly scope: DurableOutboxScope) {
        this.binding = bindingFor(scope);
        safeDir(scope.root);
        this.directory = join(scope.root, this.binding);
        safeDir(this.directory);
        syncDirectory(scope.root);
        syncDirectory(dirname(scope.root));
        const allNames = readdirSync(this.directory);
        // A process may have died during a write before rename. The new owner
        // is the only writer; such temp files were never admitted for sending.
        for (const name of allNames) if (/^\.[a-f0-9-]{36}\.tmp$/.test(name)) unlinkSync(join(this.directory, name));
        const names = allNames.filter(name => filePattern.test(name)).sort();
        if (names.length > MAX_ROWS) throw corrupt();
        for (const name of names) {
            const fd = openSync(join(this.directory, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
            let bytes: Buffer;
            try {
                const info = fstatSync(fd);
                if (!info.isFile() || info.size <= 0 || info.size > MAX_FILE_BYTES || info.nlink !== 1 || (process.platform !== 'win32' && ((info.mode & 0o077) !== 0 || info.uid !== process.getuid?.()))) throw corrupt();
                if (this.pendingBytes + info.size > MAX_FILE_BYTES) throw corrupt();
                bytes = Buffer.alloc(info.size);
                let offset = 0;
                while (offset < bytes.length) { const count = readSync(fd, bytes, offset, bytes.length - offset, offset); if (!count) throw corrupt(); offset += count; }
            } finally { closeSync(fd); }
            let value: { v?: unknown; binding?: unknown; ordinal?: unknown; row?: DurableOutboxRow } | null;
            try { value = decrypt(scope.key, scope.variant, bytes); } catch { throw corrupt(); }
            const ordinal = Number(name.match(filePattern)![1]);
            if (!value || value.v !== 1 || value.binding !== this.binding || value.ordinal !== ordinal || !value.row || !this.valid(value.row) || this.rows.has(value.row.localId)) throw corrupt();
            this.rows.set(value.row.localId, { name, bytes: bytes.length, row: value.row });
            this.pendingBytes += bytes.length;
            this.next = ordinal + 1;
        }
    }
    /**
     * Obtain a process-owned fence before reading an outbox. No TTL may steal
     * a live writer. Use only from an awaited runtime admission path, before
     * creating the ApiSessionClient/socket or admitting new provider work.
     */
    static async open(scope: DurableOutboxScope): Promise<{ journal: DurableSessionOutbox; close: () => Promise<void> }> {
        safeDir(scope.root);
        let release!: () => void;
        const lifetime = new Promise<void>(resolve => { release = resolve; });
        let ready!: (journal: DurableSessionOutbox) => void, failed!: (error: unknown) => void;
        const acquired = new Promise<DurableSessionOutbox>((resolve, reject) => { ready = resolve; failed = reject; });
        const task = withOwnedFileLock(join(scope.root, bindingFor(scope) + '.lock'), async () => {
            const journal = new DurableSessionOutbox(scope);
            ready(journal);
            await lifetime;
            journal.poisoned = true;
        }, { bootId: readCurrentBootIdSync() }).catch(error => { failed(error); throw error; });
        // The rejection is also passed to the waiter; do not leave an unhandled task.
        void task.catch(() => {});
        const journal = await acquired;
        return { journal, close: async () => { journal.poisoned = true; release(); await task; } };
    }
    private valid(row: DurableOutboxRow) {
        return typeof row.localId === 'string' && row.localId.length > 0 && row.localId.length <= 512 &&
            typeof row.content === 'string' && row.content.length > 0 && row.content.length <= MAX_FILE_BYTES / 2 && /^[A-Za-z0-9+/]+={0,2}$/.test(row.content);
    }
    pending(): DurableOutboxRow[] { return Array.from(this.rows.values(), entry => ({ ...entry.row })); }
    put(row: DurableOutboxRow): void {
        if (this.poisoned) throw corrupt();
        const previous = this.rows.get(row.localId);
        if (previous) {
            if (previous.row.content !== row.content) throw corrupt();
            return;
        }
        if (!this.valid(row) || this.rows.size >= MAX_ROWS || this.next >= 1e12) throw corrupt();
        const ordinal = this.next;
        const name = String(ordinal).padStart(12, '0') + '.enc';
        const bytes = Buffer.from(encrypt(this.scope.key, this.scope.variant, { v: 1, binding: this.binding, ordinal, row }));
        if (this.pendingBytes + bytes.length > MAX_FILE_BYTES) throw corrupt();
        const target = join(this.directory, name);
        const temp = join(this.directory, '.' + randomUUID() + '.tmp');
        let committed = false;
        try {
            const fd = openSync(temp, 'wx', 0o600);
            try {
                writeFileSync(fd, bytes);
                fsyncSync(fd);
            } finally { closeSync(fd); }
            // Under the writer fence only this runtime may choose an ordinal.
            renameSync(temp, target);
            committed = true;
            syncDirectory(this.directory);
        } catch (error) {
            // A failure after rename is indeterminate; refuse all further writes
            // until a fresh owner reopens and authenticates the committed file.
            this.poisoned = true;
            throw error;
        } finally {
            if (!committed) { try { unlinkSync(temp); } catch {} }
        }
        this.next++;
        this.pendingBytes += bytes.length;
        this.rows.set(row.localId, { name, bytes: bytes.length, row: { ...row } });
    }
    confirm(row: DurableOutboxRow): void {
        if (this.poisoned) throw corrupt();
        const existing = this.rows.get(row.localId);
        if (!existing || existing.row.content !== row.content) throw corrupt();
        try { unlinkSync(join(this.directory, existing.name)); syncDirectory(this.directory); }
        catch (error) { this.poisoned = true; throw error; }
        this.rows.delete(row.localId);
        this.pendingBytes -= existing.bytes;
    }
}

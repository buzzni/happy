import { createHash, createHmac, randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { withOwnedFileLock } from '../utils/ownedFileLock';
import { PiiPrivateFiles } from './privateFiles';
import { PiiKeyCustody, type PiiKeyBackend } from './keyCustody';
import { PiiRequestMasker } from './request';
import type { ReadProofResolver } from './readContext';

interface State { version: 1; generation: number; refs: string[]; forkSource?: string; inheritedProviderNamespaces?: string[]; snapshot: ReturnType<PiiRequestMasker['snapshot']> }
interface Envelope { version: 1; backend: PiiKeyBackend; iv: string; tag: string; data: string }
const unavailable = () => new Error('pii-protection-unavailable');
const validId = (value: string) => typeof value === 'string' && value.length > 0 && value.length <= 4096;

/** Local-only API: do not expose snapshots through machine RPC or diagnostic bundles. */
export class PiiProtectionStore {
    private readonly files: PiiPrivateFiles;
    private tail: Promise<unknown> = Promise.resolve();
    private readonly loaded = new WeakMap<PiiRequestMasker, { id: string; generation: number }>();
    constructor(root: string, private readonly custody: PiiKeyCustody, private readonly readProof?: ReadProofResolver) { this.files = new PiiPrivateFiles(root); }
    recordKey(id: string): string { if (!validId(id)) throw unavailable(); return createHash('sha256').update(id).digest('hex'); }
    private keyId(id: string): string { return this.files.root + ':' + id; }
    private aad(id: string, backend: PiiKeyBackend): Buffer { return Buffer.from(JSON.stringify(['pii-v1', id, backend])); }
    private async locked<T>(work: () => Promise<T>): Promise<T> {
        const next = this.tail.catch(() => {}).then(async () => {
            try { await this.files.ensure(); return await withOwnedFileLock(this.files.path('owner.lock'), work, { log: () => {} }); }
            catch { throw unavailable(); }
        });
        this.tail = next; return next;
    }
    private async read(id: string): Promise<{ state: State; backend: PiiKeyBackend; key: Buffer }> {
        const name = this.recordKey(id);
        if ((await this.files.read(name + '.protected', 32)).toString() !== 'pii-v1') throw unavailable();
        const envelope: Envelope = JSON.parse((await this.files.read(name + '.json', 48 * 1024 * 1024)).toString());
        if (envelope.version !== 1 || !['keychain', 'secret-service', 'file', 'dpapi'].includes(envelope.backend)
            || ![envelope.iv, envelope.tag, envelope.data].every(value => typeof value === 'string' && /^[A-Za-z0-9+/]*={0,2}$/.test(value))) throw unavailable();
        const key = await this.custody.read(this.keyId(id), envelope.backend);
        try {
            const iv = Buffer.from(envelope.iv, 'base64'), tag = Buffer.from(envelope.tag, 'base64');
            if (iv.length !== 12 || tag.length !== 16) throw unavailable();
            const decipher = createDecipheriv('aes-256-gcm', key, iv); decipher.setAAD(this.aad(id, envelope.backend)); decipher.setAuthTag(tag);
            const state: State = JSON.parse(Buffer.concat([decipher.update(Buffer.from(envelope.data, 'base64')), decipher.final()]).toString());
            if (state.version !== 1 || !Number.isSafeInteger(state.generation) || state.generation < 0 || !Array.isArray(state.refs)
                || state.forkSource !== undefined && !validId(state.forkSource)
                || state.inheritedProviderNamespaces !== undefined && (!Array.isArray(state.inheritedProviderNamespaces)
                    || state.inheritedProviderNamespaces.length > 32 || !state.inheritedProviderNamespaces.every(value => /^[a-f0-9]{64}$/.test(value))
                    || new Set(state.inheritedProviderNamespaces).size !== state.inheritedProviderNamespaces.length)
                || state.refs.length > 100_000 || !state.refs.every(validId) || new Set(state.refs).size !== state.refs.length) throw unavailable();
            PiiRequestMasker.restore(state.snapshot);
            return { state, backend: envelope.backend, key };
        } catch { key.fill(0); throw unavailable(); }
    }
    private async write(id: string, state: State, backend: PiiKeyBackend, key: Buffer): Promise<void> {
        const plain = Buffer.from(JSON.stringify(state)); if (plain.length > 32 * 1024 * 1024) throw unavailable();
        const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv); cipher.setAAD(this.aad(id, backend));
        let data: Buffer;
        try { data = Buffer.concat([cipher.update(plain), cipher.final()]); } finally { plain.fill(0); }
        const envelope: Envelope = { version: 1, backend, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') };
        await this.files.write(this.recordKey(id) + '.json', Buffer.from(JSON.stringify(envelope)));
    }
    private async createLocked(id: string, session: string, masker: PiiRequestMasker, forkSource?: string, inheritedProviderNamespaces?: string[]): Promise<void> {
        if (!validId(session)) throw unavailable();
        // Marker precedes key creation: an interrupted create must never become an unprotected resume.
        await this.files.write(this.recordKey(id) + '.protected', Buffer.from('pii-v1'), true);
        const { key, backend } = await this.custody.create(this.keyId(id));
        try { await this.write(id, { version: 1, generation: 0, refs: [session], ...(forkSource === undefined ? {} : { forkSource, inheritedProviderNamespaces }), snapshot: masker.snapshot() }, backend, key); }
        finally { key.fill(0); }
        this.loaded.set(masker, { id, generation: 0 });
    }
    async create(id: string, session: string, masker = new PiiRequestMasker()): Promise<void> {
        return this.locked(() => this.createLocked(id, session, masker));
    }
    /** Stable, private provider config namespace; never export the custody key itself. */
    async providerNamespace(id: string, session: string): Promise<string> {
        return this.locked(async () => {
            const { state, key } = await this.read(id);
            try {
                if (!state.refs.includes(session)) throw unavailable();
                return createHmac('sha256', key).update(JSON.stringify(['pii-provider-namespace-v1', id])).digest('hex');
            } finally { key.fill(0); }
        });
    }
    /** Saved provider headers remain resolvable after the source conversation/key is removed. */
    async inheritedProviderNamespaces(id: string, session: string): Promise<string[]> {
        return this.locked(async () => {
            const { state, key } = await this.read(id); key.fill(0);
            if (!state.refs.includes(session)) throw unavailable();
            return [...(state.inheritedProviderNamespaces ?? [])];
        });
    }
    async load(id: string, readProof: ReadProofResolver | undefined = this.readProof): Promise<PiiRequestMasker> {
        return this.locked(async () => {
            const { state, key } = await this.read(id); key.fill(0);
            if (!state.refs.length) throw unavailable();
            const masker = PiiRequestMasker.restore(state.snapshot, readProof);
            this.loaded.set(masker, { id, generation: state.generation }); return masker;
        });
    }
    async save(id: string, session: string, masker: PiiRequestMasker): Promise<void> {
        return this.locked(async () => {
            const { state, backend, key } = await this.read(id);
            try {
                const loaded = this.loaded.get(masker);
                if (!state.refs.includes(session) || loaded?.id !== id || loaded.generation !== state.generation) throw unavailable();
                state.snapshot = masker.snapshot(); state.generation++;
                await this.write(id, state, backend, key); this.loaded.set(masker, { id, generation: state.generation });
            } finally { key.fill(0); }
        });
    }
    async attach(id: string, session: string): Promise<void> {
        return this.locked(async () => {
            if (!validId(session)) throw unavailable();
            const { state, backend, key } = await this.read(id);
            try { if (!state.refs.length) throw unavailable(); if (!state.refs.includes(session)) { state.refs.push(session); await this.write(id, state, backend, key); } }
            finally { key.fill(0); }
        });
    }
    async release(id: string, session: string): Promise<void> {
        return this.locked(async () => {
            const { state, backend, key } = await this.read(id);
            try { state.refs = state.refs.filter(ref => ref !== session); await this.write(id, state, backend, key); }
            finally { key.fill(0); }
            if (!state.refs.length) {
                await this.custody.remove(this.keyId(id), backend);
                await this.files.remove(this.recordKey(id) + '.json'); await this.files.remove(this.recordKey(id) + '.protected');
            }
        });
    }
    async fork(source: string, target: string, session: string): Promise<void> {
        return this.locked(async () => {
            if (!validId(source) || !validId(target) || !validId(session) || source === target) throw unavailable();
            let existing = false;
            try { await this.files.read(this.recordKey(target) + '.protected', 32); existing = true; }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw unavailable(); }
            if (existing) {
                const { state, key } = await this.read(target); key.fill(0);
                if (state.forkSource !== source || !state.refs.includes(session)) throw unavailable();
                // A repeated handoff resumes the independent child, even after source deletion.
                return;
            }
            const { state, key } = await this.read(source);
            let namespace: string;
            try { namespace = createHmac('sha256', key).update(JSON.stringify(['pii-provider-namespace-v1', source])).digest('hex'); }
            finally { key.fill(0); }
            if (!state.refs.length) throw unavailable();
            const inherited = [...new Set([namespace, ...(state.inheritedProviderNamespaces ?? [])])];
            if (inherited.length > 32) throw unavailable();
            await this.createLocked(target, session, PiiRequestMasker.restore(state.snapshot, this.readProof), source, inherited);
        });
    }
}

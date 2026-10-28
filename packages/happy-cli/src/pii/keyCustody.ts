import { randomBytes, createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { PiiPrivateFiles, privatePowerShell } from './privateFiles';

export type PiiKeyBackend = 'keychain' | 'secret-service' | 'file' | 'dpapi';
interface NativeEntry {
    getSecret(): Promise<number[] | null>;
    setSecret(value: Uint8Array): Promise<void>;
    deleteCredential(): Promise<boolean>;
}
interface NativeModule { AsyncEntry: new (service: string, id: string, options?: { linux: { store: 'secret-service' } }) => NativeEntry }
interface Options {
    platform?: NodeJS.Platform;
    headlessServiceAbsent?: () => boolean;
    loadNative?: () => Promise<NativeModule>;
    dpapi?: (operation: 'protect' | 'unprotect', data: Buffer) => Promise<Buffer>;
    protectDirectory?: (path: string) => Promise<void>;
}
async function dpapi(operation: 'protect' | 'unprotect', data: Buffer): Promise<Buffer> {
    const script = `Add-Type -AssemblyName System.Security; $bytes=[Convert]::FromBase64String($item.data);
        $user=[System.Security.Cryptography.DataProtectionScope]::CurrentUser;
        $machine=[System.Security.Cryptography.DataProtectionScope]::LocalMachine;
        ${operation === 'protect'
            ? '$bytes=[System.Security.Cryptography.ProtectedData]::Protect($bytes,$null,$machine); $bytes=[System.Security.Cryptography.ProtectedData]::Protect($bytes,$null,$user);'
            : '$bytes=[System.Security.Cryptography.ProtectedData]::Unprotect($bytes,$null,$user); $bytes=[System.Security.Cryptography.ProtectedData]::Unprotect($bytes,$null,$machine);'}
        [Console]::Out.Write([Convert]::ToBase64String($bytes))`;
    return Buffer.from((await privatePowerShell(script, { data: data.toString('base64') })).toString().trim(), 'base64');
}
function serviceAbsent(): boolean {
    if (process.env.DBUS_SESSION_BUS_ADDRESS || process.env.DISPLAY || process.env.WAYLAND_DISPLAY) return false;
    const directories = new Set([process.env.XDG_RUNTIME_DIR, `/run/user/${process.getuid?.()}`].filter((path): path is string => !!path));
    for (const directory of directories) {
        try { statSync(join(directory, 'bus')); return false; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false; }
    }
    return true;
}

/** Backend is persisted by the encrypted record; reads never pick a substitute. */
export class PiiKeyCustody {
    private readonly files: PiiPrivateFiles;
    private readonly platform: NodeJS.Platform;
    constructor(root: string, private readonly options: Options = {}) {
        this.platform = options.platform ?? process.platform;
        this.files = new PiiPrivateFiles(root, this.platform, options.protectDirectory);
    }
    private name(id: string): string { return createHash('sha256').update(id).digest('hex') + '.key'; }
    private async entry(id: string, backend: PiiKeyBackend): Promise<NativeEntry> {
        if ((backend === 'keychain' && this.platform !== 'darwin') || (backend === 'secret-service' && this.platform !== 'linux')) throw new Error('pii-key-unavailable');
        const native = await (this.options.loadNative ?? (() => import('@napi-rs/keyring')))();
        return new native.AsyncEntry('com.buzzni.saycode.pii.v1', this.name(id), backend === 'secret-service' ? { linux: { store: 'secret-service' } } : undefined);
    }
    async create(id: string): Promise<{ backend: PiiKeyBackend; key: Buffer }> {
        try {
            const backend: PiiKeyBackend = this.platform === 'darwin' ? 'keychain' : this.platform === 'win32' ? 'dpapi'
                : this.platform === 'linux' ? ((this.options.headlessServiceAbsent ?? serviceAbsent)() ? 'file' : 'secret-service') : (() => { throw new Error(); })();
            const key = randomBytes(32);
            if (backend === 'file' || backend === 'dpapi') {
                const wrapped = backend === 'dpapi' ? await (this.options.dpapi ?? dpapi)('protect', key) : key;
                await this.files.write(this.name(id), wrapped, true);
            } else {
                const entry = await this.entry(id, backend);
                if (await entry.getSecret() !== null) throw new Error();
                await entry.setSecret(key);
            }
            return { backend, key };
        } catch { throw new Error('pii-key-unavailable'); }
    }
    async read(id: string, backend: PiiKeyBackend): Promise<Buffer> {
        try {
            let key: Buffer;
            if (backend === 'file' && this.platform === 'linux') key = await this.files.read(this.name(id), 32);
            else if (backend === 'dpapi' && this.platform === 'win32') key = await (this.options.dpapi ?? dpapi)('unprotect', await this.files.read(this.name(id), 16_384));
            else if (backend === 'keychain' || backend === 'secret-service') {
                const value = await (await this.entry(id, backend)).getSecret(); if (!value) throw new Error(); key = Buffer.from(value);
            } else throw new Error();
            if (key.length !== 32) throw new Error(); return key;
        } catch { throw new Error('pii-key-unavailable'); }
    }
    async remove(id: string, backend: PiiKeyBackend): Promise<void> {
        try {
            if ((backend === 'file' && this.platform === 'linux') || (backend === 'dpapi' && this.platform === 'win32')) await this.files.remove(this.name(id));
            else if (backend === 'keychain' || backend === 'secret-service') await (await this.entry(id, backend)).deleteCredential();
            else throw new Error();
        } catch { throw new Error('pii-key-unavailable'); }
    }
}

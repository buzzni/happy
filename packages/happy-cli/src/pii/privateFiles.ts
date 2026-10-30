import { constants } from 'node:fs';
import { mkdir, lstat, open, rename, unlink } from 'node:fs/promises';
import { join, basename, dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';

/** Fixed scripts only; secrets and paths travel on stdin, never process arguments. */
export function privatePowerShell(script: string, input: unknown): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
            `$ErrorActionPreference='Stop'; try { $item=[Console]::In.ReadToEnd()|ConvertFrom-Json; ${script} } catch { exit 1 }`], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
        const chunks: Buffer[] = []; let bytes = 0;
        const timer = setTimeout(() => child.kill(), 15_000);
        child.stdout.on('data', chunk => { bytes += chunk.length; if (bytes > 1024 * 1024) child.kill(); else chunks.push(chunk); });
        child.stderr.resume(); child.stdin.on('error', () => {});
        child.once('error', () => { clearTimeout(timer); reject(new Error('pii-platform-unavailable')); });
        child.once('close', code => { clearTimeout(timer); if (code !== 0 || bytes > 1024 * 1024) reject(new Error('pii-platform-unavailable')); else resolve(Buffer.concat(chunks)); });
        child.stdin.end(JSON.stringify(input));
    });
}
export async function protectWindowsDirectory(path: string): Promise<void> {
    await privatePowerShell(`$sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User;
        $acl=New-Object System.Security.AccessControl.DirectorySecurity;
        $acl.SetOwner($sid); $acl.SetAccessRuleProtection($true,$false);
        $rule=New-Object System.Security.AccessControl.FileSystemAccessRule($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow');
        $acl.AddAccessRule($rule); [System.IO.Directory]::SetAccessControl($item.path,$acl)`, { path });
}

/** Private, local-only files; the caller owns the enclosing daemon-home directory. */
export class PiiPrivateFiles {
    constructor(readonly root: string, private readonly platform = process.platform,
        private readonly protectDirectory = protectWindowsDirectory) {}
    async ensure(): Promise<void> {
        const created = await mkdir(this.root, { recursive: true, mode: 0o700 });
        const info = await lstat(this.root);
        if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('pii-private-files');
        if (this.platform === 'win32') await this.protectDirectory(this.root);
        else if (info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o700) throw new Error('pii-private-files');
        if (created && this.platform !== 'win32') {
            // Flush every new directory entry up to the pre-existing ancestor, not just file contents.
            let child = resolve(this.root);
            for (;;) {
                const parent = dirname(child); const directory = await open(parent, 'r');
                try { await directory.sync(); } finally { await directory.close(); }
                if (child === resolve(created) || child === parent) break;
                child = parent;
            }
        }
    }
    path(name: string): string {
        if (name !== basename(name) || !/^[a-zA-Z0-9._-]+$/.test(name) || name === '.' || name === '..') throw new Error('pii-private-files');
        return join(this.root, name);
    }
    async read(name: string, limit = 32 * 1024 * 1024): Promise<Buffer> {
        await this.ensure();
        const before = await lstat(this.path(name));
        if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1) throw new Error('pii-private-files');
        const file = await open(this.path(name), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
        try {
            const info = await file.stat();
            if (info.ino !== before.ino || info.dev !== before.dev || !info.isFile() || info.nlink !== 1 || info.size > limit || (this.platform !== 'win32' && (info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o600))) throw new Error('pii-private-files');
            const bytes = await file.readFile(); if (bytes.length > limit) throw new Error('pii-private-files'); return bytes;
        } finally { await file.close(); }
    }
    async write(name: string, bytes: Buffer, exclusive = false): Promise<void> {
        await this.ensure();
        const temporary = exclusive ? name : `.pending-${randomUUID()}`;
        const file = await open(this.path(temporary), 'wx', 0o600);
        try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); }
        if (!exclusive) {
            try { await rename(this.path(temporary), this.path(name)); }
            catch (error) { await unlink(this.path(temporary)).catch(() => {}); throw error; }
        }
        if (this.platform !== 'win32') { const directory = await open(this.root, 'r'); try { await directory.sync(); } finally { await directory.close(); } }
    }
    async remove(name: string): Promise<void> {
        await this.ensure(); await unlink(this.path(name));
        if (this.platform !== 'win32') { const directory = await open(this.root, 'r'); try { await directory.sync(); } finally { await directory.close(); } }
    }
}

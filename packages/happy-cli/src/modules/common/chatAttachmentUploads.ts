import { createHash } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { open } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, sep } from 'node:path';
import { captureWorkspacePath } from './workspaceFileBoundary';

const MAX_WORD_BYTES = 16 * 1024 * 1024;
const MAX_RECENT_UPLOADS = 512;
const UPLOAD_TTL_MS = 10 * 60_000;
const uploads = new Map<string, { documentSha256: string; identity: string; expiresAt: number }>();

function uploadKey(snapshot: Awaited<ReturnType<typeof captureWorkspacePath>>): string {
    return JSON.stringify([snapshot.realWorkspaceRoot, snapshot.realPath]);
}

function uploadParts(relativePath: string): string[] | null {
    const parts = relativePath.split('/');
    if (parts.length < 3 || parts[0].toLowerCase() !== '.aplus' || parts[1].toLowerCase() !== 'uploads'
        || parts.some(part => !part || part === '.' || part === '..' || /[\\:\u0000-\u001f]/.test(part))
        || extname(parts[parts.length - 1]).toLowerCase() !== '.docx') return null;
    return parts;
}

function fileIdentity(info: BigIntStats): string {
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
}

/** Process-local evidence of a successful composer write, with no stored document body. */
export const chatAttachmentUploads = {
    async record(allowedRoot: string, workspaceRoot: string, path: string): Promise<void> {
        if (!isAbsolute(workspaceRoot) || !uploadParts(relative(workspaceRoot, path).split(sep).join('/'))) return;
        try {
            const snapshot = await captureWorkspacePath(allowedRoot, workspaceRoot, path);
            if (!snapshot.info.isFile() || snapshot.info.size < 1n || snapshot.info.size > BigInt(MAX_WORD_BYTES)) return;
            const file = await open(snapshot.path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
            try {
                const identity = fileIdentity(snapshot.info);
                if (fileIdentity(await file.stat({ bigint: true })) !== identity) return;
                const digest = createHash('sha256');
                let length = 0;
                for await (const chunk of file.createReadStream({ autoClose: false, end: MAX_WORD_BYTES - 1 })) {
                    length += chunk.length;
                    digest.update(chunk);
                }
                if (BigInt(length) !== snapshot.info.size || fileIdentity(await file.stat({ bigint: true })) !== identity) return;
                await snapshot.verify();
                const now = Date.now();
                for (const [key, upload] of uploads) {
                    if (upload.expiresAt > now) break;
                    uploads.delete(key);
                }
                const key = uploadKey(snapshot);
                uploads.delete(key);
                const oldest = uploads.keys().next();
                if (uploads.size >= MAX_RECENT_UPLOADS && !oldest.done) uploads.delete(oldest.value);
                uploads.set(key, { identity, documentSha256: digest.digest('hex').toUpperCase(), expiresAt: now + UPLOAD_TTL_MS });
            } finally {
                await file.close();
            }
        } catch {
            // The ordinary upload has completed. Its Word read tool stays unavailable if the stored file cannot be attested.
        }
    },

    async read(workspaceRoot: string, relativePath: string): Promise<string | null> {
        const parts = uploadParts(relativePath);
        if (!parts) return null;
        try {
            const snapshot = await captureWorkspacePath(workspaceRoot, workspaceRoot, join(workspaceRoot, ...parts));
            const upload = uploads.get(uploadKey(snapshot));
            return upload && upload.expiresAt > Date.now() && upload.identity === fileIdentity(snapshot.info) ? upload.documentSha256 : null;
        } catch {
            return null;
        }
    },
};

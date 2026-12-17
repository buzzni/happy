/**
 * Folders outside the daemon's allowed root that the machine owner approved on
 * this machine (aplus-dev-studio specs/approved-folder-roots). Saycode Desktop
 * running on the same machine writes the file after the owner picks the folder
 * in the OS folder dialog. A machine without Desktop gets it from its person's
 * Desktop on another computer, through the customer-lane `approved-folders:remote-v1`
 * machine RPC after that Desktop's confirmation (R15); otherwise nothing reachable
 * over RPC adds to it except a caller that can already write the happy home
 * (compat file RPCs), which can rewrite the machine credentials there anyway.
 *
 * Read on every call: the file is a few bytes and an approval or revocation
 * must apply to the running daemon without a restart.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

export const APPROVED_FOLDERS_FILE = 'approved-folders.json';

const samePath = (a: string, b: string): boolean => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;

/** Same format and replace-by-rename as Saycode Desktop's writer, so either side can change the list. */
function writeApprovedFolders(happyHomeDir: string, folders: string[]): void {
    const file = join(happyHomeDir, APPROVED_FOLDERS_FILE), temporary = `${file}.${randomUUID()}.tmp`;
    try {
        writeFileSync(temporary, JSON.stringify({ version: 1, folders }));
        renameSync(temporary, file);
    } finally {
        rmSync(temporary, { force: true });
    }
}

/**
 * Approves an existing folder (stored as its resolved path, not its realpath: the daemon compares
 * request paths lexically). Returns false when it was already approved; throws when it is not a folder.
 */
export function approveFolder(happyHomeDir: string, folder: string): boolean {
    const resolved = resolve(folder);
    if (!statSync(resolved, { throwIfNoEntry: false })?.isDirectory()) throw new Error('APPROVED_FOLDER_INVALID');
    const folders = readApprovedFolders(happyHomeDir);
    if (folders.some((existing) => samePath(existing, resolved))) return false;
    writeApprovedFolders(happyHomeDir, [...folders, resolved]);
    return true;
}

/** Revokes a folder; returns false when it was not approved. */
export function revokeFolder(happyHomeDir: string, folder: string): boolean {
    const resolved = resolve(folder), folders = readApprovedFolders(happyHomeDir);
    const next = folders.filter((existing) => !samePath(existing, resolved));
    if (next.length === folders.length) return false;
    writeApprovedFolders(happyHomeDir, next);
    return true;
}

export function readApprovedFolders(happyHomeDir: string): string[] {
    let parsed: unknown;
    try {
        parsed = JSON.parse(readFileSync(join(happyHomeDir, APPROVED_FOLDERS_FILE), 'utf8'));
    } catch {
        return [];
    }
    if (!parsed || typeof parsed !== 'object' || (parsed as { version?: unknown }).version !== 1) return [];
    const folders = (parsed as { folders?: unknown }).folders;
    if (!Array.isArray(folders)) return [];
    return folders
        .filter((folder): folder is string => typeof folder === 'string' && isAbsolute(folder))
        // A drive or filesystem root is kept: the owner chose it in Saycode settings (specs/approved-folder-roots R9).
        .map((folder) => resolve(folder));
}

/**
 * aplus-dev-studio-desktop specs/approved-folder-roots R15 (2026-12-14) — the person's Saycode Desktop on another
 * computer manages this work PC's folders outside home: it browses the PC's folders to pick one (as the OS folder
 * dialog does on its own computer), approves the one picked after its confirmation dialog, lists what is approved and
 * revokes. Approve and revoke write the same file, in the same format, as Desktop on this PC.
 *
 * The Desktop decides who may (the PC's owner or the member it is assigned to); this side refuses what the folder
 * rules refuse. Registered on the customer lane only: the caller must hold this PC's data key. Browsing returns folder
 * names only, never file contents.
 */
import { readdir, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, parse, resolve } from 'node:path'
import { approveFolder, readApprovedFolders, revokeFolder } from '@/modules/common/approvedFolders'

export const REMOTE_FOLDERS_METHOD = 'approved-folders:remote-v1'
const MAX_DIRECTORIES = 2_000

type Code = 'APPROVED_FOLDER_INVALID' | 'APPROVED_FOLDER_ROOT' | 'APPROVED_FOLDER_LOCKED' | 'APPROVED_FOLDER_WRITE_FAILED' | 'APPROVED_FOLDER_UNREADABLE'
export type RemoteFoldersReply =
    | { ok: true; folders: string[] }
    | { ok: true; added: boolean }
    | { ok: true; removed: boolean }
    | { ok: true; path: string; parent: string | null; directories: { name: string; path: string }[]; truncated: boolean }
    | { ok: false; code: Code }

const fail = (code: Code): RemoteFoldersReply => ({ ok: false, code })

function readPath(value: unknown): string | null {
    if (typeof value !== 'string' || value.length > 4096 || /[\u0000-\u001f\u007f]/.test(value)) return null
    return /^(?:\/|[A-Za-z]:[\\/])/.test(value) && isAbsolute(value) ? resolve(value) : null
}

const isRoot = (path: string): boolean => parse(path).root === path

export function createRemoteFolderApproval(deps: { happyHomeDir: string; rpcAllowedRootMode: () => 'home' | 'workspace' }) {
    return async (params: unknown): Promise<RemoteFoldersReply> => {
        const request = params && typeof params === 'object' ? params as { op?: unknown; path?: unknown } : {}
        // A trial lock confines the daemon to its workspace (R5): nothing outside it is shown or approved.
        if (deps.rpcAllowedRootMode() === 'workspace') return fail('APPROVED_FOLDER_LOCKED')
        if (request.op === 'list') return { ok: true, folders: readApprovedFolders(deps.happyHomeDir) }
        const path = readPath(request.path)
        if (!path) return fail('APPROVED_FOLDER_INVALID')
        switch (request.op) {
            case 'approve':
                // A whole disk is chosen in this PC's own settings (R8), never from another computer.
                if (isRoot(path)) return fail('APPROVED_FOLDER_ROOT')
                try { return { ok: true, added: approveFolder(deps.happyHomeDir, path) } }
                catch (error) { return fail(error instanceof Error && error.message === 'APPROVED_FOLDER_INVALID' ? 'APPROVED_FOLDER_INVALID' : 'APPROVED_FOLDER_WRITE_FAILED') }
            case 'revoke':
                try { return { ok: true, removed: revokeFolder(deps.happyHomeDir, path) } }
                catch { return fail('APPROVED_FOLDER_WRITE_FAILED') }
            case 'browse': {
                const entries = await readdir(path, { withFileTypes: true }).catch(() => null)
                if (!entries) return fail((await stat(path).catch(() => null))?.isDirectory() ? 'APPROVED_FOLDER_UNREADABLE' : 'APPROVED_FOLDER_INVALID')
                const directories: { name: string; path: string }[] = []
                for (const entry of entries) {
                    const child = join(path, entry.name)
                    // A link to a folder is a folder to pick; a link to anything else is not.
                    const folder = entry.isDirectory() || (entry.isSymbolicLink() && (await stat(child).catch(() => null))?.isDirectory())
                    if (folder) directories.push({ name: entry.name, path: child })
                }
                directories.sort((a, b) => a.name.localeCompare(b.name))
                return { ok: true, path, parent: isRoot(path) ? null : dirname(path), directories: directories.slice(0, MAX_DIRECTORIES), truncated: directories.length > MAX_DIRECTORIES }
            }
            default:
                return fail('APPROVED_FOLDER_INVALID')
        }
    }
}

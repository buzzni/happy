/**
 * Where a session publishes the endpoint its native terminal screen attaches to (Saycode Desktop
 * specs/terminal-native-agent). `scode` reads `$HAPPY_HOME_DIR/terminal-attach/<session id>.json`; the socket lives in
 * an owner-only directory — under the Happy home when the path fits `sun_path`, else under the temp folder.
 */
import { createHash } from 'node:crypto'
import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensurePrivateDirectory } from '@/daemon/terminalWorker/record'
import { ownerOnlyDirectoryProblem } from '@/daemon/terminalWorker/socketPath'

const SOCKET_PATH_BYTE_BUDGET: Partial<Record<NodeJS.Platform, number>> = { darwin: 103, linux: 107 }

export function terminalAttachDirectory(happyHomeDir: string): string {
    return join(happyHomeDir, 'terminal-attach')
}

export function terminalAttachRecordPath(happyHomeDir: string, sessionId: string): string {
    return join(terminalAttachDirectory(happyHomeDir), `${sessionId}.json`)
}

/** Atomic and owner-only: a reader sees the previous record or this one. */
export function writeTerminalAttachRecord(happyHomeDir: string, sessionId: string, record: object): string {
    ensurePrivateDirectory(terminalAttachDirectory(happyHomeDir))
    const path = terminalAttachRecordPath(happyHomeDir, sessionId)
    const temporary = `${path}.${process.pid}.tmp`
    writeFileSync(temporary, JSON.stringify(record), { mode: 0o600 })
    renameSync(temporary, path)
    return path
}

export function resolveTerminalAttachSocketPath(happyHomeDir: string, sessionId: string, prefix: string): string {
    ensurePrivateDirectory(terminalAttachDirectory(happyHomeDir))
    const budget = SOCKET_PATH_BYTE_BUDGET[process.platform] ?? 103
    const name = `${prefix}-${createHash('sha256').update(`${happyHomeDir}\0${sessionId}`).digest('hex').slice(0, 16)}.sock`
    const home = join(terminalAttachDirectory(happyHomeDir), name)
    if (Buffer.byteLength(home, 'utf8') <= budget) return home
    const uid = process.getuid?.() ?? 0
    for (const root of [tmpdir(), '/tmp']) {
        const directory = join(root, `happy-${uid}`)
        const path = join(directory, name)
        if (Buffer.byteLength(path, 'utf8') > budget) continue
        try { mkdirSync(directory, { mode: 0o700 }) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
        if (!ownerOnlyDirectoryProblem(directory, uid)) return path
    }
    throw new Error('No owner-only directory fits a terminal attach socket path')
}

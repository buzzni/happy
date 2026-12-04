/**
 * How a session process gets its MCP caller grant from the daemon.
 *
 * `/proc/<pid>/environ` shows a process's **start** environment to anything
 * running under the same uid, and deleting the variable from `process.env`
 * afterwards does not change what it shows. On an organization's shared
 * machine every member's session runs under one uid, so a grant in the start
 * environment is a grant any other session's shell tool can read and spend.
 *
 * So the grant travels on one more inherited pipe, like the owner-contact
 * capability and the managed report credential: the environment carries only
 * the descriptor number. The CLI bootstrap reads it once, closes it and keeps
 * the grant in this module, not in `process.env`: every child the runner starts
 * with `...process.env` or no `env` at all (checkpoint git, difftastic) copies
 * `process.env` into its own start environment. The runner's readers take it
 * from `readMcpCallerGrant`.
 *
 * Launches that cannot carry a pipe (tmux), and Windows, where a synchronous
 * read of an inherited libuv pipe is unverified, still pass the grant in the
 * environment.
 */
import type { ChildProcess, StdioOptions } from 'node:child_process'
import { closeSync, readSync } from 'node:fs'
import type { Writable } from 'node:stream'

export const MCP_CALLER_GRANT_ENV = 'HAPPY_APLUS_MCP_CALLER_GRANT'
/** Names the inherited pipe, never the grant. Under `HAPPY_APLUS_` so a spawn request cannot set it. */
export const MCP_CALLER_GRANT_FD_ENV = 'HAPPY_APLUS_MCP_CALLER_GRANT_FD'

/** A grant is at most 8 KiB (mcpCallerGrantEnvelope.ts); anything longer is not one. */
const MAX_GRANT_BYTES = 16 * 1024

/** The grant the launch pipe carried. */
let pipedGrant: string | undefined

/** The session's caller grant: the one its launch pipe carried, else the environment's (Windows, tmux). */
export function readMcpCallerGrant(env: NodeJS.ProcessEnv = process.env): string | undefined {
    return pipedGrant ?? env[MCP_CALLER_GRANT_ENV]
}

/**
 * How the session's grant arrived. The Desktop login vault (specs/browser-login-vault R8) accepts only a piped grant:
 * an environment grant is readable by other same-uid processes. The relay adapter sends this, never a tool argument.
 */
export function mcpCallerGrantTransport(env: NodeJS.ProcessEnv = process.env): 'pipe' | 'env' | undefined {
    return pipedGrant !== undefined ? 'pipe' : env[MCP_CALLER_GRANT_ENV] ? 'env' : undefined
}

/** Keeps a renewed grant where the current one is, so a piped grant never lands in `process.env`. */
export function writeMcpCallerGrant(next: string): void {
    if (pipedGrant === undefined) process.env[MCP_CALLER_GRANT_ENV] = next
    else pipedGrant = next
}

/**
 * Daemon side: the launch environment without the grant, and the extra pipe that carries it.
 * `null` when the launch has no grant, which leaves the launch unchanged.
 */
export function prepareMcpCallerGrantPipe(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform) {
    const grant = env[MCP_CALLER_GRANT_ENV]
    if (!grant || platform === 'win32') return null
    const { [MCP_CALLER_GRANT_ENV]: _grant, ...rest } = env
    let index = -1
    return {
        env: rest,
        stdio(base: StdioOptions) {
            const list = Array.isArray(base) ? [...base] : [base, base, base]
            while (list.length < 3) list.push('ignore')
            index = list.length; list.push('pipe')
            return { stdio: list, environment: { [MCP_CALLER_GRANT_FD_ENV]: String(index) } }
        },
        attach(child: ChildProcess) {
            const pipe = child.stdio[index] as Writable | null | undefined
            if (index < 3 || !pipe) return
            // A session that exits before reading closes its end; that must not take the daemon down.
            pipe.on('error', () => {})
            pipe.end(grant)
        },
    }
}

/**
 * CLI bootstrap: takes the grant off its pipe before anything can start a subprocess.
 * A launch that named a pipe gets no grant from anywhere else; one it cannot read leaves the
 * session without a grant (connectors then refuse it) and says so on stderr.
 */
export function captureMcpCallerGrantFromPipe(env: NodeJS.ProcessEnv): void {
    const raw = env[MCP_CALLER_GRANT_FD_ENV]
    if (raw === undefined) return
    delete env[MCP_CALLER_GRANT_FD_ENV]
    delete env[MCP_CALLER_GRANT_ENV]
    pipedGrant = undefined
    if (!/^\d{1,4}$/.test(raw) || Number(raw) < 3) return warn('invalid descriptor')
    const fd = Number(raw)
    const chunks: Buffer[] = []
    try {
        for (let size = 0; ;) {
            const buffer = Buffer.alloc(4096)
            const count = readSync(fd, buffer, 0, buffer.length, null)
            if (!count) break
            size += count
            if (size > MAX_GRANT_BYTES) return warn('oversized')
            chunks.push(buffer.subarray(0, count))
        }
    } catch {
        return warn('unreadable')
    } finally {
        try { closeSync(fd) } catch { /* already closed */ }
    }
    const grant = Buffer.concat(chunks).toString('utf8')
    if (grant) pipedGrant = grant
}

function warn(reason: string): void {
    process.stderr.write(`[happy] MCP caller grant pipe ${reason}; this session has no caller grant\n`)
}

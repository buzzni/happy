/**
 * Saycode Desktop specs/terminal-native-agent: before the native Claude Code screen opens for `scode`, record its folder as
 * trusted in the Claude config that screen reads. The person already allowed the folder in Saycode, and a sandboxed Claude
 * Code cannot write its config, so its own "trust this folder?" answer never stuck and it asked on every launch.
 *
 * Claude Code (2.1.x) reads `projects[<key>].hasTrustDialogAccepted` from `<CLAUDE_CONFIG_DIR or home>/.claude.json`. The key
 * is the real path of the repository root for a folder in a git repository (the repository a worktree belongs to), else
 * of the folder itself; on Windows with forward slashes. It never records the home folder. Best effort: an unreadable
 * config is left alone and Claude Code simply asks.
 */
import { existsSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { logger } from '@/ui/logger'

export function trustFolderForNativeScreen(input: { cwd: string; env: NodeJS.ProcessEnv; homeDir?: string; platform?: NodeJS.Platform }): void {
    const platform = input.platform ?? process.platform
    const home = input.homeDir ?? homedir()
    const file = join(input.env.CLAUDE_CONFIG_DIR || home, '.claude.json')
    try {
        const homeKeys = new Set(claudeConfigKeys(realPath(home), platform))
        const keys = [...new Set(trustRoots(realPath(input.cwd)).flatMap((path) => claudeConfigKeys(path, platform)))].filter((key) => !homeKeys.has(key))
        if (keys.length === 0) return
        const config = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown> : {}
        if (!config || typeof config !== 'object' || Array.isArray(config)) return
        const projects = (config.projects && typeof config.projects === 'object' ? config.projects : {}) as Record<string, Record<string, unknown>>
        if (keys.every((key) => projects[key]?.hasTrustDialogAccepted === true)) return
        for (const key of keys) projects[key] = { ...projects[key], hasTrustDialogAccepted: true }
        // A linked config (dotfiles) is written where it points, so the link stays.
        const target = existsSync(file) ? realpathSync(file) : file
        const temp = `${target}.scode-${process.pid}.tmp`
        writeFileSync(temp, `${JSON.stringify({ ...config, projects }, null, 2)}\n`, { mode: 0o600 })
        renameSync(temp, target)
    } catch (error) {
        logger.debug(`[terminal-attach] folder trust not recorded: ${error instanceof Error ? error.message : 'unknown'}`)
    }
}

function realPath(path: string): string {
    try { return realpathSync.native(path) } catch { return resolve(path) }
}

/** Claude Code's `projects` keys for a folder: on Windows forward slashes, and the drive letter as its cwd spelled it (both occur). */
export function claudeConfigKeys(path: string, platform: NodeJS.Platform): string[] {
    if (platform !== 'win32') return [path]
    const key = path.replaceAll('\\', '/')
    return /^[A-Za-z]:/.test(key) ? [key[0]!.toUpperCase() + key.slice(1), key[0]!.toLowerCase() + key.slice(1)] : [key]
}

/** The folder, the repository root it is in, and the repository a worktree belongs to. */
function trustRoots(folder: string): string[] {
    for (let dir = folder; ; dir = dirname(dir)) {
        const marker = join(dir, '.git')
        if (existsSync(marker)) {
            if (statSync(marker).isDirectory()) return [folder, dir]
            const gitdir = /^gitdir:\s*(.+)$/m.exec(readFileSync(marker, 'utf8'))?.[1]?.trim()
            const owner = gitdir ? /^(.*)[\\/]\.git[\\/]worktrees[\\/][^\\/]+[\\/]?$/.exec(resolve(dir, gitdir))?.[1] : undefined
            return owner ? [folder, dir, realPath(owner)] : [folder, dir]
        }
        if (dirname(dir) === dir) return [folder]
    }
}

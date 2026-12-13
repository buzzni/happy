import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { claudeConfigKeys, trustFolderForNativeScreen } from './folderTrust'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
function tempDir(): string {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'scode-trust-')))
    dirs.push(dir)
    return dir
}
const projects = (file: string) => JSON.parse(readFileSync(file, 'utf8')).projects as Record<string, { hasTrustDialogAccepted?: boolean }>

// Saycode Desktop specs/terminal-native-agent: the folder was already allowed in Saycode, and a sandboxed Claude Code cannot
// record its own answer, so the terminal screen asked "trust this folder?" on every launch.
describe('trustFolderForNativeScreen', () => {
    it('recordsTheFolderAsTrustedInTheClaudeConfigTheScreenReads', () => {
        const home = tempDir(), configDir = tempDir(), folder = join(tempDir(), '검수 폴더')
        mkdirSync(folder)
        writeFileSync(join(configDir, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, projects: { [folder]: { allowedTools: ['Read'] } } }))
        trustFolderForNativeScreen({ cwd: folder, env: { CLAUDE_CONFIG_DIR: configDir }, homeDir: home })
        const config = JSON.parse(readFileSync(join(configDir, '.claude.json'), 'utf8'))
        expect(config.hasCompletedOnboarding).toBe(true)
        expect(config.projects[folder]).toEqual({ allowedTools: ['Read'], hasTrustDialogAccepted: true })
    })

    it('usesTheHomeConfigWithoutAClaudeConfigDir', () => {
        const home = tempDir(), folder = tempDir()
        trustFolderForNativeScreen({ cwd: folder, env: {}, homeDir: home })
        expect(projects(join(home, '.claude.json'))[folder]).toEqual({ hasTrustDialogAccepted: true })
    })

    // Claude Code records a repository's trust at its root, and a worktree's at the repository it belongs to.
    it('trustsTheRepositoryAWorktreeFolderBelongsTo', () => {
        const home = tempDir(), repo = tempDir()
        mkdirSync(join(repo, '.git', 'worktrees', 'wt'), { recursive: true })
        const worktree = join(repo, '.wt')
        mkdirSync(join(worktree, 'src'), { recursive: true })
        writeFileSync(join(worktree, '.git'), `gitdir: ${join(repo, '.git', 'worktrees', 'wt')}\n`)
        trustFolderForNativeScreen({ cwd: join(worktree, 'src'), env: {}, homeDir: home })
        const trusted = projects(join(home, '.claude.json'))
        expect(trusted[repo]?.hasTrustDialogAccepted).toBe(true)
        expect(trusted[worktree]?.hasTrustDialogAccepted).toBe(true)
        expect(trusted[join(worktree, 'src')]?.hasTrustDialogAccepted).toBe(true)
    })

    it('keysAWindowsFolderWithForwardSlashesAsClaudeCodeDoes', () => {
        const home = tempDir(), folder = tempDir()
        trustFolderForNativeScreen({ cwd: folder, env: {}, homeDir: home, platform: 'win32' })
        expect(Object.keys(projects(join(home, '.claude.json')))).toEqual([folder.replaceAll('\\', '/')])
    })

    // Claude Code on Windows records the drive letter as its cwd spelled it — both `C:/` and `c:/` keys occur.
    it('trustsBothDriveLetterSpellingsOfAWindowsFolder', () => {
        expect(claudeConfigKeys('C:\\Users\\검수 계정\\작업 & 자료', 'win32')).toEqual(['C:/Users/검수 계정/작업 & 자료', 'c:/Users/검수 계정/작업 & 자료'])
        expect(claudeConfigKeys('/Users/홍길동/작업', 'darwin')).toEqual(['/Users/홍길동/작업'])
    })

    // A dotfiles setup links ~/.claude.json elsewhere: the trust goes into the linked file and the link stays.
    it('writesThroughASymlinkedConfigWithoutReplacingTheLink', () => {
        const home = tempDir(), dotfiles = tempDir(), folder = tempDir()
        writeFileSync(join(dotfiles, 'claude.json'), JSON.stringify({ hasCompletedOnboarding: true }))
        symlinkSync(join(dotfiles, 'claude.json'), join(home, '.claude.json'))
        trustFolderForNativeScreen({ cwd: folder, env: {}, homeDir: home })
        expect(lstatSync(join(home, '.claude.json')).isSymbolicLink()).toBe(true)
        expect(projects(join(dotfiles, 'claude.json'))[folder]).toEqual({ hasTrustDialogAccepted: true })
    })

    it('leavesAConfigItCannotReadAlone', () => {
        const home = tempDir(), folder = tempDir()
        writeFileSync(join(home, '.claude.json'), '{ not json')
        trustFolderForNativeScreen({ cwd: folder, env: {}, homeDir: home })
        expect(readFileSync(join(home, '.claude.json'), 'utf8')).toBe('{ not json')
    })

    // Claude Code never records the home folder's trust (its answer holds for one session only).
    it('doesNotTrustTheHomeFolder', () => {
        const home = tempDir()
        trustFolderForNativeScreen({ cwd: home, env: {}, homeDir: home })
        expect(() => readFileSync(join(home, '.claude.json'), 'utf8')).toThrow()
    })
})

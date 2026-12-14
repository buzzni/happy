import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { inspectFolder } from './scodeMain'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

// Desktop specs/terminal-remote-work-pc: the Desktop decides from this what its folder check reads on its own computer.
describe('inspectFolder', () => {
    it('readsTheRealPathAndTheRepositoryOfAKoreanFolderInsideAGitWorkTree', () => {
        const root = realpathSync.native(mkdtempSync(join(tmpdir(), '저장소 검사-')))
        roots.push(root)
        execFileSync('git', ['init', '-q', root], { windowsHide: true })
        const inside = join(root, '하위 폴더')
        mkdirSync(inside)
        return inspectFolder(inside).then((inspection) => {
            expect(inspection.realPath).toBe(inside)
            expect(inspection.homeDirs).toContain(homedir())
            expect(inspection.repository).toEqual({ toplevel: root, commonDir: join(root, '.git') })
        })
    })

    it('hasNoRepositoryOutsideGitAndNoRealPathForAMissingFolder', async () => {
        const root = realpathSync.native(mkdtempSync(join(tmpdir(), '저장소 밖-')))
        roots.push(root)
        expect(await inspectFolder(root)).toMatchObject({ realPath: root, repository: null })
        expect(await inspectFolder(join(root, '없는 폴더'))).toMatchObject({ realPath: null, repository: null })
        expect(await inspectFolder('relative/path')).toMatchObject({ realPath: null })
    })
})

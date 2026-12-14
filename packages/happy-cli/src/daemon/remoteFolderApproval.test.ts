import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createRemoteFolderApproval } from './remoteFolderApproval'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function setup(lockdown: 'home' | 'workspace' = 'home') {
    const root = mkdtempSync(join(tmpdir(), '허용 폴더-'))
    roots.push(root)
    const happyHomeDir = join(root, '.happy')
    mkdirSync(happyHomeDir)
    const folder = join(root, '서버 작업')
    mkdirSync(folder)
    const call = createRemoteFolderApproval({ happyHomeDir, rpcAllowedRootMode: () => lockdown })
    const approved = () => (JSON.parse(readFileSync(join(happyHomeDir, 'approved-folders.json'), 'utf8')) as { folders: string[] }).folders
    return { root, folder, call, approved }
}

// Desktop specs/approved-folder-roots R15: the person's Desktop elsewhere manages this work PC's folders outside home.
describe('remote folder approval', () => {
    it('approvesListsAndRevokesInTheSameFileDesktopWritesOnThisPc', async () => {
        const { folder, call, approved } = setup()
        expect(await call({ op: 'approve', path: folder })).toEqual({ ok: true, added: true })
        expect(approved()).toEqual([folder])
        expect(await call({ op: 'approve', path: folder })).toEqual({ ok: true, added: false })
        expect(await call({ op: 'list' })).toEqual({ ok: true, folders: [folder] })
        expect(await call({ op: 'revoke', path: folder })).toEqual({ ok: true, removed: true })
        expect(await call({ op: 'list' })).toEqual({ ok: true, folders: [] })
        expect(await call({ op: 'revoke', path: folder })).toEqual({ ok: true, removed: false })
    })

    it('browsesFolderNamesOnlyOutsideHomeSoTheDesktopCanPickOne', async () => {
        const { root, folder, call } = setup()
        mkdirSync(join(folder, '하위 b')); mkdirSync(join(folder, '하위 a'))
        writeFileSync(join(folder, '비밀.txt'), 'secret')
        symlinkSync(join(folder, '하위 a'), join(folder, '링크'), process.platform === 'win32' ? 'junction' : 'dir')
        if (process.platform !== 'win32') symlinkSync(join(folder, '비밀.txt'), join(folder, '파일 링크'))
        const reply = await call({ op: 'browse', path: folder })
        expect(reply).toEqual({
            ok: true, path: folder, parent: root, truncated: false,
            directories: [{ name: '링크', path: join(folder, '링크') }, { name: '하위 a', path: join(folder, '하위 a') }, { name: '하위 b', path: join(folder, '하위 b') }],
        })
        expect(JSON.stringify(reply)).not.toContain('secret')
        expect(await call({ op: 'browse', path: resolve('/') })).toMatchObject({ ok: true, path: resolve('/'), parent: null })
    })

    it.each([
        [{ op: 'approve', path: 'relative/folder' }, 'APPROVED_FOLDER_INVALID'],
        [{ op: 'approve', path: resolve('/') }, 'APPROVED_FOLDER_ROOT'],
        [{ op: 'approve', path: '/definitely/not/here/폴더' }, 'APPROVED_FOLDER_INVALID'],
        [{ op: 'browse', path: '/definitely/not/here/폴더' }, 'APPROVED_FOLDER_INVALID'],
        [{ op: 'approve', path: 42 }, 'APPROVED_FOLDER_INVALID'],
        [{ op: 'shell', path: '/tmp' }, 'APPROVED_FOLDER_INVALID'],
        [null, 'APPROVED_FOLDER_INVALID'],
    ] as const)('refusesWhatTheFolderRulesRefuse %j', async (params, code) => {
        expect(await setup().call(params)).toEqual({ ok: false, code })
    })

    it('refusesAFileAndEverythingOnAMachineWhoseTrialLockIgnoresApprovedFolders', async () => {
        const { root, folder } = setup()
        const file = join(root, 'file.txt'); writeFileSync(file, 'x')
        expect(await setup().call({ op: 'approve', path: file })).toEqual({ ok: false, code: 'APPROVED_FOLDER_INVALID' })
        const locked = setup('workspace')
        for (const params of [{ op: 'approve', path: folder }, { op: 'browse', path: folder }, { op: 'list' }]) {
            expect(await locked.call(params)).toEqual({ ok: false, code: 'APPROVED_FOLDER_LOCKED' })
        }
    })
})

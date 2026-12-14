import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { APPROVED_FOLDERS_FILE, readApprovedFolders } from '@/modules/common/approvedFolders';
import { handleFoldersCommand } from './folders';

const directories: string[] = [];

async function temporaryDirectory(prefix: string) {
    const directory = await mkdtemp(join(tmpdir(), prefix));
    directories.push(directory);
    return directory;
}

async function setup() {
    const happyHomeDir = await temporaryDirectory('happy-folders-home-');
    const outside = await temporaryDirectory('happy-folders-outside-');
    const printed: string[] = [];
    const run = (args: string[], cwd = outside) => handleFoldersCommand(args, { happyHomeDir, cwd, print: (text) => printed.push(text) });
    return { happyHomeDir, outside, printed, run };
}

afterEach(async () => {
    await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

// aplus-dev-studio specs/approved-folder-roots R13: a machine without Saycode Desktop (a Linux server)
// approves folders outside home from its own shell; the running daemon reads the same file.
describe('happy folders', () => {
    it('approves an existing folder so the daemon reads it, and lists it', async () => {
        const { happyHomeDir, outside, printed, run } = await setup();

        await run(['approve', outside]);
        expect(readApprovedFolders(happyHomeDir)).toEqual([outside]);
        expect(printed.join('\n')).toContain(outside);

        printed.length = 0;
        await run(['list']);
        expect(printed.join('\n')).toContain(outside);
    });

    it('resolves a relative path against the current folder and does not add the same folder twice', async () => {
        const { happyHomeDir, outside, run } = await setup();
        await mkdir(join(outside, '한글 프로젝트'));

        await run(['approve', '한글 프로젝트'], outside);
        await run(['approve', join(outside, '한글 프로젝트')]);
        expect(readApprovedFolders(happyHomeDir)).toEqual([join(outside, '한글 프로젝트')]);
    });

    it('refuses a path that is not an existing folder and leaves the list unchanged', async () => {
        const { happyHomeDir, outside, run } = await setup();
        await writeFile(join(outside, 'file.txt'), 'x');

        await expect(run(['approve', join(outside, 'missing')])).rejects.toThrow(/폴더/);
        await expect(run(['approve', join(outside, 'file.txt')])).rejects.toThrow(/폴더/);
        expect(readApprovedFolders(happyHomeDir)).toEqual([]);
    });

    it('reports a list file it cannot write as a write failure, not as a missing folder', async () => {
        const { outside } = await setup();
        // In use this is EACCES (another account's runner home); a missing home fails the same write and root cannot bypass it.
        const happyHomeDir = join(outside, 'no-happy-home');
        const run = handleFoldersCommand(['approve', outside], { happyHomeDir, cwd: outside, print: () => {} });

        await expect(run).rejects.toThrow(`허용 목록 파일을 쓸 수 없습니다: ${join(happyHomeDir, APPROVED_FOLDERS_FILE)} (ENOENT)`);
        await expect(handleFoldersCommand(['approve', outside], { happyHomeDir, cwd: outside, print: () => {} })).rejects.not.toThrow(/이 PC에 있는 폴더가 아닙니다/);
    });

    it('revokes an approved folder and keeps the others', async () => {
        const { happyHomeDir, outside, printed, run } = await setup();
        const other = await temporaryDirectory('happy-folders-other-');
        await run(['approve', outside]);
        await run(['approve', other]);

        await run(['revoke', outside]);
        expect(readApprovedFolders(happyHomeDir)).toEqual([other]);

        printed.length = 0;
        await run(['revoke', outside]);
        expect(printed.join('\n')).toContain('허용 목록에 없습니다');
    });

    it('keeps folders written by Saycode Desktop in the same file format', async () => {
        const { happyHomeDir, outside, run } = await setup();
        const desktopApproved = await temporaryDirectory('happy-folders-desktop-');
        await writeFile(join(happyHomeDir, APPROVED_FOLDERS_FILE), JSON.stringify({ version: 1, folders: [desktopApproved] }));

        await run(['approve', outside]);
        expect(JSON.parse(await readFile(join(happyHomeDir, APPROVED_FOLDERS_FILE), 'utf8'))).toEqual({ version: 1, folders: [desktopApproved, outside] });
    });

    it('shows usage for an unknown or incomplete command', async () => {
        const { run } = await setup();
        await expect(run([])).rejects.toThrow(/happy folders/);
        await expect(run(['approve'])).rejects.toThrow(/happy folders/);
        await expect(run(['remove', '/tmp'])).rejects.toThrow(/happy folders/);
    });
});

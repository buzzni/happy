/**
 * `happy folders` — approve folders outside home on a machine without Saycode Desktop
 * (aplus-dev-studio specs/approved-folder-roots R13). Writes the same approved-folders file
 * Desktop writes; the running daemon reads it on every path check, so no restart is needed.
 * Only someone at this machine's shell can run it — the list still cannot be changed remotely (R2).
 */
import { join, resolve } from 'node:path';
import { APPROVED_FOLDERS_FILE, approveFolder, readApprovedFolders, revokeFolder } from '@/modules/common/approvedFolders';

type Deps = { happyHomeDir: string; cwd: string; print: (text: string) => void };

const usage = 'happy folders list | happy folders approve <폴더 경로> | happy folders revoke <폴더 경로>';
const appliesNote = '실행 중인 Saycode 연결에 바로 적용됩니다. 이미 열려 있는 대화는 새로 시작해야 적용됩니다.';

export async function handleFoldersCommand(args: string[], deps: Deps): Promise<void> {
    const [command, folder] = args;
    if (command === 'list' && args.length === 1) {
        const folders = readApprovedFolders(deps.happyHomeDir);
        deps.print(folders.length > 0 ? `홈 폴더 밖에서 허용한 폴더:\n${folders.map((item) => `  ${item}`).join('\n')}` : '홈 폴더 밖에서 허용한 폴더가 없습니다.');
        deps.print(`허용 목록 파일: ${join(deps.happyHomeDir, APPROVED_FOLDERS_FILE)}`);
        return;
    }
    if ((command !== 'approve' && command !== 'revoke') || args.length !== 2 || !folder) throw new Error(usage);
    const target = resolve(deps.cwd, folder);
    let changed: boolean;
    try { changed = (command === 'approve' ? approveFolder : revokeFolder)(deps.happyHomeDir, target); }
    catch (error) {
        if (error instanceof Error && error.message === 'APPROVED_FOLDER_INVALID') throw new Error(`이 PC에 있는 폴더가 아닙니다: ${target}`);
        // e.g. HAPPY_HOME_DIR points at another account's runner home this account cannot write (EACCES).
        const code = (error as NodeJS.ErrnoException).code ?? 'UNKNOWN';
        throw new Error(`허용 목록 파일을 쓸 수 없습니다: ${join(deps.happyHomeDir, APPROVED_FOLDERS_FILE)} (${code})`);
    }
    if (command === 'revoke') deps.print(changed ? `허용을 취소했습니다: ${target}\n${appliesNote}` : `허용 목록에 없습니다: ${target}`);
    else deps.print(changed ? `허용했습니다: ${target}\n${appliesNote}` : `이미 허용한 폴더입니다: ${target}`);
}

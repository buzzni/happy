import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** Claude Code's project folder name limit; a longer name is cut there and suffixed with a hash of the path. */
const CLAUDE_PROJECT_NAME_MAX = 200;

/** The string hash Claude Code uses for that suffix (32-bit, `(h << 5) - h + code`). */
function claudePathHash(path: string): string {
    let hash = 0;
    for (let i = 0; i < path.length; i++) hash = ((hash << 5) - hash + path.charCodeAt(i)) | 0;
    return Math.abs(hash).toString(36);
}

/** The folder Claude Code keeps an absolute project path's transcripts in, by its own rule. */
export function claudeProjectFolderName(absolutePath: string): string {
    const sanitized = absolutePath.replace(/[^a-zA-Z0-9-]/g, '-');
    // The same rule Claude Code applies, or its transcripts under long paths are never found.
    return sanitized.length <= CLAUDE_PROJECT_NAME_MAX
        ? sanitized : `${sanitized.slice(0, CLAUDE_PROJECT_NAME_MAX)}-${claudePathHash(absolutePath)}`;
}

export function getProjectPath(workingDirectory: string, configDirectory?: string) {
    const projectId = claudeProjectFolderName(resolve(workingDirectory));
    const claudeConfigDir = configDirectory || process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
    return join(claudeConfigDir, 'projects', projectId);
}

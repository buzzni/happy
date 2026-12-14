import type { RootClaudeMode } from '@/claude/utils/rootClaudeMode'

/**
 * Sessions this daemon starts without a permission mode skip permission prompts, and Claude Code
 * refuses that under root — so on a root daemon those chats end at once (Desktop
 * specs/headless-standalone-server R20). The daemon still starts: Codex and explicit permission
 * modes may work, and silently switching modes would change what the user approved. Once the person
 * chose a root mode with `happy root-mode` (aplus-dev-studio specs/root-daemon-claude-mode R3·R5),
 * those chats run as chosen and there is nothing to warn about.
 */
export function rootDaemonWarning(uid: number | undefined, rootClaudeMode: RootClaudeMode | undefined): string | null {
  if (uid !== 0 || rootClaudeMode) return null
  return 'Warning: this daemon runs as root, where Claude Code refuses to skip permission prompts, '
    + 'so Claude chats that skip them will fail. Run the daemon as a regular user, or run '
    + '`happy root-mode ask` (approve each command in the app) or `happy root-mode sandbox` (no confirmation, the AI runs as root).'
}

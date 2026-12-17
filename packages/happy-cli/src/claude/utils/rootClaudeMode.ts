import { readFileSync } from 'node:fs';
import { configuration } from '@/configuration';
import { logger } from '@/ui/logger';

/**
 * How Claude Code runs when this machine's daemon is root (aplus-dev-studio specs/root-daemon-claude-mode R3·R4).
 * Claude Code refuses to skip permission prompts as root, so the person registering the machine picks one:
 * `ask` approves each command in the app, `sandbox` tells Claude Code it runs in a sandbox and skips prompts.
 * Unset, a root launch that would skip prompts is refused before Claude Code starts.
 */
export type RootClaudeMode = 'ask' | 'sandbox';

/** A stored value this CLI does not know is treated as unset, never as one of the known modes. */
export function parseRootClaudeMode(value: unknown): RootClaudeMode | undefined {
    return value === 'ask' || value === 'sandbox' ? value : undefined;
}

/**
 * Read at every launch and mode change, not at daemon start: `happy root-mode` takes effect for the next
 * Claude chat without a restart. Synchronous because the permission gate applies modes synchronously.
 */
export function readRootClaudeMode(file: string = configuration.settingsFile): RootClaudeMode | undefined {
    try {
        return parseRootClaudeMode(JSON.parse(readFileSync(file, 'utf8'))?.rootClaudeMode);
    } catch (error) {
        // No settings file is the ordinary unset case; anything else is unexpected and would read as unset.
        if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
            logger.debug(`[root-claude-mode] could not read ${file}; treating the root mode as unset:`, error);
        }
        return undefined;
    }
}

/**
 * PR #1474 review — some root daemons were started with `IS_SANDBOX=1` so Claude Code ran with skipped prompts. Claude
 * launches no longer inherit it (childEnv), so such a daemon would start refusing; its start keeps that as the sandbox
 * choice instead. A saved choice, a non-root daemon or any other value is left alone.
 */
export function adoptInheritedRootSandbox(input: { uid: number | undefined; env: NodeJS.ProcessEnv; saved: RootClaudeMode | undefined }): boolean {
    return input.uid === 0 && input.env.IS_SANDBOX === '1' && input.saved === undefined;
}

export const ROOT_SANDBOX_ADOPTED_NOTICE = 'This daemon runs as root and was started with IS_SANDBOX=1, so that is kept as `happy root-mode sandbox` (Claude runs commands as root without confirmation). Run `happy root-mode ask` to approve each command in the app instead.';

export interface RootClaudeContext {
    uid: number | undefined;
    rootClaudeMode: RootClaudeMode | undefined;
}

/** This process's uid, and the saved mode only when it is root: other processes never read it. */
export function currentRootClaudeContext(): RootClaudeContext {
    const uid = process.getuid?.();
    return { uid, rootClaudeMode: uid === 0 ? readRootClaudeMode() : undefined };
}

export type RootClaudeLaunch =
    | { kind: 'as-requested' }
    | { kind: 'ask'; permissionMode: 'acceptEdits' }
    | { kind: 'sandbox'; env: { IS_SANDBOX: '1' } }
    | { kind: 'refuse' };

/** Claude's own bypass and the Codex-style name mapped to it (mapToClaudeMode). */
function isBypassMode(mode: string | undefined): boolean {
    return mode === 'bypassPermissions' || mode === 'yolo';
}

/**
 * How a Claude launch that would skip permission prompts runs on a root process (R4). Claude Code refuses that
 * as root; `IS_SANDBOX=1` is its own switch for a root process in a sandbox. Any other launch is unchanged.
 */
export function resolveRootClaudeLaunch(input: RootClaudeContext & { requestedMode: string | undefined }): RootClaudeLaunch {
    if (input.uid !== 0) return { kind: 'as-requested' };
    // The person chose sandbox for this root daemon: every launch may later be switched to bypass (a plan approval), so every one carries it.
    if (input.rootClaudeMode === 'sandbox') return { kind: 'sandbox', env: { IS_SANDBOX: '1' } };
    if (!isBypassMode(input.requestedMode)) return { kind: 'as-requested' };
    if (input.rootClaudeMode === 'ask') return { kind: 'ask', permissionMode: 'acceptEdits' };
    return { kind: 'refuse' };
}

const BYPASS_FLAGS = new Set(['--dangerously-skip-permissions', '--allow-dangerously-skip-permissions']);
const PERMISSION_MODE_FLAG = '--permission-mode';
const PERMISSION_MODE_PREFIX = `${PERMISSION_MODE_FLAG}=`;

/** Whether the launch args already name a starting mode, so a root default must not add a second one. */
export function hasPermissionModeArg(args: readonly string[]): boolean {
    return args.some(arg => arg === PERMISSION_MODE_FLAG || arg.startsWith(PERMISSION_MODE_PREFIX));
}

/** What the args ask Claude Code to start in. The bypass flag wins over an explicit mode (claude/utils/permissionMode). */
function requestsBypass(args: readonly string[]): boolean {
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (BYPASS_FLAGS.has(arg)) return true;
        if (arg === PERMISSION_MODE_FLAG && isBypassMode(args[i + 1])) return true;
        if (arg.startsWith(PERMISSION_MODE_PREFIX) && isBypassMode(arg.slice(PERMISSION_MODE_PREFIX.length))) return true;
    }
    return false;
}

/**
 * Claude Code's own screen refuses to skip permission prompts as root and exits before it starts (R4). A session the
 * app started with no mode already carries `--dangerously-skip-permissions` from the daemon's spawn, so on a root
 * process that request is rewritten to the mode this runner's person chose: `sandbox` keeps the skip with
 * `IS_SANDBOX=1`, `ask` accepts edits, and no choice opens in `auto`, which judges each tool itself. A launch that
 * does not ask to skip prompts, and every non-root runner, is unchanged.
 */
export function rootScreenLaunchArgs(
    args: readonly string[],
    context: RootClaudeContext = currentRootClaudeContext(),
): { args: string[]; env: Record<string, string> } {
    if (!requestsBypass(args)) return { args: [...args], env: {} };
    const launch = resolveRootClaudeLaunch({ ...context, requestedMode: 'bypassPermissions' });
    if (launch.kind === 'as-requested') return { args: [...args], env: {} };
    if (launch.kind === 'sandbox') return { args: [...args], env: { ...launch.env } };
    const kept: string[] = [];
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (BYPASS_FLAGS.has(arg)) continue;
        if (arg === PERMISSION_MODE_FLAG && isBypassMode(args[i + 1])) { i++; continue; }
        if (arg.startsWith(PERMISSION_MODE_PREFIX) && isBypassMode(arg.slice(PERMISSION_MODE_PREFIX.length))) continue;
        kept.push(arg);
    }
    const mode = launch.kind === 'ask' ? 'acceptEdits' : 'auto';
    if (!hasPermissionModeArg(kept)) kept.push(PERMISSION_MODE_FLAG, mode);
    return { args: kept, env: {} };
}

/**
 * The mode a root provider's permission gate applies when a turn or an answer switches it to bypass. `ask` must
 * reach the gate too: in bypass it approves every tool itself, whatever mode Claude Code was launched in.
 * Without a choice, a provider that launched in another mode is not switched to running as root unasked.
 */
export function rootClaudeGateMode<M extends string>(mode: M, context: RootClaudeContext = currentRootClaudeContext()): M | 'acceptEdits' | 'default' {
    const launch = resolveRootClaudeLaunch({ ...context, requestedMode: mode });
    const gated = launch.kind === 'ask' ? 'acceptEdits' : launch.kind === 'refuse' ? 'default' : mode;
    if (gated !== mode) logger.debug(`[root-claude-mode] root process: permission mode ${mode} runs as ${gated} (root mode ${context.rootClaudeMode ?? 'unset'})`);
    return gated;
}

/** Said once in a conversation when the root gate runs bypass otherwise: the app keeps showing the mode it sent. */
export const ROOT_CLAUDE_ASK_NOTICE = "This machine's runner runs as root, so Claude edits files on its own and asks in the app before other commands (happy root-mode ask).";
export const ROOT_CLAUDE_UNSET_NOTICE = "This machine's runner runs as root and no Claude mode is chosen, so Claude asks in the app before every tool. Run `happy root-mode ask` or `happy root-mode sandbox` on it to choose.";

export function rootClaudeGateNotice(requested: string, gated: string): string | null {
    if (gated === requested) return null;
    return gated === 'acceptEdits' ? ROOT_CLAUDE_ASK_NOTICE : gated === 'default' ? ROOT_CLAUDE_UNSET_NOTICE : null;
}

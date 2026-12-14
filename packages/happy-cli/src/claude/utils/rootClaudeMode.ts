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
 * The saved mode, or `sandbox` when none is saved and this process already runs with `IS_SANDBOX=1`: Claude Code
 * honored that inherited switch before the setting existed, so such a root daemon keeps running its chats as before.
 */
export function currentRootClaudeMode(env: NodeJS.ProcessEnv = process.env, file?: string): RootClaudeMode | undefined {
    return readRootClaudeMode(file) ?? (env.IS_SANDBOX === '1' ? 'sandbox' : undefined);
}

export interface RootClaudeContext {
    uid: number | undefined;
    rootClaudeMode: RootClaudeMode | undefined;
}

/** This process's uid, and its root mode only when it is root: other processes never read it. */
export function currentRootClaudeContext(): RootClaudeContext {
    const uid = process.getuid?.();
    return { uid, rootClaudeMode: uid === 0 ? currentRootClaudeMode() : undefined };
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
    if (input.uid !== 0 || !isBypassMode(input.requestedMode)) return { kind: 'as-requested' };
    if (input.rootClaudeMode === 'ask') return { kind: 'ask', permissionMode: 'acceptEdits' };
    if (input.rootClaudeMode === 'sandbox') return { kind: 'sandbox', env: { IS_SANDBOX: '1' } };
    return { kind: 'refuse' };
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

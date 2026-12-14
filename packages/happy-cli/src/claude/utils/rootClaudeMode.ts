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

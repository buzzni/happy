import chalk from 'chalk';
import { createInterface } from 'node:readline/promises';
import { readSettings, updateSettings } from '@/persistence';
import { configuration } from '@/configuration';
import type { RootClaudeMode } from '@/claude/utils/rootClaudeMode';

/**
 * `happy root-mode [ask|sandbox|off] [--yes]` (aplus-dev-studio specs/root-daemon-claude-mode R3): how Claude Code
 * runs on a root daemon, chosen after registration. Each Claude launch reads the setting, so no restart is needed.
 */

const MEANINGS = [
    `  ${chalk.bold('ask')}      Claude edits files on its own; approve every other command in the app.`,
    `  ${chalk.bold('sandbox')}  Claude runs every command as root without asking. Only for an isolated machine (a container or VM).`,
    `  ${chalk.bold('off')}      No choice: Claude chats that skip permission prompts are refused on a root daemon.`,
];

export const ROOT_MODE_SANDBOX_WARNING = 'With sandbox, the AI runs every command as root on this machine without asking you. '
    + 'Choose it only if this machine is itself an isolated sandbox (a container or VM).';

export interface RootModeConsole {
    /** A person is at the terminal to answer the sandbox confirmation. */
    isInteractive(): boolean;
    ask(question: string): Promise<string>;
}

const terminal: RootModeConsole = {
    isInteractive: () => Boolean(process.stdin.isTTY && process.stderr.isTTY),
    ask: async (question) => {
        const rl = createInterface({ input: process.stdin, output: process.stderr });
        try { return await rl.question(question); } finally { rl.close(); }
    },
};

export async function handleRootModeCommand(args: string[], io: RootModeConsole = terminal): Promise<void> {
    const confirmed = args.includes('--yes');
    const positional = args.filter(arg => arg !== '--yes');
    const choice = positional[0];
    if (positional.length > 1 || (choice !== undefined && !['ask', 'sandbox', 'off'].includes(choice))) {
        throw new Error(`Unknown argument: ${positional.join(' ')}. Usage: happy root-mode [ask|sandbox|off] [--yes]`);
    }

    if (choice === undefined) {
        const current = (await readSettings({ strict: true })).rootClaudeMode;
        console.log(`Claude on a root daemon: ${current ? chalk.bold(current) : chalk.bold('off') + ' (not set)'}`);
        console.log('');
        for (const line of MEANINGS) console.log(line);
        console.log('');
        console.log(chalk.gray('Change it with: happy root-mode ask|sandbox|off. It applies to the next Claude chat; no daemon restart.'));
        console.log(chalk.gray('A daemon that runs as a regular user needs none of this.'));
        return;
    }

    if (choice === 'sandbox' && !confirmed) {
        if (!io.isInteractive()) {
            throw new Error(`${ROOT_MODE_SANDBOX_WARNING} Re-run with --yes to confirm.`);
        }
        const answer = await io.ask(`${chalk.yellow(ROOT_MODE_SANDBOX_WARNING)}\nType ${chalk.bold('yes')} to continue: `);
        if (answer.trim() !== 'yes') {
            throw new Error('Cancelled. The root mode was not changed.');
        }
    }

    const next: RootClaudeMode | undefined = choice === 'off' ? undefined : choice as RootClaudeMode;
    // Strict: an unreadable settings file must stop the change, not be replaced by defaults (machine id included).
    await updateSettings(current => ({ ...current, rootClaudeMode: next }), { strict: true });
    console.log(next
        ? `Claude on a root daemon: ${chalk.bold(next)}. It applies to the next Claude chat.`
        : 'Claude on a root daemon: off. Claude chats that skip permission prompts are refused on a root daemon.');
    console.log(chalk.gray('A Claude chat already running keeps its mode until it ends.'));
    // A daemon run by another user (or with another HAPPY_HOME_DIR) reads another file.
    console.log(chalk.gray(`Saved in ${configuration.settingsFile}${process.getuid?.() === 0 ? '' : ' (this user is not root: a root daemon reads its own file)'}.`));
}

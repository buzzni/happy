/**
 * Whether a daemon spawn goes into a tmux session or is spawned directly (daemon/run.ts).
 *
 * A tmux launch runs a shell command in another process tree: it carries no extra stdio pipe and no IPC channel to
 * this daemon, so any launch that needs one starts directly. Kept out of run.ts so the choice can be tested.
 */
export function selectTmuxSpawn(input: {
    tmuxAvailable: boolean;
    /** From the spawn profile; `undefined` asks for no tmux, `''` for the current or most recent session. */
    tmuxSessionName: string | undefined;
    /** An owned child holding its own key needs the owner-contact pipe. */
    ownerPipeRequired: boolean;
    /** A context-owned child needs its IPC channel. */
    contextOwned: boolean;
    /** A warm app session's launch capability goes down a private pipe (appWarmTurnGrants.ts `appWarmLaunchPipe`). */
    appWarmLaunch: boolean;
}): { useTmux: boolean; fallbackLog: string | null } {
    if (input.tmuxAvailable && input.tmuxSessionName !== undefined && !input.ownerPipeRequired && !input.contextOwned && !input.appWarmLaunch) {
        return { useTmux: true, fallbackLog: null };
    }
    if (input.tmuxSessionName === undefined) return { useTmux: false, fallbackLog: null };
    return {
        useTmux: false,
        fallbackLog: input.ownerPipeRequired
            ? '[DAEMON RUN] owned child needs the owner-contact pipe, using regular spawning instead of tmux'
            : input.appWarmLaunch
            ? '[DAEMON RUN] warm app session needs its launch capability pipe, using regular spawning instead of tmux'
            : '[DAEMON RUN] tmux session name specified but tmux not available, falling back to regular spawning',
    };
}

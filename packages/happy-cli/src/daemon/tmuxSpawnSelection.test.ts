import { describe, expect, it } from 'vitest';
import { selectTmuxSpawn } from './tmuxSpawnSelection';

const base = { tmuxAvailable: true, tmuxSessionName: 'work', ownerPipeRequired: false, contextOwned: false, appWarmLaunch: false };

describe('selectTmuxSpawn', () => {
    it('uses tmux when it is available and a session (or the current one) is named', () => {
        expect(selectTmuxSpawn(base)).toEqual({ useTmux: true, fallbackLog: null });
        expect(selectTmuxSpawn({ ...base, tmuxSessionName: '' })).toEqual({ useTmux: true, fallbackLog: null });
    });

    it('spawns directly, quietly, when no tmux session is asked for', () => {
        expect(selectTmuxSpawn({ ...base, tmuxSessionName: undefined })).toEqual({ useTmux: false, fallbackLog: null });
    });

    it('spawns directly when tmux is missing or the child needs a pipe or channel tmux cannot carry', () => {
        expect(selectTmuxSpawn({ ...base, tmuxAvailable: false })).toEqual({ useTmux: false, fallbackLog: expect.stringContaining('tmux not available') });
        expect(selectTmuxSpawn({ ...base, ownerPipeRequired: true })).toEqual({ useTmux: false, fallbackLog: expect.stringContaining('owner-contact pipe') });
        expect(selectTmuxSpawn({ ...base, contextOwned: true }).useTmux).toBe(false);
    });

    // Re-review 2026-11-30 #2 — a warm app session's launch capability travels on a private pipe tmux cannot carry;
    // through tmux the child would start without it and refuse to run.
    it('spawns a warm app session directly even where tmux would be used, and says why', () => {
        expect(selectTmuxSpawn({ ...base, appWarmLaunch: true })).toEqual({
            useTmux: false, fallbackLog: expect.stringContaining('launch capability pipe'),
        });
        expect(selectTmuxSpawn({ ...base, tmuxSessionName: '', appWarmLaunch: true }).useTmux).toBe(false);
    });
});

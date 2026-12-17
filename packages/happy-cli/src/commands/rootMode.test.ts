import { beforeEach, describe, expect, it, vi } from 'vitest';
import { handleRootModeCommand, type RootModeConsole } from './rootMode';
import { configuration } from '@/configuration';

const { mockReadSettings, mockUpdateSettings } = vi.hoisted(() => ({
    mockReadSettings: vi.fn(),
    mockUpdateSettings: vi.fn(),
}));

vi.mock('@/persistence', async () => {
    const actual = await vi.importActual<typeof import('@/persistence')>('@/persistence');
    return { ...actual, readSettings: mockReadSettings, updateSettings: mockUpdateSettings };
});

// aplus-dev-studio specs/root-daemon-claude-mode R3.
describe('happy root-mode', () => {
    let saved: Record<string, unknown>;
    const console_ = (interactive: boolean, answer = ''): RootModeConsole & { asked: string[] } => {
        const asked: string[] = [];
        return { asked, isInteractive: () => interactive, ask: async (question) => { asked.push(question); return answer; } };
    };

    beforeEach(() => {
        vi.clearAllMocks();
        saved = { schemaVersion: 2, machineId: 'machine' };
        mockReadSettings.mockImplementation(async () => ({ ...saved }));
        mockUpdateSettings.mockImplementation(async (updater: (current: Record<string, unknown>) => Record<string, unknown>) => {
            saved = updater({ ...saved });
            return saved;
        });
        vi.spyOn(console, 'log').mockImplementation(() => {});
    });

    it('shows the current value and what each choice means', async () => {
        saved.rootClaudeMode = 'ask';
        await handleRootModeCommand([], console_(false));
        const printed = vi.mocked(console.log).mock.calls.map(call => String(call[0])).join('\n');
        expect(printed).toMatch(/root daemon: .*ask/);
        expect(printed).toMatch(/ask.*approve/);
        expect(printed).toMatch(/sandbox.*as root without asking/);
        expect(printed).toMatch(/off/);
        expect(mockUpdateSettings).not.toHaveBeenCalled();
    });

    it('sets ask and clears it with off, keeping the other settings', async () => {
        await handleRootModeCommand(['ask'], console_(false));
        expect(saved).toEqual({ schemaVersion: 2, machineId: 'machine', rootClaudeMode: 'ask' });
        expect(mockUpdateSettings).toHaveBeenLastCalledWith(expect.any(Function), { strict: true });
        await handleRootModeCommand(['off'], console_(false));
        expect(saved.rootClaudeMode).toBeUndefined();
        expect(saved.machineId).toBe('machine');
    });

    it('refuses sandbox without --yes when nobody can confirm it', async () => {
        await expect(handleRootModeCommand(['sandbox'], console_(false))).rejects.toThrow(/--yes/);
        expect(mockUpdateSettings).not.toHaveBeenCalled();
    });

    it('sets sandbox only after the person types yes', async () => {
        const declined = console_(true, 'y');
        await expect(handleRootModeCommand(['sandbox'], declined)).rejects.toThrow(/Cancelled/);
        expect(declined.asked[0]).toMatch(/as root/);
        expect(mockUpdateSettings).not.toHaveBeenCalled();

        await handleRootModeCommand(['sandbox'], console_(true, 'yes'));
        expect(saved.rootClaudeMode).toBe('sandbox');
    });

    it('sets sandbox with --yes without asking', async () => {
        const io = console_(false);
        await handleRootModeCommand(['sandbox', '--yes'], io);
        expect(io.asked).toEqual([]);
        expect(saved.rootClaudeMode).toBe('sandbox');
    });

    // Review 2026-12-14 — the file a daemon of another user reads is not this one; and a running chat keeps its mode.
    it('names the settings file it changed and that a running chat keeps its mode', async () => {
        await handleRootModeCommand(['off'], console_(false));
        const printed = (console.log as unknown as { mock: { calls: unknown[][] } }).mock.calls.flat().join('\n');
        expect(printed).toContain(configuration.settingsFile);
        expect(printed).toContain('A Claude chat already running keeps');
    });

    it('rejects an unknown choice without changing anything', async () => {
        await expect(handleRootModeCommand(['bypass'], console_(true, 'yes'))).rejects.toThrow(/Usage: happy root-mode/);
        expect(mockUpdateSettings).not.toHaveBeenCalled();
    });
});

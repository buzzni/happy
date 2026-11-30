import { beforeEach, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({
    sessions: {} as Record<string, any>, sessionMessages: {} as Record<string, any>, realtimeMode: 'idle',
    getActiveSessions() { return Object.values(this.sessions); },
}));
const calls = vi.hoisted(() => ({ context: vi.fn(), prompt: vi.fn(), focus: vi.fn(), listener: undefined as undefined | ((state: any) => void) }));
vi.mock('@/sync/storage', () => ({ storage: { getState: () => state, subscribe: (listener: any) => { calls.listener = listener; return () => {}; } } }));
vi.mock('../RealtimeSession', () => ({ getVoiceSession: () => ({ sendContextualUpdate: calls.context, sendTextMessage: calls.prompt }), isVoiceSessionStarted: () => true, getCurrentRealtimeSessionId: () => 'ordinary', setCurrentRealtimeSessionId: calls.focus }));
import { voiceHooks } from './voiceHooks';
beforeEach(() => {
    vi.clearAllMocks(); voiceHooks.onVoiceStopped(); state.realtimeMode = 'idle';
    state.sessions = { ordinary: { id: 'ordinary', active: true, piiProtection: false, metadata: { summary: { text: 'ordinary-title' } } }, protected: { id: 'protected', active: true, piiProtection: true, metadata: { summary: { text: 'private-title' } } } };
    state.sessionMessages = { protected: { messages: [{ kind: 'user-text', text: 'private-message' }] } };
});
it('omits protected sessions from directory and every voice notification', () => {
    const prompt = voiceHooks.onVoiceStarted('ordinary');
    expect(prompt).toContain('ordinary-title'); expect(prompt).not.toContain('private-title');
    voiceHooks.onSessionFocus('protected');
    voiceHooks.onMessages('protected', [{ kind: 'user-text', text: 'private-message' } as any]);
    voiceHooks.onPermissionRequested('protected', 'request', 'Bash', { command: 'private-command' });
    voiceHooks.onReady('protected');
    expect(calls.context).not.toHaveBeenCalled(); expect(calls.prompt).not.toHaveBeenCalled(); expect(calls.focus).not.toHaveBeenCalled();
});
it('does not format a missing or protected starting session', () => {
    expect(voiceHooks.onVoiceStarted('protected')).toBe('');
    expect(voiceHooks.onVoiceStarted('missing')).toBe('');
});
it('rechecks queued prompts after authoritative protection changes', () => {
    voiceHooks.onVoiceStarted('ordinary'); state.realtimeMode = 'speaking'; calls.listener?.(state);
    voiceHooks.onPermissionRequested('ordinary', 'request', 'Bash', { command: 'must-not-send' });
    state.sessions.ordinary.piiProtection = true;
    state.realtimeMode = 'idle'; calls.listener?.(state);
    expect(calls.prompt).not.toHaveBeenCalled();
});
it('still delivers ordinary session prompts', () => {
    voiceHooks.onVoiceStarted('ordinary');
    voiceHooks.onPermissionRequested('ordinary', 'request', 'Bash', { command: 'ordinary-command' });
    expect(calls.prompt).toHaveBeenCalledWith(expect.stringContaining('ordinary-command'));
});

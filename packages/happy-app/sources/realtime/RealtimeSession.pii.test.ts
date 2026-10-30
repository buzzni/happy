import { beforeEach, expect, it, vi } from 'vitest';
const fixture = vi.hoisted(() => ({
    state: { sessions: { selected: { piiProtection: true } } as Record<string, any>, settings: {} as Record<string, any>, setRealtimeStatus: vi.fn(), purchases: { entitlements: { pro: true } }, localSettings: {} },
    mic: vi.fn(), credentials: vi.fn(), voiceCredentials: vi.fn(), start: vi.fn(), send: vi.fn(), allow: vi.fn(), deny: vi.fn(),
}));
vi.mock('@/sync/storage', () => ({ storage: { getState: () => fixture.state } }));
vi.mock('@/sync/apiVoice', () => ({ fetchVoiceCredentials: fixture.voiceCredentials }));
vi.mock('@/sync/sync', () => ({ sync: { sendMessage: fixture.send } }));
vi.mock('@/sync/ops', () => ({ sessionAllow: fixture.allow, sessionDeny: fixture.deny }));
vi.mock('@/track', () => ({ trackVoicePermissionResponse: vi.fn() }));
vi.mock('@/modal', () => ({ Modal: { alert: vi.fn() } }));
vi.mock('@/auth/tokenStorage', () => ({ TokenStorage: { getCredentials: fixture.credentials } }));
vi.mock('@/text', () => ({ t: (key: string) => key }));
vi.mock('@/utils/microphonePermissions', () => ({ requestMicrophonePermission: fixture.mic, showMicrophonePermissionDeniedAlert: vi.fn() }));
vi.mock('@/sync/persistence', () => ({ getVoiceMessageCount: () => 0, getVoiceOnboardingPromptLoadCount: () => 0, getVoiceSoftPaywallShownCount: () => 0, incrementVoiceMessageCount: vi.fn(), incrementVoiceOnboardingPromptLoadCount: vi.fn(), incrementVoiceSoftPaywallShown: vi.fn() }));
vi.mock('./voiceSystemPrompt', () => ({ buildVoiceFirstMessage: () => '', buildVoiceSystemPrompt: () => '' }));
vi.mock('./voiceExperiment', () => ({ getVoiceUpsellVariant: () => 'none' }));
import { registerVoiceSession, startRealtimeSession } from './RealtimeSession';
import { realtimeClientTools } from './realtimeClientTools';
beforeEach(() => {
    vi.clearAllMocks(); fixture.state.sessions = { selected: { piiProtection: true, agentState: { requests: { request: {} } } } }; fixture.state.settings = {};
    fixture.mic.mockResolvedValue({ granted: true }); fixture.credentials.mockResolvedValue({ token: 'synthetic' });
    fixture.voiceCredentials.mockResolvedValue({ allowed: true });
    registerVoiceSession({ startSession: fixture.start, endSession: vi.fn(), sendTextMessage: vi.fn(), sendContextualUpdate: vi.fn() } as never);
});
it.each([false, true])('blocks protected voice before any external or microphone action (custom agent=%s)', async custom => {
    if (custom) fixture.state.settings = { voiceBypassToken: true, voiceCustomAgentId: 'synthetic-agent' };
    await expect(startRealtimeSession('selected', () => 'private-text')).resolves.toBeNull();
    expect(fixture.mic).not.toHaveBeenCalled(); expect(fixture.credentials).not.toHaveBeenCalled();
    expect(fixture.voiceCredentials).not.toHaveBeenCalled(); expect(fixture.start).not.toHaveBeenCalled();
});
it('rechecks after the microphone prompt resolves', async () => {
    fixture.state.sessions.selected.piiProtection = false;
    fixture.mic.mockImplementation(async () => { fixture.state.sessions.selected.piiProtection = true; return { granted: true }; });
    await expect(startRealtimeSession('selected', () => 'private-text')).resolves.toBeNull();
    expect(fixture.credentials).not.toHaveBeenCalled(); expect(fixture.start).not.toHaveBeenCalled();
});
it('voice tools cannot message or approve a protected session', async () => {
    expect(await realtimeClientTools.sendMessageToSession({ sessionId: 'selected', message: 'private-text' })).toContain('error');
    expect(await realtimeClientTools.processPermissionRequest({ requestId: 'request', decision: 'allow' })).toContain('error');
    expect(fixture.send).not.toHaveBeenCalled(); expect(fixture.allow).not.toHaveBeenCalled(); expect(fixture.deny).not.toHaveBeenCalled();
});

it('builds custom-agent context after microphone consent, not before it', async () => {
    fixture.state.sessions.selected.piiProtection = false;
    fixture.state.settings = { voiceBypassToken: true, voiceCustomAgentId: 'synthetic-agent' };
    let ready = false;
    fixture.mic.mockImplementation(async () => { ready = true; return { granted: true }; });
    fixture.start.mockResolvedValue('conversation');
    const builder = vi.fn(() => { expect(ready).toBe(true); return 'fresh context'; });
    await expect(startRealtimeSession('selected', builder)).resolves.toBe('conversation');
    expect(builder).toHaveBeenCalledOnce();
    expect(fixture.start).toHaveBeenCalledWith(expect.objectContaining({ initialContext: 'fresh context' }));
});

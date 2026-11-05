import { beforeEach, expect, it, vi } from 'vitest';
const fixture = vi.hoisted(() => ({ sessions: {} as Record<string, any>, emit: vi.fn(), encrypt: vi.fn(), getCredentials: vi.fn() }));
vi.mock('socket.io-client', () => ({ io: vi.fn() }));
vi.mock('react-native', () => ({ AppState: {}, Platform: { OS: 'ios' } }));
vi.mock('expo-constants', () => ({ default: {} }));
vi.mock('@/auth/tokenStorage', () => ({ TokenStorage: { getCredentials: fixture.getCredentials } }));
vi.mock('./encryption/encryption', () => ({ Encryption: class {} }));
vi.mock('./storage', () => ({ storage: { getState: () => ({ sessions: fixture.sessions }) } }));
import { apiSocket } from './apiSocket';
import { canUseSessionOnMobile } from './piiProtection';
beforeEach(() => {
    vi.clearAllMocks(); fixture.sessions = { ordinary: { piiProtection: false }, protected: { piiProtection: true } };
    fixture.encrypt.mockResolvedValue('encrypted'); fixture.emit.mockResolvedValue({ ok: true, result: 'response' });
    Object.assign(apiSocket, { encryption: { getSessionEncryption: () => ({ encryptRaw: fixture.encrypt, decryptRaw: async () => 'ok' }), getMachineEncryption: () => ({ encryptRaw: fixture.encrypt, decryptRaw: async () => 'ok' }) }, socket: { emitWithAck: fixture.emit }, config: { endpoint: 'https://invalid.test' } });
    fixture.getCredentials.mockResolvedValue({ token: 'synthetic' });
});
it('blocks protected and unknown session RPC before encryption, preserving ordinary RPC', async () => {
    await expect(apiSocket.sessionRPC('protected', 'permission', {})).rejects.toThrow('pii-protection-mobile-read-only');
    await expect(apiSocket.sessionRPC('unknown', 'bash', {})).rejects.toThrow('pii-protection-mobile-read-only');
    expect(fixture.encrypt).not.toHaveBeenCalled(); expect(fixture.emit).not.toHaveBeenCalled();
    await expect(apiSocket.sessionRPC('ordinary', 'permission', {})).resolves.toBe('ok');
});
it('rechecks session state after encryption awaits', async () => {
    fixture.encrypt.mockImplementation(async () => { fixture.sessions.ordinary.piiProtection = true; return 'encrypted'; });
    await expect(apiSocket.sessionRPC('ordinary', 'permission', {})).rejects.toThrow(); expect(fixture.emit).not.toHaveBeenCalled();
});
it('blocks protected machine resume and recovery', async () => {
    await expect(apiSocket.machineRPC('machine', 'resume-happy-session', { sessionId: 'protected' })).rejects.toThrow();
    await expect(apiSocket.machineRPC('machine', 'recover-happy-session', { sessionId: 'protected', initialPrompt: 'secret' })).rejects.toThrow();
    expect(fixture.encrypt).not.toHaveBeenCalled(); expect(fixture.emit).not.toHaveBeenCalled();
});
it('blocks queued HTTP message writes at the final transport boundary', async () => {
    Object.assign(apiSocket, { config: { endpoint: 'https://invalid.test/prefix' } });
    const fetcher = vi.fn(); vi.stubGlobal('fetch', fetcher);
    try {
        await expect(apiSocket.request('/v3/sessions/protected/messages', { method: 'POST', body: 'secret' })).rejects.toThrow();
        expect(fetcher).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
});
it('retains legacy ordinary compatibility without accepting an unknown session', () => {
    expect(canUseSessionOnMobile({})).toBe(true); expect(canUseSessionOnMobile(undefined)).toBe(false);
    expect(canUseSessionOnMobile({ piiProtection: 'false' } as never)).toBe(false);
});

it.each(['host-masking', 'isolated', 'future', null])('blocks a non-ordinary authoritative mode without a protection flag (%s)', async piiMode => {
    fixture.sessions.ordinary = { piiMode };
    await expect(apiSocket.sessionRPC('ordinary', 'permission', {})).rejects.toThrow('pii-protection-mobile-read-only');
    expect(fixture.encrypt).not.toHaveBeenCalled(); expect(fixture.emit).not.toHaveBeenCalled();
});

import { beforeEach, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ session: vi.fn(), tokens: vi.fn(), send: vi.fn(), active: vi.fn() }));
vi.mock('@/storage/db', () => ({ db: { session: { findFirst: mocks.session }, accountPushToken: { findMany: mocks.tokens } } }));
vi.mock('./focusTracker', () => ({ isUserActive: mocks.active }));
vi.mock('./pushSend', () => ({ sendPushNotifications: mocks.send }));
vi.mock('@/utils/log', () => ({ log: vi.fn() }));
import { dispatchSessionEventPush } from './pushDispatch';
beforeEach(() => { vi.resetAllMocks(); mocks.session.mockResolvedValue({ piiProtection: true }); mocks.tokens.mockResolvedValue([{ token: 'synthetic-push' }]); mocks.active.mockResolvedValue(false); mocks.send.mockResolvedValue([{ status: 'ok' }]); });
it('replaces protected title, body and arbitrary push data before the push provider', async () => {
    await dispatchSessionEventPush({ userId: 'owner', sessionId: 'session', title: 'private title', body: 'private body', data: { path: '/private', sessionId: 'spoof' } });
    expect(mocks.active).toHaveBeenCalledWith('owner', true);
    expect(mocks.session).toHaveBeenCalledWith({ where: { id: 'session', accountId: 'owner' }, select: { piiProtection: true } });
    expect(mocks.send).toHaveBeenCalledWith([{ to: 'synthetic-push', title: '작업이 끝났어요', body: '작업이 끝났어요', data: { sessionId: 'session' }, sound: 'default', channelId: 'messages' }]);
});
it('does not notify when session protection cannot be verified', async () => {
    for (const result of [null, new Error('unavailable')]) {
        if (result instanceof Error) mocks.session.mockRejectedValueOnce(result); else mocks.session.mockResolvedValueOnce(result);
        await dispatchSessionEventPush({ userId: 'owner', sessionId: 'session', title: 'private', body: 'private' });
    }
    expect(mocks.send).not.toHaveBeenCalled();
});
it('preserves ordinary notification content', async () => {
    mocks.session.mockResolvedValueOnce({ piiProtection: false });
    await dispatchSessionEventPush({ userId: 'owner', sessionId: 'session', title: 'title', body: 'body' });
    expect(mocks.send.mock.calls[0][0][0]).toMatchObject({ title: 'title', body: 'body' });
});

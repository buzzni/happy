import { expect, it, vi } from 'vitest';
import { forkProtectedThread } from './forkProtectedThread';

vi.mock('@/piiGateway/codexHostExecution', () => ({ startCodexHostExecution: vi.fn() }));
vi.mock('./codexAppServerClient', () => ({ CodexAppServerClient: vi.fn() }));
it('copies once through the source execution and confirms cleanup before returning the native id', async () => {
    const { startCodexHostExecution } = await import('@/piiGateway/codexHostExecution');
    const { CodexAppServerClient } = await import('./codexAppServerClient');
    const events: string[] = [];
    const execution = { request: vi.fn(() => ({modelProvider:'fixture'})), close: vi.fn(async () => { events.push('closed'); return true; }) };
    vi.mocked(startCodexHostExecution).mockResolvedValue(execution as never);
    const target = '11111111-1111-4111-8111-111111111111';
    const client = { readThread: vi.fn(async () => ({thread:{id:'22222222-2222-4222-8222-222222222222',cwd:'/work',modelProvider:'fixture'}})), connect: vi.fn(), disconnect: vi.fn(() => events.push('disconnect')),
        forkThread: vi.fn(async () => { events.push('copy'); return { threadId: target }; }) };
    vi.mocked(CodexAppServerClient).mockImplementation(() => client as never);
    const opts = { store: {} as never, sourceProviderId: 'codex:parent', sourceSessionId: 'parent',
        sourceNativeId: '22222222-2222-4222-8222-222222222222', environment: {}, cwd: '/work' };
    expect(await forkProtectedThread(opts)).toBe(target);
    expect(client.forkThread).toHaveBeenCalledExactlyOnceWith({ threadId: opts.sourceNativeId, cwd: '/work', mcpServers: {} });
    expect(startCodexHostExecution).toHaveBeenCalledWith(expect.objectContaining({ providerId: 'codex:parent', sessionId: 'parent',
        nativeForkSource: opts.sourceNativeId, state: { kind: 'resume' } }));
    expect(events).toEqual(['copy', 'disconnect', 'closed']);
    const guard = vi.mocked(startCodexHostExecution).mock.lastCall![0].beforeModelRequest!;
    expect(() => guard()).toThrow('pii-native-copy-only');
    client.forkThread.mockImplementationOnce(async () => {
        try { vi.mocked(startCodexHostExecution).mock.lastCall![0].beforeModelRequest!(); } catch { /* app-server response */ }
        return { threadId: target };
    });
    await expect(forkProtectedThread(opts)).rejects.toThrow('pii-fork-unavailable');
    execution.close.mockResolvedValue(false);
    await expect(forkProtectedThread(opts)).rejects.toThrow('pii-fork-unavailable');
    execution.close.mockResolvedValue(true);
    client.forkThread.mockResolvedValue({ threadId: opts.sourceNativeId });
    await expect(forkProtectedThread(opts)).rejects.toThrow('pii-fork-unavailable');
    client.forkThread.mockResolvedValue({threadId:target});client.forkThread.mockClear();
    client.readThread.mockResolvedValueOnce({thread:{id:opts.sourceNativeId,cwd:'/another-project',modelProvider:'fixture'}});
    await expect(forkProtectedThread(opts)).rejects.toThrow('pii-fork-unavailable');
    expect(client.forkThread).not.toHaveBeenCalled();
    client.readThread.mockResolvedValueOnce({thread:{id:opts.sourceNativeId,cwd:'/work',modelProvider:'other-provider'}});
    await expect(forkProtectedThread(opts)).rejects.toThrow('pii-fork-unavailable');
    expect(client.forkThread).not.toHaveBeenCalled();
    client.connect.mockRejectedValueOnce(new Error('private details'));
    await expect(forkProtectedThread(opts)).rejects.toThrow('pii-fork-unavailable');
});

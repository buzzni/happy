import { describe, expect, it, vi } from 'vitest';
import { CodexPermissionHandler } from '../utils/permissionHandler';

vi.mock('@/ui/logger', () => ({ logger: { debug: vi.fn() } }));

function createSessionMock() {
    let state: Record<string, any> = {};
    return {
        rpcHandlerManager: { registerHandler: vi.fn() },
        updateAgentState: vi.fn((updater: (currentState: Record<string, any>) => Record<string, any>) => { state = updater(state); return state; }),
        get state() { return state; },
    };
}

// Saycode Desktop specs/terminal-native-agent T12: a native terminal screen sees a prompt only once the policy asks a
// person, answers through the app's own path, and is told when the prompt leaves by any other path.
describe('CodexPermissionHandler terminal observer', () => {
    it('tellsTheScreenWhenAPersonIsAskedAndTakesItsAnswerThroughTheAppPath', async () => {
        const session = createSessionMock();
        const handler = new CodexPermissionHandler(session as any);
        const observer = { raised: vi.fn(), settled: vi.fn() };
        handler.setTerminalObserver(observer);
        const pending = handler.handleToolCall('call-1', 'Bash', { command: 'rm -rf build' });
        expect(observer.raised).toHaveBeenCalledWith('call-1');
        expect(handler.answerPermission({ id: 'call-1', approved: true, decision: 'approved' } as any)).toEqual({ applied: true });
        await expect(pending).resolves.toEqual({ decision: 'approved' });
        expect(observer.settled).toHaveBeenCalledWith('call-1');
        expect(session.state.completedRequests['call-1']).toMatchObject({ status: 'approved', resolution: 'answered' });
    });

    it('ignoresALaterAnswerOnceTheAppAnsweredFirst', async () => {
        const session = createSessionMock();
        const handler = new CodexPermissionHandler(session as any);
        handler.setTerminalObserver({ raised: vi.fn(), settled: vi.fn() });
        const pending = handler.handleToolCall('call-2', 'Bash', {});
        const permission = session.rpcHandlerManager.registerHandler.mock.calls.find(([name]) => name === 'permission')![1];
        await permission({ id: 'call-2', approved: false, decision: 'denied' });
        expect(handler.answerPermission({ id: 'call-2', approved: true, decision: 'approved' } as any)).not.toEqual({ applied: true });
        await expect(pending).resolves.toEqual({ decision: 'denied' });
    });

    it('neverShowsTheScreenACallThePolicyAutoApproves', async () => {
        const handler = new CodexPermissionHandler(createSessionMock() as any);
        const observer = { raised: vi.fn(), settled: vi.fn() };
        handler.setTerminalObserver(observer);
        await expect(handler.handleToolCall('auto', 'change_title', {})).resolves.toEqual({ decision: 'approved' });
        expect(observer.raised).not.toHaveBeenCalled();
    });

    it('tellsTheScreenWhenTheTurnIsAbortedWhileItWaits', async () => {
        const handler = new CodexPermissionHandler(createSessionMock() as any);
        const observer = { raised: vi.fn(), settled: vi.fn() };
        handler.setTerminalObserver(observer);
        const pending = handler.handleToolCall('call-3', 'Bash', {});
        handler.abortAll();
        await pending;
        expect(observer.settled).toHaveBeenCalledWith('call-3');
    });
});

/**
 * Saycode Desktop specs/terminal-native-agent — `scode codex` opens the native Codex screen before anything is
 * written, as `scode` does for Claude Code. The screen attaches to a Codex thread, so a conversation started for it
 * opens one ahead of its first turn, in the mode a message written on that screen runs in.
 *
 * Drives the real runner, as runCodex.channelClear.test.ts does: only what would reach the network, a process or the
 * provider is faked.
 */
import type { ExecSyncOptions } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { logger } from '@/ui/logger';
import { TERMINAL_ATTACH_ENV } from '@/daemon/terminalAttachSpawn';

vi.mock('@/utils/broadKillShims', () => ({ installBroadKillShims: vi.fn() }));
vi.mock('node:child_process', async (importOriginal) => {
    const original = await importOriginal<typeof import('node:child_process')>();
    const execSync = ((command: string, options?: ExecSyncOptions) => {
        if (command === 'codex --version') return 'codex-cli 0.172.0';
        return original.execSync(command, options);
    }) as typeof original.execSync;
    return { ...original, execSync };
});
vi.mock('@/ui/logger', () => ({
    logger: { debug: vi.fn(), debugLargeJson: vi.fn(), info: vi.fn(), infoDeveloper: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('@/daemon/controlClient', () => ({ notifyDaemonSessionStarted: vi.fn(async () => {}), consumeLocalCodexSkillPermit: vi.fn(async () => false) }));
vi.mock('@/daemon/run', () => ({ initialMachineMetadata: {} }));
vi.mock('./codexSelfUpdate', async (importOriginal) => ({
    ...await importOriginal<typeof import('./codexSelfUpdate')>(),
    createCodexSelfUpdater: () => ({ runningVersion: Promise.resolve(null), update: vi.fn(), markRunning: vi.fn() }),
}));
const recalls: { threadId: string; resumed: boolean }[] = [];
vi.mock('@/memory/codexRecallHost', async (importOriginal) => ({
    ...await importOriginal<typeof import('@/memory/codexRecallHost')>(),
    prepareCodexRecallHost: vi.fn(async () => ({
        recall: vi.fn(async (input: { threadId: string; resumed: boolean }) => {
            recalls.push({ threadId: input.threadId, resumed: input.resumed });
            return { reason: 'empty', context: '' };
        }),
        markSubmitted: vi.fn(),
    })),
}));
vi.mock('@/persistence', async (importOriginal) => ({
    ...await importOriginal<typeof import('@/persistence')>(),
    readSettings: vi.fn(async () => ({ machineId: 'machine-test' })),
}));
vi.mock('@/claude/utils/startHappyServer', () => ({
    startHappyServer: vi.fn(async () => ({ url: 'http://127.0.0.1:1/', toolNames: [], stop: vi.fn(async () => {}) })),
}));

/** The real queue, with the instance the runner built handed back to the test. */
const queues: InstanceType<typeof import('@/utils/MessageQueue2').MessageQueue2>[] = [];
vi.mock('@/utils/MessageQueue2', async (importOriginal) => {
    const original = await importOriginal<typeof import('@/utils/MessageQueue2')>();
    class Recorded<T> extends original.MessageQueue2<T> {
        constructor(...args: ConstructorParameters<typeof original.MessageQueue2<T>>) {
            super(...args);
            queues.push(this as never);
        }
    }
    return { ...original, MessageQueue2: Recorded };
});

/** The attach endpoint the runner opens for the screen, and the screen's own way in. */
type ScreenInput = { submitTurn(text: string): Promise<void>; screenAttached(attached: boolean): void };
const screen: { input: ScreenInput | null; openedOn: string[] } = { input: null, openedOn: [] };
vi.mock('./terminalAttach/runnerAttach', () => ({
    createRunnerTerminalAttach: (input: ScreenInput) => {
        screen.input = input;
        return { ensureStarted: (threadId: string) => { screen.openedOn.push(threadId); }, noteTurnInput: vi.fn(), close: vi.fn(async () => {}) };
    },
}));

const clientLog: string[] = [];
const turnsSent: string[] = [];
let threadId: string | null = null;
let failOpen = false;
const commitPending = vi.fn(() => true);

vi.mock('@/codex/codexAppServerClient', () => ({
    CodexAppServerClient: class {
        enableUsageAccountObservation = vi.fn();
        proxyUsageForResponse = () => null;
        setCuaShadow = () => {};
        setEventHandler = vi.fn();
        setApprovalHandler = vi.fn();
        setIntegrationNoticeHandler = vi.fn();
        setUserInputHandler = vi.fn();
        authRecoverySource = 'cli-login';
        enableLocalSkillProviderCheck = vi.fn();
        hasPersonalSkillLogin = async () => true;
        isConnected = true;
        supportsGoalActions = () => false;
        get threadId() { return threadId; }
        hasActiveThread = () => threadId !== null;
        threadContext = () => 'thread-context';
        readThread = vi.fn(async () => ({ thread: { id: threadId, turns: [] } }));
        async connect() {}
        async listSkills() { return undefined; }
        async resumeThread() { clientLog.push('resumeThread'); return { threadId, model: 'test-model' }; }
        async startThread(opts: { developerInstructions?: string }) {
            if (opts.developerInstructions?.includes('새 지시')) clientLog.push('new-profile');
            if (failOpen) { failOpen = false; throw new Error('pre-open failed'); }
            threadId = 'thread-opened';
            clientLog.push('startThread');
            return { threadId, model: 'test-model' };
        }
        clearThreadState = () => { threadId = null; };
        async sendTurnAndWait(input: unknown, options?: { beforeDispatch?: () => void; onDispatched?: () => void; onCompletionObservationSettled?: () => void }) {
            try {
                clientLog.push('beforeDispatch:' + (sessionMetadata.codexThreadId ?? 'unpublished'));
                options?.beforeDispatch?.();
                options?.onDispatched?.();
                turnsSent.push(typeof input === 'object' && input !== null && 'text' in input ? String((input as { text: unknown }).text) : String(input));
                clientLog.push('sendTurnAndWait');
                return { ok: true };
            } finally { options?.onCompletionObservationSettled?.(); }
        }
        abortPreparedTurn = vi.fn();
        abortTurnWithFallback = vi.fn(async () => {});
        interruptTurn = vi.fn(async () => {});
        prepareProtectedTurn = vi.fn(() => ({ release: vi.fn() }));
        endInputAndAwaitExit = vi.fn(async () => {});
        reconnectAndResumeThread = vi.fn(async () => true);
        setGoal = vi.fn(() => ({ goal: null }));
        clearGoal = vi.fn();
        disconnect = vi.fn(async () => {});
        dispose = vi.fn(async () => {});
    },
}));

let sessionMetadata: Record<string, unknown> = {};
let lastStub: ReturnType<typeof sessionStub> | null = null;

function sessionStub() {
    return {
        configureInputQueue: vi.fn(), setInputSteerAvailable: vi.fn(), setPendingInputEvidence: vi.fn(),
        queueInput: vi.fn(() => ({ ref: { kind: 'unidentified', runtimeInputId: 'test-input' } })),
        inputEvidence: { attempt: vi.fn(() => ({ settle: vi.fn() })), commitPending, cancelPendingDispatch: vi.fn(), cancelContinuation: vi.fn(), continuePending: vi.fn(), takeContinuation: vi.fn() },
        sessionId: 'sess-1',
        runtimeId: 'runtime-test',
        awaitMessageAck: vi.fn(async () => ({ ok: true })),
        sendSessionEvent: vi.fn(),
        sendSessionProtocolMessage: vi.fn(),
        sendStreamDelta: vi.fn(),
        sendProviderUsageEvent: vi.fn(),
        uploadLocalImageAttachmentEnvelope: vi.fn(),
        updateMetadata: vi.fn((fn: (m: Record<string, unknown>) => Record<string, unknown>) => { sessionMetadata = fn(sessionMetadata); }),
        getMetadata: vi.fn(() => sessionMetadata),
        updateAgentState: vi.fn(),
        onUserMessage: vi.fn(),
        onFileEvent: vi.fn(),
        on: vi.fn(),
        hasTitle: vi.fn(() => true),
        skipExistingMessages: vi.fn(),
        capRuntimeProcessedSeq: vi.fn(),
        suppressNextArchiveSignal: vi.fn(),
        trackAttachmentDownload: vi.fn(),
        drainAttachmentsForUserMessage: vi.fn(async () => []),
        rpcHandlerManager: { registerHandler: vi.fn() },
        keepAlive: vi.fn(),
        setTerminalScreenAttached: vi.fn(),
        sendSessionDeath: vi.fn(),
        flush: vi.fn(async () => {}),
        close: vi.fn(async () => {}),
    };
}

describe('a Codex conversation started for the native screen (specs/terminal-native-agent)', () => {
    beforeEach(() => {
        queues.length = 0; clientLog.length = 0; turnsSent.length = 0; recalls.length = 0;
        screen.input = null; screen.openedOn = [];
        threadId = null;
        sessionMetadata = { path: '/workspace/project' };
        vi.mocked(logger.warn).mockClear();
        for (const key of Object.keys(process.env)) {
            if (key.startsWith('HAPPY_RECONNECT_') || key.startsWith('HAPPY_FORK') || key.startsWith('HAPPY_INITIAL_')) delete process.env[key];
        }
    });
    afterEach(() => { vi.unstubAllEnvs(); });

    /** Runs the runner with `scenario` alongside it; the input closes when the scenario ends, however it ends. */
    async function run(scenario: () => Promise<void>, opts: { resumeThreadId?: string } = {}) {
        const { runCodex } = await import('@/codex/runCodex');
        const { ApiClient } = await import('@/api/api');
        const stub = sessionStub();
        const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue('/workspace/project');
        const createSpy = vi.spyOn(ApiClient, 'create').mockResolvedValue({
            getOrCreateMachine: vi.fn(async () => ({ id: 'machine-test' })),
            getOrCreateSession: vi.fn(async () => ({
                id: 'sess-1', seq: 0, encryptionKey: new Uint8Array(32).fill(7),
                encryptionVariant: 'dataKey', metadata: sessionMetadata, metadataVersion: 0,
                agentState: null, agentStateVersion: 0,
            })),
            sessionSyncClient: vi.fn(() => stub),
            push: vi.fn(() => ({ sendToAllDevices: vi.fn() })),
        } as never);
        const signals = ['SIGTERM', 'SIGINT'] as const;
        const initialSignalListeners = signals.map(signal => new Set(process.listeners(signal)));
        const watcher = (async () => {
            await vi.waitFor(() => expect(queues[0]).toBeDefined(), { timeout: 30_000 });
            try { await scenario(); } finally { queues[0]!.close(); }
        })();
        try {
            await runCodex({ ...opts, principal: { kind: 'account', credentials: { token: 't', secret: new Uint8Array(32) } as never } });
        } finally {
            createSpy.mockRestore();
            cwdSpy.mockRestore();
            signals.forEach((signal, index) => {
                for (const listener of process.listeners(signal)) {
                    if (!initialSignalListeners[index].has(listener)) process.removeListener(signal, listener as NodeJS.SignalsListener);
                }
            });
        }
        await watcher;
        lastStub = stub;
        expect(vi.mocked(logger.warn).mock.calls.filter(([message]) => message === 'Error in codex session:')
            .map(([, error]) => error instanceof Error ? error.stack : error)).toEqual([]);
    }

    const threadCalls = () => clientLog.filter(entry => entry === 'startThread' || entry === 'resumeThread' || entry === 'sendTurnAndWait');

    it('opensTheConversationForTheScreenBeforeAnythingIsWrittenAndRunsTheFirstMessageOnIt', async () => {
        vi.stubEnv(TERMINAL_ATTACH_ENV, '1');
        await run(async () => {
            await vi.waitFor(() => expect(screen.openedOn).toEqual(['thread-opened']), { timeout: 30_000 });
            expect(threadCalls()).toEqual(['startThread']);
            // Codex keeps no rollout before a turn, so nothing may resume this thread yet: it is not named on the session.
            expect(sessionMetadata.codexThreadId).toBeUndefined();
            expect(sessionMetadata.runtimeCapabilities ?? {}).not.toMatchObject({ sessionPrompt: 'v1' });
            await screen.input!.submitTurn('화면에서 쓴 첫 메시지');
        });
        expect(threadCalls()).toEqual(['startThread', 'sendTurnAndWait']);
        expect(turnsSent[0]).toContain('화면에서 쓴 첫 메시지');
        expect(sessionMetadata.codexThreadId).toBe('thread-opened');
        expect(sessionMetadata.runtimeCapabilities).toMatchObject({ sessionPrompt: 'v1' });
        // The first turn on it is still the conversation's start for memory recall.
        expect(recalls).toEqual([{ threadId: 'thread-opened', resumed: false }]);
    }, 60_000);

    it('advertises profiles after first dispatch even when opening ahead failed', async () => {
        vi.stubEnv(TERMINAL_ATTACH_ENV, '1');
        failOpen = true;
        await run(async () => {
            await vi.waitFor(() => expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('not opened ahead'), expect.any(Error)));
            queues[0]!.pushIsolated('다시 시작', { permissionMode: 'default' } as never);
        });
        expect(turnsSent[0]).toContain('다시 시작');
        expect(sessionMetadata.runtimeCapabilities).toMatchObject({ sessionPrompt: 'v1' });
    }, 60_000);

    it('runsTheFirstTurnOnTheOpenedConversationWhenTheAppSendsOtherStandingInstructionsAndAppliesThemOnTheNext', async () => {
        vi.stubEnv(TERMINAL_ATTACH_ENV, '1');
        await run(async () => {
            await vi.waitFor(() => expect(screen.openedOn).toEqual(['thread-opened']), { timeout: 30_000 });
            const appMode = { permissionMode: 'default', saycodeSystemPromptEnabled: true, appendSystemPrompt: '앱이 보낸 상시 지침' };
            queues[0]!.pushIsolated('앱에서 보낸 첫 메시지', appMode as never);
            queues[0]!.pushIsolated('앱에서 보낸 두 번째 메시지', appMode as never);
        });
        expect(threadCalls()).toEqual(['startThread', 'sendTurnAndWait', 'resumeThread', 'sendTurnAndWait']);
    }, 60_000);

    it('opensAResumedConversationForTheScreenOnItsOwnThread', async () => {
        vi.stubEnv(TERMINAL_ATTACH_ENV, '1');
        threadId = 'thread-before';
        await run(async () => {
            await vi.waitFor(() => expect(screen.openedOn).toEqual(['thread-before']), { timeout: 30_000 });
        }, { resumeThreadId: 'thread-before' });
        expect(threadCalls()).toEqual(['resumeThread']);
    }, 60_000);

    // The session stays in remote mode for the screen; the daemon keeps it while a person is at the screen.
    it('tellsTheSessionWhetherAScreenIsAttached', async () => {
        vi.stubEnv(TERMINAL_ATTACH_ENV, '1');
        await run(async () => {
            await vi.waitFor(() => expect(screen.openedOn).toEqual(['thread-opened']), { timeout: 30_000 });
            screen.input!.screenAttached(true);
            screen.input!.screenAttached(false);
        });
        expect(lastStub!.setTerminalScreenAttached.mock.calls).toEqual([[true], [false]]);
    }, 60_000);

    it('announces a new ordinary thread only after its first message is dispatched', async () => {
        await run(async () => {
            queues[0]!.pushIsolated('첫 요청', { permissionMode: 'default' } as never);
        });
        expect(clientLog).toContain('beforeDispatch:unpublished');
        expect(sessionMetadata.codexThreadId).toBe('thread-opened');
    }, 60_000);

    it.each([false, true])('discards a cancelled unstarted thread before the next ordinary profile (native fallback %s)', async (native) => {
        if (native) {
            vi.stubEnv(TERMINAL_ATTACH_ENV, '1');
            failOpen = true;
        }
        commitPending.mockReturnValueOnce(false);
        await run(async () => {
            for (const profile of ['이전 지시', '새 지시']) {
                queues[0]!.pushIsolated(profile + ' 요청', {
                    permissionMode: 'default', sessionPrompt: true, saycodeSystemPromptEnabled: true, appendSystemPrompt: profile,
                } as never);
            }
        });
        expect(threadCalls()).toEqual(['startThread', 'startThread', 'sendTurnAndWait']);
        expect(clientLog).toContain('new-profile');
        expect(turnsSent).toEqual(['새 지시 요청']);
    }, 60_000);

    it('opensNothingAheadForAConversationNoScreenAttachesTo', async () => {
        await run(async () => {});
        expect(threadCalls()).toEqual([]);
        expect(screen.input).toBeNull();
    }, 60_000);
});

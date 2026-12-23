import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PendingAttachment } from '@/utils/MessageQueue2';

const fixture = vi.hoisted(() => ({
    readProjectLesson: undefined as undefined | ((id: string) => Promise<unknown>),
    instructions: undefined as undefined | (() => string | undefined),
    submit: null as null | ((input: { token: string; proposal: unknown }) => { accepted: boolean }),
    aborted: false,
    token: '',
    requestIds: undefined as string[] | undefined,
    channelRequestId: undefined as string | undefined,
    steerText: '',
    emit: null as null | ((event: unknown) => void),
    closeQueue: null as null | (() => void),
    onSend: null as null | (() => Promise<void>),
    onSteer: null as null | (() => Promise<void>),
    onMcpRecovery: null as null | (() => Promise<void>),
    nextBatch: null as null | { message: string; attachments: PendingAttachment[] },
    proposal: { name: 'Verified recovery' },
    statusProbeFails: false,
    authBlocked: null as null | 'limit-reached' | 'recovers',
    send: vi.fn(),
    startThread: vi.fn(),
    injectItems: vi.fn(),
    readThread: vi.fn(async (_options?: { threadId: string; includeTurns: boolean }) => ({ thread: { id: 'thread', path: '/tmp/native-rollout.jsonl' } })),
    completedThread: null as { id: string; path: string } | null,
    completedTurnId: 'native-completed-turn',
    session: {
        suppressNextArchiveSignal: vi.fn(), skipExistingMessages: vi.fn(), capRuntimeProcessedSeq: vi.fn(), configureInputQueue: vi.fn(), setInputSteerAvailable: vi.fn(), setPendingInputEvidence: vi.fn(),
        queueInput: vi.fn(() => ({ ref: { kind: 'unidentified', runtimeInputId: 'test-input' } })),
        inputEvidence: { commitPending: vi.fn(() => true), unmappedFinalEvidence: vi.fn(), attempt: vi.fn(() => ({ settle: vi.fn() })), cancelContinuation: vi.fn(), cancelPendingDispatch: vi.fn(), continuePending: vi.fn(), takeContinuation: vi.fn() },
        resolveSessionPrompt: async (): Promise<string | null> => '프로젝트 지시',
        sessionId: 'lesson-session', getMetadata: () => ({ path: '/tmp/lesson-test' }),
        drainAttachmentsForUserMessage: vi.fn(async () => []),
        onUserMessage: vi.fn(), onFileEvent: vi.fn(), on: vi.fn(), hasTitle: () => true,
        sendSessionEvent: vi.fn(), sendSessionProtocolMessage: vi.fn(), sendSessionMessage: vi.fn(),
        sendTurnLatency: vi.fn(),
        sendStreamDelta: vi.fn(),
        updateMetadata: vi.fn(), updateAgentState: vi.fn(), keepAlive: vi.fn(),
        sendSessionDeath: vi.fn(), flush: vi.fn(async () => {}), close: vi.fn(async () => {}),
        rpcHandlerManager: { registerHandler: vi.fn() },
    },
}));
vi.mock('node:child_process', async (original) => ({ ...await original<typeof import('node:child_process')>(), execSync: vi.fn(() => 'codex 0.140.0') }));
vi.mock('@/utils/MessageQueue2', async (original) => {
    const actual = await original<typeof import('@/utils/MessageQueue2')>();
    return { ...actual, MessageQueue2: class<T> extends actual.MessageQueue2<T> {
        constructor(hash: (mode: T) => string) { super(hash); fixture.closeQueue = () => this.close(); }
        async waitForMessagesAndGetAsString(signal?: AbortSignal) {
            const batch = await super.waitForMessagesAndGetAsString(signal);
            const nextBatch = fixture.nextBatch;
            fixture.nextBatch = null;
            return batch ? { ...batch, ...nextBatch,
                ...(fixture.requestIds ? { requestIds: fixture.requestIds } : {}),
                ...(fixture.channelRequestId ? { channelRequestId: fixture.channelRequestId } : {}),
            } : batch;
        }
    } };
});
vi.mock('@/codex/codexAuthRecovery', async (original) => {
    const actual = await original<typeof import('@/codex/codexAuthRecovery')>();
    return { ...actual, CodexAuthRecovery: class extends actual.CodexAuthRecovery {
        status = () => fixture.authBlocked ? { ...super.status(), state: 'failed' as const } : super.status();
        prepareTurn = async () => {
            if (fixture.authBlocked === 'recovers') { fixture.authBlocked = null; return; }
            if (fixture.authBlocked) throw new actual.CodexAuthRecoveryError(fixture.authBlocked);
            return super.prepareTurn();
        };
    } };
});
vi.mock('@/utils/broadKillShims', () => ({ installBroadKillShims: vi.fn() }));
vi.mock('@/persistence', async (original) => ({ ...await original<typeof import('@/persistence')>(), readSettings: vi.fn(async () => ({ machineId: 'machine' })) }));
vi.mock('@/api/api', () => ({ ApiClient: { create: vi.fn(async () => ({ getOrCreateMachine: vi.fn(), getOrCreateSession: vi.fn(async () => ({ id: 'lesson-session' })) })) } }));
vi.mock('@/utils/setupOfflineReconnection', () => ({ setupOfflineReconnection: () => ({ session: fixture.session }) }));
vi.mock('@/daemon/run', () => ({ initialMachineMetadata: {} }));
vi.mock('@/daemon/controlClient', () => ({ notifyDaemonSessionStarted: vi.fn(async () => ({})) }));
vi.mock('@/checkpoint/checkpointSessionComposition', () => ({ createCheckpointSessionComposition: vi.fn(async () => ({})) }));
vi.mock('@/codex/codexSkills', () => ({ discoverCodexSkillCommands: vi.fn(async () => []) }));
vi.mock('@/aplus/fetchAplusMcpServers', async (original) => ({ ...await original<typeof import('@/aplus/fetchAplusMcpServers')>(), fetchAplusMcpConfigSnapshot: vi.fn(async () => null) }));
vi.mock('@/codex/codexMcpConfigSynchronizer', () => ({ CodexMcpConfigSynchronizer: class { mcpServers = {}; aplusServers = {}; sync = async () => ({ mcpServers: this.mcpServers }); } }));
vi.mock('@/codex/codexMcpRuntimeRecovery', () => ({ CodexMcpRuntimeRecovery: class {
    recoverBeforeTurn = async () => { await fixture.onMcpRecovery?.(); return { status: 'ready' }; };
    readStatuses = async () => {
        if (fixture.statusProbeFails) throw new Error('app-server status probe failed');
        return [];
    };
} }));
vi.mock('@/claude/utils/startHappyServer', () => ({ startHappyServer: vi.fn(async (_session, options) => {
    fixture.readProjectLesson = options.readProjectLesson;
    fixture.submit = options.proposeLesson;
    fixture.instructions = options.lessonInstructions;
    return { url: 'http://127.0.0.1:1', toolNames: ['propose_lesson'], stop: vi.fn() };
}) }));
vi.mock('@/ui/logger', () => ({ logger: { debug: vi.fn(), debugLargeJson: vi.fn(), info: vi.fn(), infoDeveloper: vi.fn(), warn: vi.fn() } }));
vi.mock('@/codex/codexAppServerClient', () => ({ CodexAppServerClient: class {
    enableUsageAccountObservation = vi.fn();
    proxyUsageForResponse = () => null;
    setCuaShadow = () => {};
    threadId: string | null = null;
    connect = async () => {};
    disconnect = async () => {};
    steerTurn = async (text: string) => { fixture.steerText = text; await fixture.onSteer?.(); };
    setApprovalHandler = vi.fn();
    setIntegrationNoticeHandler = vi.fn();
    setUserInputHandler = vi.fn();
    setEventHandler = (handler: (event: unknown) => void) => { fixture.emit = handler; };
    supportsGoalActions = () => false;
    hasActiveThread = () => Boolean(this.threadId);
    threadContext = () => 'thread-context';
    clearThreadState = () => { this.threadId = null; };
    injectItems = fixture.injectItems;
    resumeThread = async () => { this.threadId = 'thread'; return { threadId: 'thread', model: 'test' }; };
    startThread = async (options: unknown) => { fixture.startThread(options); this.threadId = 'thread'; return { threadId: 'thread', model: 'test' }; };
    readThread = (options: { threadId: string; includeTurns: boolean }) => fixture.readThread(options);
    abortPreparedTurn = vi.fn();
    abortTurnWithFallback = async () => ({ forcedRestart: false });
    sendTurnAndWait = async (prompt: string, options: unknown) => {
        (options as { beforeDispatch?: () => void }).beforeDispatch?.();
        fixture.send(prompt, options);
        (options as { onDispatched?: () => void }).onDispatched?.();
        fixture.token = (fixture.instructions?.() ?? prompt).match(/token="([^"]+)"/)![1];
        expect(fixture.submit?.({ token: fixture.token, proposal: fixture.proposal })).toEqual({ accepted: true });
        (options as { onSubmitted?: () => void })?.onSubmitted?.();
        await fixture.onSend?.();
        if (!fixture.aborted) (options as { onCompleted?: (turnId: string, thread: { id: string; path: string } | null) => void })?.onCompleted?.(fixture.completedTurnId, fixture.completedThread);
        (options as { onCompletionObservationSettled?: () => void })?.onCompletionObservationSettled?.();
        return { aborted: fixture.aborted };
    };
} }));

const signalListeners = new Map<'SIGINT' | 'SIGTERM', Set<(...args: any[]) => void>>();
beforeEach(() => {
    for (const signal of ['SIGINT', 'SIGTERM'] as const) signalListeners.set(signal, new Set(process.listeners(signal)));
});
afterEach(() => {
    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
        for (const listener of process.listeners(signal)) {
            if (!signalListeners.get(signal)?.has(listener)) process.removeListener(signal, listener);
        }
    }
    fixture.readThread.mockReset().mockResolvedValue({ thread: { id: 'thread', path: '/tmp/native-rollout.jsonl' } });
    fixture.completedTurnId = 'native-completed-turn';
    fixture.requestIds = undefined; fixture.channelRequestId = undefined; vi.unstubAllEnvs(); vi.restoreAllMocks(); vi.clearAllMocks(); fixture.submit = null; fixture.onSend = null; fixture.onSteer = null; fixture.onMcpRecovery = null; fixture.nextBatch = null; fixture.steerText = ''; fixture.statusProbeFails = false; fixture.authBlocked = null; fixture.completedThread = null; fixture.session.sendTurnLatency.mockReset(); });

// specs/checkpoint-local-history — Codex keeps its process across turns and records the folder
// before dispatch and after the turn, including a turn the provider failed.
describe('Codex local history wiring', () => {
    it.each([[false, false], [true, false], [false, true]])('connects an API input trace to preparation and terminal without changing dispatch (observerFails=%s, steer=%s)', async (observerFails, steer) => {
        for (const key of Object.keys(process.env)) {
            if (/^(HAPPY_RECONNECT_|HAPPY_INITIAL_|HAPPY_FORK|HAPPY_MANAGED_|SAYCODE_PROVIDER_|HAPPY_AUTOMATION_)/.test(key)) vi.stubEnv(key, undefined);
        }
        fixture.aborted = false;
        vi.stubEnv('HAPPY_INITIAL_PROMPT', 'Initial request');
        if (observerFails) fixture.session.sendTurnLatency.mockImplementation(() => { throw new Error('diagnostic failed'); });
        fixture.onSend = async () => {
            if (fixture.send.mock.calls.length === 1) {
                expect(fixture.session.sendTurnLatency).not.toHaveBeenCalled();
                await fixture.session.onUserMessage.mock.calls[0][0]({
                    role: 'user', content: { type: 'text', text: 'Traced input' },
                    meta: { latencyTrace: { version: 1, id: 'f4197a29-55c5-4e65-a5c1-fbdc18e7babe' } },
                });
            } else {
                if (steer) {
                    const handler = fixture.session.rpcHandlerManager.registerHandler.mock.calls.find(([name]) => name === 'steer')![1] as (input: unknown) => Promise<unknown>;
                    await handler({ text: 'Keep the answer short' });
                }
                try { fixture.emit?.({ type: 'agent_message_delta', item_id: 'item', index: 0, offset: 0, delta: 'OK' }); }
                finally { fixture.closeQueue?.(); }
            }
        };
        const review = { prepareReviewTurn: vi.fn(async () => ({ revision: 9 })), reviewFinishedTurn: vi.fn(async () => 'reviewed' as const) };
        const { runCodex } = await import('./runCodex');
        await runCodex({ principal: { kind: 'account', credentials: { token: 'test-token' } as never },
            noSandbox: true, lessons: { turn: null, review, sessionKind: 'foreground' } });
        expect(fixture.send).toHaveBeenCalledTimes(2);
        const frames = fixture.session.sendTurnLatency.mock.calls.map(([frame]) => frame);
        expect(frames).toContainEqual(expect.objectContaining({ type: 'turn-latency-progress', phase: 'preparing' }));
        expect(frames).toContainEqual(expect.objectContaining({ type: 'turn-latency-progress', phase: 'completed' }));
        expect(frames).toContainEqual(expect.objectContaining({
            type: 'turn-latency', id: 'f4197a29-55c5-4e65-a5c1-fbdc18e7babe', attribution: steer ? 'coalesced' : 'exclusive', inputCount: steer ? 2 : 1, outcome: 'text',
        }));
        fixture.session.sendTurnLatency.mockReset();
    });

    it.each([['completes', false], ['fails', true]])('records around a turn that %s', async (_label, fails) => {
        for (const key of Object.keys(process.env)) {
            if (/^(HAPPY_RECONNECT_|HAPPY_INITIAL_|HAPPY_FORK|HAPPY_MANAGED_|SAYCODE_PROVIDER_|HAPPY_AUTOMATION_)/.test(key)) vi.stubEnv(key, undefined);
        }
        fixture.aborted = false;
        vi.stubEnv('HAPPY_AUTOMATION_RUN_ONCE', '1');
        vi.stubEnv('HAPPY_INITIAL_PROMPT', 'Edit b.html');
        const calls: string[] = [];
        const { createCheckpointSessionComposition } = await import('@/checkpoint/checkpointSessionComposition');
        const agentReader = { guidance: vi.fn(async () => 'checkpoint test guidance'), status: vi.fn(), query: vi.fn() } as never;
        vi.mocked(createCheckpointSessionComposition).mockResolvedValueOnce({
            sandboxConfig: undefined,
            agentReader,
            localHistory: {
                beforeTurn: async () => { calls.push('before'); return { operationId: 'turn-1', checkpointId: 'a'.repeat(40), providerPath: process.cwd() }; },
                afterTurn: async () => { calls.push('after'); },
            },
        });
        fixture.onSend = async () => {
            calls.push('send');
            if (fails) throw new Error('provider unavailable');
        };
        const review = { prepareReviewTurn: vi.fn(async () => ({ revision: 9 })), reviewFinishedTurn: vi.fn(async () => 'reviewed' as const) };
        const { runCodex } = await import('./runCodex');
        await runCodex({ principal: { kind: 'account', credentials: { token: 'test-token' } as never },
            noSandbox: true, lessons: { turn: null, review, sessionKind: 'foreground' } });
        const { startHappyServer } = await import('@/claude/utils/startHappyServer');
        expect(startHappyServer).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ checkpointReader: agentReader }));
        expect(fixture.startThread).toHaveBeenCalledWith(expect.objectContaining({ developerInstructions: expect.stringContaining('checkpoint test guidance') }));
        expect(calls).toEqual(['before', 'send', 'after']);
    });
});

// aplus-dev-studio-desktop specs/linked-pull-requests R2-3 — the real start path decides once for both.
describe('Codex linked pull request tools', () => {
    it.each([['default', undefined, true], ['mandatory', 'mandatory', false]] as const)('follow the %s sandbox policy for registration and advertisement', async (_label, mode, exposed) => {
        for (const key of Object.keys(process.env)) {
            if (/^(HAPPY_RECONNECT_|HAPPY_INITIAL_|HAPPY_FORK|HAPPY_MANAGED_|SAYCODE_PROVIDER_|HAPPY_AUTOMATION_|HAPPY_SANDBOX_POLICY_MODE|HAPPY_WRITE_SCOPE_SESSION)/.test(key)) vi.stubEnv(key, undefined);
        }
        fixture.aborted = false;
        vi.stubEnv('HAPPY_AUTOMATION_RUN_ONCE', '1');
        vi.stubEnv('HAPPY_INITIAL_PROMPT', 'Link the PR');
        if (mode) {
            vi.stubEnv('HAPPY_SANDBOX_POLICY_MODE', mode);
            vi.stubEnv('HAPPY_PROJECT_SANDBOX_CONFIG', JSON.stringify({ enabled: true }));
        }
        const review = { prepareReviewTurn: vi.fn(async () => ({ revision: 9 })), reviewFinishedTurn: vi.fn(async () => 'reviewed' as const) };
        const { runCodex } = await import('./runCodex');
        await runCodex({ principal: { kind: 'account', credentials: { token: 'test-token' } as never },
            noSandbox: !mode, lessons: { turn: null, review, sessionKind: 'foreground' } });
        const { startHappyServer } = await import('@/claude/utils/startHappyServer');
        expect(startHappyServer).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ linkedPullRequestTools: exposed }));
        const { ApiClient } = await import('@/api/api');
        const api = await vi.mocked(ApiClient.create).mock.results[0].value as { getOrCreateSession: ReturnType<typeof vi.fn> };
        const [{ metadata }] = api.getOrCreateSession.mock.calls[0] as [{ metadata: { runtimeCapabilities?: Record<string, unknown> } }];
        expect(metadata.runtimeCapabilities?.linkedPullRequests).toBe(exposed ? 1 : undefined);
    });
});

describe('Codex foreground lesson proposal wiring', () => {
    it('hides the detail tool when the loaded store lacks delivery support', async () => {
        vi.stubEnv('HAPPY_AUTOMATION_RUN_ONCE', '1');
        vi.stubEnv('HAPPY_INITIAL_PROMPT', 'Verify the listener');
        vi.stubEnv('HAPPY_WRITE_SCOPE_SESSION', undefined);
        vi.stubEnv('HAPPY_SANDBOX_POLICY_MODE', undefined);
        fixture.aborted = false;
        const turn = { supportsLessonLookup: false, recall: vi.fn(async () => ({ outcome: 'no_match' as const })), acknowledge: vi.fn() };
        const { runCodex } = await import('./runCodex');
        await runCodex({ principal: { kind: 'account', credentials: { token: 'test-token' } as never },
            noSandbox: true, lessons: { turn, review: null, sessionKind: 'foreground' } });
        expect(turn.recall).toHaveBeenCalledWith(expect.objectContaining({ enableLessonLookup: false }));
        expect(fixture.readProjectLesson).toBeUndefined();
    });

    it.each([false, true])('closes lesson lookup before local history runs (provider failed: %s)', async (fails) => {
        vi.stubEnv('HAPPY_AUTOMATION_RUN_ONCE', '1');
        vi.stubEnv('HAPPY_INITIAL_PROMPT', 'Verify the listener');
        vi.stubEnv('HAPPY_WRITE_SCOPE_SESSION', undefined);
        vi.stubEnv('HAPPY_SANDBOX_POLICY_MODE', undefined);
        fixture.aborted = false;
        let lookupSignal!: AbortSignal;
        const readLesson = vi.fn(async () => lookupSignal.aborted ? null : { lessonId: 'l' });
        const turn = {
            supportsLessonLookup: true,
            recall: vi.fn(async ({ detailSignal, signal }) => {
                lookupSignal = detailSignal ?? signal;
                return { outcome: 'selected', block: 'Procedure here', ticket: {}, readLesson };
            }),
            acknowledge: vi.fn(async () => true),
        };
        const review = { prepareReviewTurn: vi.fn(async () => ({ revision: 9 })), reviewFinishedTurn: vi.fn(async () => 'reviewed' as const) };
        const { createCheckpointSessionComposition } = await import('@/checkpoint/checkpointSessionComposition');
        const reads: unknown[] = [];
        vi.mocked(createCheckpointSessionComposition).mockResolvedValueOnce({
            sandboxConfig: undefined,
            localHistory: {
                beforeTurn: async () => ({ operationId: 'turn-1', checkpointId: 'a'.repeat(40), providerPath: process.cwd() }),
                afterTurn: async () => { reads.push(await fixture.readProjectLesson!('l')); },
            },
        });
        fixture.onSend = async () => {
            const steer = fixture.session.rpcHandlerManager.registerHandler.mock.calls.find(([name]) => name === 'steer')![1] as (input: unknown) => Promise<unknown>;
            await steer({ text: 'Also check the second listener' });
            reads.push(await fixture.readProjectLesson!('l'));
            if (fails) throw new Error('provider unavailable');
        };
        const { runCodex } = await import('./runCodex');
        await runCodex({ principal: { kind: 'account', credentials: { token: 'test-token' } as never },
            noSandbox: true, lessons: { turn: turn as never, review, sessionKind: 'foreground' } });
        expect(turn.recall).toHaveBeenCalledWith(expect.objectContaining({ enableLessonLookup: true }));
        expect(fixture.send.mock.calls[0][0]).toContain('Procedure here');
        expect(reads).toEqual([{ lessonId: 'l' }, null]);
        expect(lookupSignal.aborted).toBe(true);
        expect(await fixture.readProjectLesson!('l')).toBeNull();
        expect(readLesson).toHaveBeenCalledOnce();
    });

    it.each(['prepare_rejected', 'late_channel_cancel', 'abort_during_permit', 'accepted', 'abort_during_recall'] as const)(
        'starts stateful host memory only after channel execution admission (%s)', async (scenario) => {
            for (const key of Object.keys(process.env)) {
                if (/^(HAPPY_RECONNECT_|HAPPY_INITIAL_|HAPPY_FORK|HAPPY_MANAGED_|SAYCODE_PROVIDER_|HAPPY_AUTOMATION_)/.test(key)) vi.stubEnv(key, undefined);
            }
            fixture.aborted = false;
            fixture.channelRequestId = 'channel-request';
            vi.stubEnv('HAPPY_AUTOMATION_RUN_ONCE', '1');
            vi.stubEnv('HAPPY_INITIAL_PROMPT', 'Channel foreground request');
            const abortCurrent = async () => {
                const abort = fixture.session.rpcHandlerManager.registerHandler.mock.calls.find(([name]) => name === 'abort')![1] as () => Promise<unknown>;
                await abort();
                fixture.closeQueue?.();
            };
            const { ChannelPromptAcceptance } = await import('@/channel/channelPromptAcceptance');
            const prepare = vi.spyOn(ChannelPromptAcceptance.prototype, 'prepareExecution').mockImplementation(async () => {
                if (scenario === 'abort_during_permit') {
                    // Keep the permit pending across an explicit foreground abort, then grant it.
                    await Promise.resolve();
                    await abortCurrent();
                }
                if (scenario === 'prepare_rejected') { fixture.closeQueue?.(); return false; }
                return true;
            });
            const begin = vi.spyOn(ChannelPromptAcceptance.prototype, 'beginExecution').mockImplementation(() => {
                if (scenario === 'late_channel_cancel') { fixture.closeQueue?.(); return false; }
                return true;
            });
            const memory = await import('@/memory/codexRecallHost');
            const recall = vi.fn(async ({ signal }: { signal: AbortSignal }) => {
                if (scenario === 'abort_during_recall') {
                    await abortCurrent();
                    expect(signal.aborted).toBe(true);
                    return { reason: 'cancelled' as const, context: '' };
                }
                return { reason: 'context_returned' as const, context: 'Historical memory reference', startupIncluded: true as const };
            });
            const markSubmitted = vi.fn();
            vi.spyOn(memory, 'prepareCodexRecallHost').mockResolvedValue({ recall, markSubmitted });
            const ingestMemory = await import('@/memory/codexIngestHost');
            const ingest = vi.fn(async () => ({ reason: 'imported' as const, importedPrompts: 1,
                importedResponses: 1, skippedDuplicates: 0, completedTurns: 1 }));
            const close = vi.fn(async () => {});
            vi.spyOn(ingestMemory, 'prepareCodexIngestHost').mockResolvedValue({ ingest, close });
            const review = { prepareReviewTurn: vi.fn(async () => ({ revision: 9 })), reviewFinishedTurn: vi.fn(async () => 'reviewed' as const) };
            const { runCodex } = await import('./runCodex');
            await runCodex({ principal: { kind: 'account', credentials: { token: 'test-token' } as never },
                noSandbox: true, lessons: { turn: null, review, sessionKind: 'foreground' } });
            expect(prepare).toHaveBeenCalledWith('channel-request');
            if (scenario === 'prepare_rejected' || scenario === 'abort_during_permit' || scenario === 'abort_during_recall') expect(begin).not.toHaveBeenCalled();
            else expect(begin).toHaveBeenCalledWith('channel-request');
            if (scenario === 'accepted' || scenario === 'abort_during_recall' || scenario === 'late_channel_cancel') {
                expect(recall).toHaveBeenCalledOnce();
                expect(prepare.mock.invocationCallOrder[0]).toBeLessThan(recall.mock.invocationCallOrder[0]);
                if (scenario !== 'abort_during_recall') expect(recall.mock.invocationCallOrder[0]).toBeLessThan(begin.mock.invocationCallOrder[0]);
            } else expect(recall).not.toHaveBeenCalled();
            if (scenario === 'accepted') {
                expect(fixture.send).toHaveBeenCalledOnce();
                expect(recall.mock.invocationCallOrder[0]).toBeLessThan(fixture.send.mock.invocationCallOrder[0]);
                expect(begin.mock.invocationCallOrder[0]).toBeLessThan(fixture.send.mock.invocationCallOrder[0]);
                expect(markSubmitted).toHaveBeenCalledWith('thread', true);
                expect(fixture.readThread).toHaveBeenCalledWith({ threadId: 'thread', includeTurns: false });
                expect(ingest).toHaveBeenCalledWith({ threadId: 'thread', transcriptPath: '/tmp/native-rollout.jsonl', throughTurnId: 'native-completed-turn' });
            } else {
                expect(fixture.send).not.toHaveBeenCalled();
                expect(markSubmitted).not.toHaveBeenCalled();
                expect(review.reviewFinishedTurn).not.toHaveBeenCalled();
                expect(ingest).not.toHaveBeenCalled();
                expect(fixture.readThread).not.toHaveBeenCalled();
            }
            expect(close).toHaveBeenCalledOnce();
        },
    );

    // aplus-dev-studio-desktop specs/saycode-end-to-end-speed-architecture — a new conversation spent the
    // MCP startup wait and the memory hooks one after the other, though neither needs the other's result.
    it.each(['turn', 'channel', 'goal', 'abort', 'image_refused', 'mcp_failed'] as const)('recalls memory while MCP servers start and continues only once they settled (%s)', async (scenario) => {
        for (const key of Object.keys(process.env)) {
            if (/^(HAPPY_RECONNECT_|HAPPY_INITIAL_|HAPPY_FORK|HAPPY_MANAGED_|SAYCODE_PROVIDER_|HAPPY_AUTOMATION_)/.test(key)) vi.stubEnv(key, undefined);
        }
        fixture.aborted = false;
        vi.stubEnv('HAPPY_INITIAL_PROMPT', scenario === 'goal' ? '/goal 보고서 작성' : '첫 질문');
        if (scenario === 'image_refused') fixture.nextBatch = { message: '', attachments: [{ data: new Uint8Array([1]), mimeType: 'text/plain', name: '메모.txt' }] };
        fixture.onSend = async () => { fixture.closeQueue?.(); };
        const queueNextMessage = () => fixture.session.onUserMessage.mock.calls[0][0]({ role: 'user', content: { type: 'text', text: '다음 질문' } });
        let recoveries = 0;
        let settled = false;
        let release!: () => void;
        const startup = new Promise<void>(resolve => { release = resolve; });
        fixture.onMcpRecovery = async () => {
            recoveries += 1;
            if (scenario === 'image_refused' && recoveries === 1) await queueNextMessage();
            await startup;
            settled = true;
            if (scenario === 'mcp_failed') throw new Error('recovery failed');
        };
        const permit = vi.fn(async () => { expect(settled).toBe(true); return true; });
        if (scenario === 'channel') {
            fixture.channelRequestId = 'channel-request';
            const { ChannelPromptAcceptance } = await import('@/channel/channelPromptAcceptance');
            vi.spyOn(ChannelPromptAcceptance.prototype, 'prepareExecution').mockImplementation(permit);
            vi.spyOn(ChannelPromptAcceptance.prototype, 'beginExecution').mockReturnValue(true);
        }
        const memory = await import('@/memory/codexRecallHost');
        const recall = vi.fn(async () => {
            if (scenario === 'abort' && recall.mock.calls.length === 1) {
                await queueNextMessage();
                const abort = fixture.session.rpcHandlerManager.registerHandler.mock.calls.find(([name]) => name === 'abort')![1] as () => Promise<unknown>;
                await abort();
                return { reason: 'cancelled' as const, context: '' };
            }
            return { reason: 'context_returned' as const, context: 'Historical memory reference', startupIncluded: true as const };
        });
        vi.spyOn(memory, 'prepareCodexRecallHost').mockResolvedValue({ recall, markSubmitted: vi.fn() });
        const turn = { supportsLessonLookup: false, recall: vi.fn(async () => ({ outcome: 'no_match' as const })), acknowledge: vi.fn() };
        const review = { prepareReviewTurn: vi.fn(async () => ({ revision: 9 })), reviewFinishedTurn: vi.fn(async () => 'reviewed' as const) };
        const { runCodex } = await import('./runCodex');
        const running = runCodex({ principal: { kind: 'account', credentials: { token: 'test-token' } as never },
            noSandbox: true, lessons: { turn, review, sessionKind: 'foreground' } });
        const overlaps = scenario === 'turn' || scenario === 'abort' || scenario === 'mcp_failed';
        try {
            await vi.waitFor(() => expect(recoveries).toBe(1), { timeout: 10_000 });
            if (overlaps) await vi.waitFor(() => expect(recall).toHaveBeenCalledOnce());
            await new Promise(resolve => setTimeout(resolve, 50));
            // A stopped or refused message must not let the next one start on a thread still reconnecting.
            expect(recoveries).toBe(1);
            expect(recall).toHaveBeenCalledTimes(overlaps ? 1 : 0);
            // The lesson host becomes ready during this wait; asking it earlier drops the first turn's lessons.
            expect(turn.recall).not.toHaveBeenCalled();
            expect(review.prepareReviewTurn).not.toHaveBeenCalled();
            expect(permit).not.toHaveBeenCalled();
            expect(fixture.send).not.toHaveBeenCalled();
        } finally {
            if (scenario === 'mcp_failed') fixture.closeQueue?.();
            release();
            await running;
        }
        if (scenario === 'mcp_failed') {
            expect(fixture.send).not.toHaveBeenCalled();
            expect(fixture.session.sendSessionEvent.mock.calls.map(([event]) => event))
                .toContainEqual({ type: 'message', message: 'Process exited unexpectedly' });
            return;
        }
        expect(fixture.send).toHaveBeenCalledOnce();
        expect(turn.recall).toHaveBeenCalledOnce();
        expect(recall).toHaveBeenCalledTimes(scenario === 'abort' ? 2 : 1);
        expect(fixture.send.mock.calls[0][0]).toContain('Historical memory reference');
        const sent = scenario === 'goal' ? '보고서 작성' : scenario === 'abort' || scenario === 'image_refused' ? '다음 질문' : '첫 질문';
        expect(fixture.send.mock.calls[0][0]).toContain(sent);
        expect(permit).toHaveBeenCalledTimes(scenario === 'channel' ? 1 : 0);
    });

    it.each(['context_returned', 'hook_diagnostic'] as const)('assembles only successful host memory and commits it at provider acceptance (%s)', async (reason) => {
        for (const key of Object.keys(process.env)) {
            if (/^(HAPPY_RECONNECT_|HAPPY_INITIAL_|HAPPY_FORK|HAPPY_MANAGED_|SAYCODE_PROVIDER_|HAPPY_AUTOMATION_)/.test(key)) vi.stubEnv(key, undefined);
        }
        fixture.aborted = false;
        vi.stubEnv('HAPPY_AUTOMATION_RUN_ONCE', '1');
        vi.stubEnv('HAPPY_INITIAL_PROMPT', 'Original foreground request');
        // A personal foreground session has no authenticated project binding (#731). Clear any binding
        // inherited from the shell that runs the test (e.g. a Happy session) so the expectation holds everywhere.
        vi.stubEnv('HAPPY_CHECKPOINT_SPAWN_CONTEXT', undefined);
        const memory = await import('@/memory/codexRecallHost');
        const recall = vi.fn(async () => ({ reason, context: 'Historical memory reference', startupIncluded: true as const }));
        const markSubmitted = vi.fn();
        const prepare = vi.spyOn(memory, 'prepareCodexRecallHost').mockResolvedValue({ recall, markSubmitted });
        const review = { prepareReviewTurn: vi.fn(async () => ({ revision: 9 })), reviewFinishedTurn: vi.fn(async () => 'reviewed' as const) };
        const { runCodex } = await import('./runCodex');
        await runCodex({ principal: { kind: 'account', credentials: { token: 'test-token' } as never },
            noSandbox: true, lessons: { turn: null, review, sessionKind: 'foreground' } });
        // Personal foreground sessions lack authenticated checkpoint context,
        // so their provider memory stays session-scoped even when a cwd exists.
        expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ accountOwned: true, projectPath: null }));
        expect(recall).toHaveBeenCalledWith(expect.objectContaining({ threadId: 'thread', prompt: 'Original foreground request', resumed: false }));
        expect(fixture.startThread.mock.invocationCallOrder[0]).toBeLessThan(recall.mock.invocationCallOrder[0]);
        if (reason === 'context_returned') {
            const sent = fixture.send.mock.calls[0][0] as string;
            expect(sent.indexOf('Historical memory reference')).toBeLessThan(sent.indexOf('Original foreground request'));
            expect(markSubmitted).toHaveBeenCalledWith('thread', true);
        } else {
            expect(fixture.send.mock.calls[0][0]).not.toContain('Historical memory reference');
            expect(markSubmitted).not.toHaveBeenCalled();
        }
    });

    it('preserves durable local-auto request ids through a merged Codex batch', async () => {
        for (const key of Object.keys(process.env)) {
            if (/^(HAPPY_RECONNECT_|HAPPY_INITIAL_|HAPPY_FORK|HAPPY_MANAGED_|SAYCODE_PROVIDER_|HAPPY_AUTOMATION_)/.test(key)) vi.stubEnv(key, undefined);
        }
        fixture.aborted = false;
        vi.stubEnv('HAPPY_INITIAL_PROMPT', 'First request');
        const { DifficultyRoutingCommitter } = await import('@/difficultyRoutingCommit');
        const commit = vi.spyOn(DifficultyRoutingCommitter.prototype, 'commitApplied');
        let turns = 0;
        fixture.onSend = async () => {
            if (++turns === 1) {
                const receive = fixture.session.onUserMessage.mock.calls[0][0] as (message: unknown) => Promise<unknown>;
                for (const serverMessageId of ['durable-1', 'durable-1', 'durable-2']) {
                    await receive({ serverMessageId, content: { text: 'same content' },
                        meta: { modelSource: 'auto', model: 'gpt-5.6-sol', effort: 'high' } });
                }
            } else fixture.closeQueue?.();
        };
        const review = { prepareReviewTurn: vi.fn(async () => ({ revision: 9 })), reviewFinishedTurn: vi.fn(async () => 'reviewed' as const) };
        const { runCodex } = await import('./runCodex');
        await runCodex({ principal: { kind: 'account', credentials: { token: 'test-token' } as never },
            noSandbox: true, lessons: { turn: null, review, sessionKind: 'foreground' } });
        expect(commit).toHaveBeenCalledWith(['message:durable-1', 'message:durable-1', 'message:durable-2'], expect.any(String));
    });

    it.each(['high', null])('dispatches the boundary model and exact effort without rollback on provider failure (effort=%s)', async (effort) => {
        for (const key of Object.keys(process.env)) {
            if (/^(HAPPY_RECONNECT_|HAPPY_INITIAL_|HAPPY_FORK|HAPPY_MANAGED_|SAYCODE_PROVIDER_|HAPPY_AUTOMATION_)/.test(key)) vi.stubEnv(key, undefined);
        }
        fixture.aborted = false;
        vi.stubEnv('HAPPY_AUTOMATION_RUN_ONCE', '1');
        vi.stubEnv('HAPPY_INITIAL_PROMPT', 'Continue the request');
        const { DifficultyRoutingCommitter } = await import('@/difficultyRoutingCommit');
        vi.spyOn(DifficultyRoutingCommitter.prototype, 'commitApplied').mockReturnValue({ model: 'gpt-5.4', effort });
        fixture.onSend = async () => { throw new Error('provider unavailable after apply'); };
        const discard = vi.spyOn(DifficultyRoutingCommitter.prototype, 'discardPending');
        const review = { prepareReviewTurn: vi.fn(async () => ({ revision: 9 })), reviewFinishedTurn: vi.fn(async () => 'reviewed' as const) };
        const { runCodex } = await import('./runCodex');
        await runCodex({ principal: { kind: 'account', credentials: { token: 'test-token' } as never },
            noSandbox: true, lessons: { turn: null, review, sessionKind: 'foreground' } });
        expect(fixture.send).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ model: 'gpt-5.4', effort: effort ?? undefined }));
        expect(discard).not.toHaveBeenCalled();
    });

    it('refuses missing instructions in queue order without clearing the current thread', async () => {
        fixture.aborted = false;
        vi.stubEnv('HAPPY_INITIAL_PROMPT', 'First request');
        vi.spyOn(fixture.session, 'resolveSessionPrompt').mockResolvedValueOnce(null);
        fixture.onSend = async () => {
            if (fixture.send.mock.calls.length === 1) {
                const receive = fixture.session.onUserMessage.mock.calls[0][0];
                await receive({ content: { text: '/clear' }, meta: { sessionPrompt: { v: 1 } } });
                await receive({ content: { text: '다음 질문' }, meta: {} });
            } else fixture.closeQueue?.();
        };
        const review = { prepareReviewTurn: vi.fn(async () => ({ revision: 9 })), reviewFinishedTurn: vi.fn(async () => 'reviewed' as const) };
        const { runCodex } = await import('./runCodex');
        await runCodex({ principal: { kind: 'account', credentials: { token: 'test-token' } as never },
            noSandbox: true, lessons: { turn: null, review, sessionKind: 'foreground' } });
        expect(fixture.send).toHaveBeenCalledTimes(2);
        expect(fixture.send.mock.calls[1][0]).toContain('다음 질문');
        expect(fixture.startThread).toHaveBeenCalledTimes(1);
        expect(fixture.session.inputEvidence.commitPending).toHaveBeenCalled();
        expect(fixture.session.sendSessionProtocolMessage).toHaveBeenCalledWith(expect.objectContaining({ ev: expect.objectContaining({ t: 'turn-end', status: 'failed' }) }));
    });

    it.each([
        { prior: undefined, updates: 1 },
        { prior: { codexThreadId: 'thread' }, updates: 0 },
        { prior: { codexThreadId: 'thread', runtimeCapabilities: { saycodeSystemPromptPreference: true, sessionPrompt: 'v1' } }, updates: 0 },
        { prior: { codexThreadId: 'thread', sessionPromptUsed: true }, updates: 1 },
        { prior: { codexThreadId: 'other' }, updates: 1 },
        { prior: { codexThreadId: 'thread', parentSessionId: 'parent' }, updates: 1 },
        { prior: { codexThreadId: 'thread', forkedFromMessageId: 'seed' }, updates: 1 },
    ])('resets possible prior instructions except for a known, unchanged legacy thread ($prior)', async ({ prior, updates }) => {
        if (prior) {
            vi.stubEnv('HAPPY_AUTOMATION_RESUME_PROMPT', '1');
            vi.stubEnv('HAPPY_RECONNECT_SESSION_ID', 'sess-1');
            vi.stubEnv('HAPPY_RECONNECT_ENCRYPTION_KEY', Buffer.alloc(32).toString('base64'));
            vi.stubEnv('HAPPY_RECONNECT_ENCRYPTION_VARIANT', 'legacy');
            vi.stubEnv('HAPPY_RECONNECT_SNAPSHOT', Buffer.from(JSON.stringify({
                metadata: { path: '/workspace/project', runtimeCapabilities: { saycodeSystemPromptPreference: true }, ...prior },
                seq: 9, metadataVersion: 1, agentStateVersion: 1,
            })).toString('base64'));
        }
        fixture.aborted = false;
        vi.stubEnv('HAPPY_INITIAL_PROMPT', '메신저 요청');
        fixture.onSend = async () => { fixture.closeQueue?.(); };
        const review = { prepareReviewTurn: vi.fn(async () => ({ revision: 9 })), reviewFinishedTurn: vi.fn(async () => 'reviewed' as const) };
        const { runCodex } = await import('./runCodex');
        await runCodex({ principal: { kind: 'account', credentials: { token: 'test-token' } as never },
            resumeThreadId: 'thread', noSandbox: true, lessons: { turn: null, review, sessionKind: 'foreground' } });
        expect(fixture.startThread).not.toHaveBeenCalled();
        expect(fixture.send).toHaveBeenCalledTimes(1);
        expect(fixture.injectItems).toHaveBeenCalledTimes(updates);
        if (updates) expect(fixture.injectItems.mock.invocationCallOrder[0]).toBeLessThan(fixture.send.mock.invocationCallOrder[0]);
    });

    it.each([
        ['not ready', 'Please resend'],
        ['code=-32601 Method not found', 'Update Codex CLI'],
    ])('reports a rejected developer update (%s) and reasserts it before running the next request', async (failure, guidance) => {
        fixture.aborted = false;
        vi.stubEnv('HAPPY_INITIAL_PROMPT', 'First request');
        fixture.injectItems.mockRejectedValueOnce(new Error(failure));
        vi.spyOn(fixture.session, 'resolveSessionPrompt').mockResolvedValueOnce('보류 지시').mockResolvedValueOnce('재시도 지시');
        fixture.onSend = async () => {
            if (fixture.send.mock.calls.length > 1) { fixture.closeQueue?.(); return; }
            for (const text of ['보류', '재시도']) {
                await fixture.session.onUserMessage.mock.calls[0][0]({ content: { text }, meta: { sessionPrompt: { v: 1 } } });
            }
        };
        const review = { prepareReviewTurn: vi.fn(async () => ({ revision: 9 })), reviewFinishedTurn: vi.fn(async () => 'reviewed' as const) };
        const { runCodex } = await import('./runCodex');
        await runCodex({ principal: { kind: 'account', credentials: { token: 'test-token' } as never },
            noSandbox: true, lessons: { turn: null, review, sessionKind: 'foreground' } });
        expect(fixture.session.inputEvidence.commitPending).toHaveBeenCalled();
        expect(fixture.session.sendSessionProtocolMessage).toHaveBeenCalledWith(expect.objectContaining({ ev: expect.objectContaining({ t: 'turn-end', status: 'failed' }) }));
        expect(fixture.session.sendSessionProtocolMessage).toHaveBeenCalledWith(expect.objectContaining({
            ev: expect.objectContaining({ t: 'text', text: expect.stringContaining(guidance) }),
        }));
        expect(fixture.injectItems).toHaveBeenCalledTimes(2);
        expect(fixture.send.mock.calls[1][0]).toBe('재시도');
    });

    it('updates an already open thread only on profile changes and removes it for another client', async () => {
        fixture.aborted = false;
        vi.stubEnv('HAPPY_INITIAL_PROMPT', 'Initial request');
        vi.spyOn(fixture.session, 'resolveSessionPrompt').mockResolvedValueOnce('첫 설정').mockResolvedValueOnce('첫 설정').mockResolvedValueOnce('새 설정');
        fixture.onSend = async () => {
            const n = fixture.send.mock.calls.length;
            if (n === 5) { fixture.closeQueue?.(); return; }
            await fixture.session.onUserMessage.mock.calls[0][0]({
                content: { text: '메시지' + n }, meta: n < 4 ? { sessionPrompt: { v: 1 }, saycodeSystemPromptEnabled: true } : {},
            });
        };
        const review = { prepareReviewTurn: vi.fn(async () => ({ revision: 9 })), reviewFinishedTurn: vi.fn(async () => 'reviewed' as const) };
        const { runCodex } = await import('./runCodex');
        await runCodex({ principal: { kind: 'account', credentials: { token: 'test-token' } as never },
            noSandbox: true, lessons: { turn: null, review, sessionKind: 'foreground' } });
        expect(fixture.send.mock.calls.slice(1, 4).map(([text]) => text)).toEqual(['메시지1', '메시지2', '메시지3']);
        const updates = fixture.injectItems.mock.calls.map(([call]) => call.items[0]);
        expect(updates).toHaveLength(3);
        expect(updates[0].role).toBe('developer');
        expect(updates[0].content[0].text).toContain('첫 설정');
        expect(updates[1].content[0].text).toContain('새 설정');
        expect(updates[2].content[0].text).not.toContain('새 설정');
    });

    it('leaves the Codex user input untouched when review is enabled on a profile turn', async () => {
        for (const key of Object.keys(process.env)) {
            if (/^(HAPPY_RECONNECT_|HAPPY_INITIAL_|HAPPY_FORK|HAPPY_MANAGED_|SAYCODE_PROVIDER_|HAPPY_AUTOMATION_)/.test(key)) vi.stubEnv(key, undefined);
        }
        fixture.aborted = false;
        vi.stubEnv('HAPPY_INITIAL_PROMPT', 'First request');
        fixture.onSend = async () => {
            if (fixture.send.mock.calls.length === 1) {
                await fixture.session.onUserMessage.mock.calls[0][0]({ content: { text: '한글 질문' }, meta: { sessionPrompt: { v: 1 }, saycodeSystemPromptEnabled: true } });
            } else {
                try {
                    const steer = fixture.session.rpcHandlerManager.registerHandler.mock.calls.find(([name]) => name === 'steer')![1] as (input: unknown) => Promise<unknown>;
                    await steer({ text: '정정합니다' });
                    const fresh = fixture.instructions?.()?.match(/token="([^"]+)"/)?.[1];
                    expect(fresh).toBeTruthy();
                    expect(fixture.submit?.({ token: fixture.token, proposal: {} })).toEqual({ accepted: false });
                    expect(fixture.submit?.({ token: fresh!, proposal: fixture.proposal })).toEqual({ accepted: true });
                } finally { fixture.closeQueue?.(); }
            }
        };
        const review = { prepareReviewTurn: vi.fn(async () => ({ revision: 9 })), reviewFinishedTurn: vi.fn(async () => 'reviewed' as const) };
        const { runCodex } = await import('./runCodex');
        await runCodex({ principal: { kind: 'account', credentials: { token: 'test-token' } as never },
            noSandbox: true, lessons: { turn: null, review, sessionKind: 'foreground' } });
        expect(fixture.send.mock.calls[1][0]).toBe('한글 질문');
        expect(fixture.steerText).toBe('정정합니다');
        expect(review.reviewFinishedTurn).toHaveBeenCalledWith(expect.objectContaining({ proposal: fixture.proposal }));
    });

    it('does not carry an aborted turn failure into the next turn recovery evidence', async () => {
        for (const key of Object.keys(process.env)) {
            if (/^(HAPPY_RECONNECT_|HAPPY_INITIAL_|HAPPY_FORK|HAPPY_MANAGED_|SAYCODE_PROVIDER_|HAPPY_AUTOMATION_)/.test(key)) vi.stubEnv(key, undefined);
        }
        vi.stubEnv('HAPPY_INITIAL_PROMPT', 'First request');
        let turns = 0;
        fixture.onSend = async () => {
            turns += 1;
            const callId = `command-${turns}`;
            fixture.emit?.({ type: 'exec_command_begin', call_id: callId, command: 'npm test', cwd: '/project' });
            fixture.emit?.({ type: 'exec_command_end', call_id: callId, exit_code: turns === 1 ? 1 : 0, status: 'completed' });
            fixture.aborted = turns === 1;
            if (turns === 1) {
                const receive = fixture.session.onUserMessage.mock.calls[0][0] as (message: unknown) => Promise<unknown>;
                await receive({ content: { text: 'Second request' } });
            } else fixture.closeQueue?.();
        };
        const review = { prepareReviewTurn: vi.fn(async () => ({ revision: 9 })), reviewFinishedTurn: vi.fn(async () => 'reviewed' as const) };
        const { runCodex } = await import('./runCodex');
        await runCodex({ principal: { kind: 'account', credentials: { token: 'test-token' } as never },
            noSandbox: true, lessons: { turn: null, review, sessionKind: 'foreground' } });
        expect(fixture.send).toHaveBeenCalledTimes(2);
        expect(review.reviewFinishedTurn).toHaveBeenCalledOnce();
        expect(review.reviewFinishedTurn).toHaveBeenCalledWith(expect.objectContaining({
            record: expect.objectContaining({ recoveredFailures: [], userMessages: ['Second request'] }),
        }));
    });

    it('replaces a steered turn token and includes only the accepted correction in its evidence', async () => {
        fixture.aborted = false;
        for (const key of Object.keys(process.env)) {
            if (/^(HAPPY_RECONNECT_|HAPPY_INITIAL_|HAPPY_FORK|HAPPY_MANAGED_|SAYCODE_PROVIDER_|HAPPY_AUTOMATION_)/.test(key)) vi.stubEnv(key, undefined);
        }
        vi.stubEnv('HAPPY_AUTOMATION_RUN_ONCE', '1');
        vi.stubEnv('HAPPY_INITIAL_PROMPT', 'Recover and verify the failed operation');
        const correction = 'No, use the verified recovery procedure instead';
        const corrected = { name: 'Corrected verified procedure' };
        fixture.onSend = async () => {
            const oldToken = fixture.token;
            const steer = fixture.session.rpcHandlerManager.registerHandler.mock.calls.find(([name]) => name === 'steer')![1] as (input: unknown) => Promise<unknown>;
            await steer({ text: correction });
            const newToken = fixture.steerText.match(/token="([^"]+)"/)?.[1];
            expect(newToken).toBeTruthy();
            expect(newToken).not.toBe(oldToken);
            expect(fixture.submit?.({ token: oldToken, proposal: corrected })).toEqual({ accepted: false });
            expect(fixture.submit?.({ token: newToken!, proposal: corrected })).toEqual({ accepted: true });
        };
        const review = { prepareReviewTurn: vi.fn(async () => ({ revision: 9 })), reviewFinishedTurn: vi.fn(async () => 'reviewed' as const) };
        const { runCodex } = await import('./runCodex');
        await runCodex({ principal: { kind: 'account', credentials: { token: 'test-token' } as never },
            noSandbox: true, lessons: { turn: null, review, sessionKind: 'foreground' } });
        expect(review.reviewFinishedTurn).toHaveBeenCalledWith(expect.objectContaining({
            proposal: corrected, settingsRevision: 9,
            record: expect.objectContaining({ hadPriorAssistantTurn: false, userMessages: ['Recover and verify the failed operation', correction] }),
        }));
    });

    it('does not let a late earlier steer preparation replace the newer steer token', async () => {
        fixture.aborted = false;
        for (const key of Object.keys(process.env)) {
            if (/^(HAPPY_RECONNECT_|HAPPY_INITIAL_|HAPPY_FORK|HAPPY_MANAGED_|SAYCODE_PROVIDER_|HAPPY_AUTOMATION_)/.test(key)) vi.stubEnv(key, undefined);
        }
        vi.stubEnv('HAPPY_AUTOMATION_RUN_ONCE', '1');
        vi.stubEnv('HAPPY_INITIAL_PROMPT', 'Recover and verify the failed operation');
        let release!: (value: { revision: number }) => void;
        let preparing!: () => void;
        const started = new Promise<void>(resolve => { preparing = resolve; });
        const oldPreparation = new Promise<{ revision: number }>(resolve => { release = resolve; });
        let prepares = 0;
        const corrected = { name: 'Latest verified correction' };
        const review = {
            prepareReviewTurn: vi.fn(async () => { if (++prepares === 2) { preparing(); return oldPreparation; } return { revision: 9 }; }),
            reviewFinishedTurn: vi.fn(async () => 'reviewed' as const),
        };
        fixture.onSend = async () => {
            const steer = fixture.session.rpcHandlerManager.registerHandler.mock.calls.find(([name]) => name === 'steer')![1] as (input: unknown) => Promise<unknown>;
            const older = steer({ text: 'Earlier correction' });
            await started;
            await steer({ text: 'No, apply the latest correction' });
            const token = fixture.steerText.match(/token="([^"]+)"/)![1];
            release({ revision: 9 });
            await older;
            expect(fixture.submit?.({ token, proposal: corrected })).toEqual({ accepted: true });
        };
        const { runCodex } = await import('./runCodex');
        await runCodex({ principal: { kind: 'account', credentials: { token: 'test-token' } as never },
            noSandbox: true, lessons: { turn: null, review, sessionKind: 'foreground' } });
        expect(review.reviewFinishedTurn).toHaveBeenCalledWith(expect.objectContaining({
            proposal: corrected,
            record: expect.objectContaining({ userMessages: ['Recover and verify the failed operation', 'No, apply the latest correction'] }),
        }));
    });

    it('discards an unacknowledged steer proposal when the provider finishes before the steer ACK', async () => {
        fixture.aborted = false;
        for (const key of Object.keys(process.env)) {
            if (/^(HAPPY_RECONNECT_|HAPPY_INITIAL_|HAPPY_FORK|HAPPY_MANAGED_|SAYCODE_PROVIDER_|HAPPY_AUTOMATION_)/.test(key)) vi.stubEnv(key, undefined);
        }
        vi.stubEnv('HAPPY_AUTOMATION_RUN_ONCE', '1');
        vi.stubEnv('HAPPY_INITIAL_PROMPT', 'Recover and verify the failed operation');
        let release!: () => void;
        const ack = new Promise<void>(resolve => { release = resolve; });
        let pendingSteer: Promise<unknown> | undefined;
        fixture.onSteer = () => ack;
        fixture.onSend = async () => {
            const steer = fixture.session.rpcHandlerManager.registerHandler.mock.calls.find(([name]) => name === 'steer')![1] as (input: unknown) => Promise<unknown>;
            pendingSteer = steer({ text: 'No, revise the procedure' });
            await vi.waitFor(() => expect(fixture.steerText).toContain('token="'));
            const token = fixture.steerText.match(/token="([^"]+)"/)![1];
            expect(fixture.submit?.({ token, proposal: fixture.proposal })).toEqual({ accepted: true });
        };
        const review = { prepareReviewTurn: vi.fn(async () => ({ revision: 9 })), reviewFinishedTurn: vi.fn(async () => 'cancelled' as const) };
        const { runCodex } = await import('./runCodex');
        await runCodex({ principal: { kind: 'account', credentials: { token: 'test-token' } as never },
            noSandbox: true, lessons: { turn: null, review, sessionKind: 'foreground' } });
        release();
        await pendingSteer;
        expect(review.reviewFinishedTurn).toHaveBeenCalledWith(expect.objectContaining({
            signal: expect.objectContaining({ aborted: true }),
            record: expect.objectContaining({ userMessages: ['Recover and verify the failed operation'] }),
        }));
        expect(review.reviewFinishedTurn).not.toHaveBeenCalledWith(expect.objectContaining({ proposal: fixture.proposal }));
    });

    it('does not dispatch a cancelled prompt when explicit abort arrives during lesson preparation', async () => {
        const { DifficultyRoutingCommitter } = await import('@/difficultyRoutingCommit');
        const discard = vi.spyOn(DifficultyRoutingCommitter.prototype, 'discardPending');
        const memory = await import('@/memory/codexRecallHost');
        const recall = vi.fn(async () => ({ reason: 'context_returned' as const, context: 'Historical memory reference', startupIncluded: true as const }));
        const markSubmitted = vi.fn();
        vi.spyOn(memory, 'prepareCodexRecallHost').mockResolvedValue({ recall, markSubmitted });
        fixture.requestIds = ['cancelled-request', 'merged-request'];
        fixture.aborted = false;
        for (const key of Object.keys(process.env)) {
            if (/^(HAPPY_RECONNECT_|HAPPY_INITIAL_|HAPPY_FORK|HAPPY_MANAGED_|SAYCODE_PROVIDER_|HAPPY_AUTOMATION_)/.test(key)) vi.stubEnv(key, undefined);
        }
        vi.stubEnv('HAPPY_AUTOMATION_RUN_ONCE', '1');
        vi.stubEnv('HAPPY_INITIAL_PROMPT', 'Recover and verify the failed operation');
        const review = {
            prepareReviewTurn: vi.fn(async () => {
                const abort = fixture.session.rpcHandlerManager.registerHandler.mock.calls.find(([name]) => name === 'abort')![1] as () => Promise<unknown>;
                await abort();
                return { revision: 9 };
            }),
            reviewFinishedTurn: vi.fn(async () => 'reviewed' as const),
        };
        const { runCodex } = await import('./runCodex');
        await runCodex({ principal: { kind: 'account', credentials: { token: 'test-token' } as never },
            noSandbox: true, lessons: { turn: null, review, sessionKind: 'foreground' } });
        expect(discard).toHaveBeenCalledWith(['cancelled-request', 'merged-request'], 'cancelled');
        expect(review.prepareReviewTurn).toHaveBeenCalledOnce();
        expect(fixture.send).not.toHaveBeenCalled();
        // The memory hooks ran during the MCP wait, before the stop; the undelivered startup context stays pending.
        expect(recall).toHaveBeenCalledOnce();
        expect(markSubmitted).not.toHaveBeenCalled();
        expect(review.reviewFinishedTurn).not.toHaveBeenCalled();
    });

    it.each(['message', 'steer'])('immediately cancels a pending review when %s input is accepted', async (inputKind) => {
        fixture.aborted = false;
        for (const key of Object.keys(process.env)) {
            if (/^(HAPPY_RECONNECT_|HAPPY_INITIAL_|HAPPY_FORK|HAPPY_MANAGED_|SAYCODE_PROVIDER_|HAPPY_AUTOMATION_)/.test(key)) vi.stubEnv(key, undefined);
        }
        vi.stubEnv('HAPPY_AUTOMATION_RUN_ONCE', '1');
        vi.stubEnv('HAPPY_INITIAL_PROMPT', 'Recover and verify the failed operation');
        let beforeInput: boolean | undefined;
        let afterInput: boolean | undefined;
        const review = {
            prepareReviewTurn: vi.fn(async () => ({ revision: 9 })),
            reviewFinishedTurn: vi.fn(async ({ signal }: { signal: AbortSignal }) => {
                beforeInput = signal.aborted;
                if (inputKind === 'message') {
                    const receive = fixture.session.onUserMessage.mock.calls[0][0] as (message: unknown) => unknown;
                    receive({ content: { text: 'Next user request' } });
                } else {
                    const steer = fixture.session.rpcHandlerManager.registerHandler.mock.calls.find(([name]) => name === 'steer')![1] as (input: unknown) => Promise<unknown>;
                    await steer({ text: 'Revise the current approach' });
                }
                afterInput = signal.aborted;
                return 'cancelled' as const;
            }),
        };
        const { runCodex } = await import('./runCodex');
        await runCodex({ principal: { kind: 'account', credentials: { token: 'test-token' } as never },
            noSandbox: true, lessons: { turn: null, review, sessionKind: 'foreground' } });
        expect(beforeInput).toBe(false);
        expect(afterInput).toBe(true);
    });

    it.each([false, true])('passes a staged proposal only on normal completion (aborted=%s)', async (aborted) => {
        fixture.aborted = aborted;
        for (const key of Object.keys(process.env)) {
            if (/^(HAPPY_RECONNECT_|HAPPY_INITIAL_|HAPPY_FORK|HAPPY_MANAGED_|SAYCODE_PROVIDER_|HAPPY_AUTOMATION_)/.test(key)) vi.stubEnv(key, undefined);
        }
        // Run-once only terminates this harness; the authenticated host supplies the foreground kind.
        vi.stubEnv('HAPPY_AUTOMATION_RUN_ONCE', '1');
        vi.stubEnv('HAPPY_INITIAL_PROMPT', 'Recover and verify the failed operation');
        const review = { prepareReviewTurn: vi.fn(async () => ({ revision: 9 })), reviewFinishedTurn: vi.fn(async () => 'reviewed' as const) };
        const { runCodex } = await import('./runCodex');
        await runCodex({ principal: { kind: 'account', credentials: { token: 'test-token' } as never },
            noSandbox: true, lessons: { turn: null, review, sessionKind: 'foreground' } });
        expect(fixture.send).toHaveBeenCalledOnce();
        if (aborted) expect(review.reviewFinishedTurn).not.toHaveBeenCalled();
        else expect(review.reviewFinishedTurn).toHaveBeenCalledWith(expect.objectContaining({ proposal: fixture.proposal, settingsRevision: 9 }));
        expect(fixture.submit?.({ token: fixture.token, proposal: {} })).toEqual({ accepted: false });
    });

    it('still dispatches the turn when the MCP status probe fails', async () => {
        // Status reporting is informational. A rejection from it used to reach
        // the turn's catch, which discards the prompt and reports a crash the
        // Codex process never had.
        fixture.statusProbeFails = true;
        fixture.aborted = false;
        for (const key of Object.keys(process.env)) {
            if (/^(HAPPY_RECONNECT_|HAPPY_INITIAL_|HAPPY_FORK|HAPPY_MANAGED_|SAYCODE_PROVIDER_|HAPPY_AUTOMATION_)/.test(key)) vi.stubEnv(key, undefined);
        }
        vi.stubEnv('HAPPY_AUTOMATION_RUN_ONCE', '1');
        vi.stubEnv('HAPPY_INITIAL_PROMPT', 'Recover and verify the failed operation');
        const review = { prepareReviewTurn: vi.fn(async () => ({ revision: 9 })), reviewFinishedTurn: vi.fn(async () => 'reviewed' as const) };
        const { runCodex } = await import('./runCodex');
        await runCodex({ principal: { kind: 'account', credentials: { token: 'test-token' } as never },
            noSandbox: true, lessons: { turn: null, review, sessionKind: 'foreground' } });
        expect(fixture.send).toHaveBeenCalledOnce();
        expect(review.reviewFinishedTurn).toHaveBeenCalledOnce();
        expect(fixture.session.sendSessionEvent.mock.calls.map(([event]) => event))
            .not.toContainEqual({ type: 'message', message: 'Process exited unexpectedly' });
    });

    it('does not dispatch into a session a failed sign-in or limit recovery blocked, and says why', async () => {
        // A blocked session used to report every new message as a process crash, which also
        // hid the recovery card Desktop shows for sign-in and usage limit failures.
        fixture.authBlocked = 'limit-reached';
        for (const key of Object.keys(process.env)) {
            if (/^(HAPPY_RECONNECT_|HAPPY_INITIAL_|HAPPY_FORK|HAPPY_MANAGED_|SAYCODE_PROVIDER_|HAPPY_AUTOMATION_)/.test(key)) vi.stubEnv(key, undefined);
        }
        vi.stubEnv('HAPPY_AUTOMATION_RUN_ONCE', '1');
        vi.stubEnv('HAPPY_INITIAL_PROMPT', 'Summarize the memo list');
        const { CODEX_AUTH_BLOCKED_NOTICES } = await import('@/codex/codexAuthRecovery');
        const { runCodex } = await import('./runCodex');
        await runCodex({ principal: { kind: 'account', credentials: { token: 'test-token' } as never },
            noSandbox: true, lessons: { turn: null, review: null, sessionKind: 'foreground' } });
        expect(fixture.send).not.toHaveBeenCalled();
        const events = fixture.session.sendSessionEvent.mock.calls.map(([event]) => event);
        expect(events).toContainEqual({ type: 'message', message: CODEX_AUTH_BLOCKED_NOTICES.limitReached });
        expect(events).not.toContainEqual({ type: 'message', message: 'Process exited unexpectedly' });
    });

    it.each([['recovers', true], ['limit-reached', false]] as const)('recovers a blocked session before deciding /clear (%s)', async (blocked, cleared) => {
        // A blocked session used to skip the /clear branch; once the send-time recovery
        // succeeded, the literal "/clear" went to Codex as a prompt.
        fixture.authBlocked = blocked;
        for (const key of Object.keys(process.env)) {
            if (/^(HAPPY_RECONNECT_|HAPPY_INITIAL_|HAPPY_FORK|HAPPY_MANAGED_|SAYCODE_PROVIDER_|HAPPY_AUTOMATION_)/.test(key)) vi.stubEnv(key, undefined);
        }
        vi.stubEnv('HAPPY_AUTOMATION_RUN_ONCE', '1');
        vi.stubEnv('HAPPY_INITIAL_PROMPT', '/clear');
        // A clear is not a turn, so a run-once session keeps waiting; end it once the clear landed.
        fixture.session.sendSessionEvent.mockImplementation((event: { message?: string }) => {
            if (event?.message === 'Context was reset') setTimeout(() => fixture.closeQueue?.());
        });
        const { CODEX_AUTH_BLOCKED_NOTICES } = await import('@/codex/codexAuthRecovery');
        const { runCodex } = await import('./runCodex');
        let events: unknown[] = [];
        try {
            await runCodex({ principal: { kind: 'account', credentials: { token: 'test-token' } as never },
                noSandbox: true, lessons: { turn: null, review: null, sessionKind: 'foreground' } });
        } finally {
            events = fixture.session.sendSessionEvent.mock.calls.map(([event]) => event);
            fixture.session.sendSessionEvent.mockReset();
        }
        expect(fixture.send).not.toHaveBeenCalled();
        if (cleared) expect(events).toContainEqual({ type: 'message', message: 'Context was reset' });
        else {
            expect(events).not.toContainEqual({ type: 'message', message: 'Context was reset' });
            expect(events).toContainEqual({ type: 'message', message: CODEX_AUTH_BLOCKED_NOTICES.limitReached });
        }
    });
});

describe('Codex completed-turn memory ingestion wiring', () => {
    it.each(['completed', 'aborted', 'provider_failed', 'missing_thread', 'wrong_thread', 'ingest_failed', 'checkpoint_stopped'] as const)(
        'ingests only the owning native normal completion and preserves foreground success (%s)', async scenario => {
            for (const key of Object.keys(process.env)) {
                if (/^(HAPPY_RECONNECT_|HAPPY_INITIAL_|HAPPY_FORK|HAPPY_MANAGED_|SAYCODE_PROVIDER_|HAPPY_AUTOMATION_)/.test(key)) vi.stubEnv(key, undefined);
            }
            fixture.aborted = scenario === 'aborted';
            vi.stubEnv('HAPPY_AUTOMATION_RUN_ONCE', '1');
            vi.stubEnv('HAPPY_INITIAL_PROMPT', 'Completed native request');
            if (scenario === 'provider_failed') fixture.onSend = async () => { throw new Error('provider failure'); };
            if (scenario === 'missing_thread') fixture.readThread.mockRejectedValueOnce(new Error('private rollout path'));
            if (scenario === 'wrong_thread') fixture.readThread.mockResolvedValueOnce({ thread: { id: 'foreign-thread', path: '/tmp/foreign-rollout.jsonl' } });
            if (scenario === 'checkpoint_stopped') {
                fixture.completedThread = { id: 'thread', path: '/tmp/checkpoint-native-rollout.jsonl' };
                fixture.readThread.mockRejectedValueOnce(new Error('app-server stopped by checkpoint'));
            }
            const ingestMemory = await import('@/memory/codexIngestHost');
            const ingest = vi.fn(async () => {
                if (scenario === 'ingest_failed') throw new Error('private transcript contents');
                return { reason: 'imported' as const, importedPrompts: 1, importedResponses: 1, skippedDuplicates: 0, completedTurns: 1 };
            });
            const close = vi.fn(async () => {});
            vi.spyOn(ingestMemory, 'prepareCodexIngestHost').mockResolvedValue({ ingest, close });
            const review = { prepareReviewTurn: vi.fn(async () => ({ revision: 9 })), reviewFinishedTurn: vi.fn(async () => 'reviewed' as const) };
            const { runCodex } = await import('./runCodex');
            await runCodex({ principal: { kind: 'account', credentials: { token: 'test-token' } as never },
                noSandbox: true, lessons: { turn: null, review, sessionKind: 'foreground' } });
            if (scenario === 'completed' || scenario === 'ingest_failed' || scenario === 'checkpoint_stopped') {
                expect(ingest).toHaveBeenCalledWith({ threadId: 'thread',
                    transcriptPath: scenario === 'checkpoint_stopped' ? '/tmp/checkpoint-native-rollout.jsonl' : '/tmp/native-rollout.jsonl', throughTurnId: 'native-completed-turn' });
                expect(review.reviewFinishedTurn).toHaveBeenCalledOnce();
            } else expect(ingest).not.toHaveBeenCalled();
            if (scenario === 'aborted' || scenario === 'provider_failed' || scenario === 'checkpoint_stopped') expect(fixture.readThread).not.toHaveBeenCalled();
            expect(close).toHaveBeenCalledOnce();
            const { logger } = await import('@/ui/logger');
            expect(JSON.stringify(vi.mocked(logger.debug).mock.calls.filter(([label]) => label === '[CodexMemoryIngest]'))).not.toContain('private');
        },
    );

    it('continues foreground turns during a slow lookup and never replaces a newer queued completion with an older prefix', async () => {
        for (const key of Object.keys(process.env)) {
            if (/^(HAPPY_RECONNECT_|HAPPY_INITIAL_|HAPPY_FORK|HAPPY_MANAGED_|SAYCODE_PROVIDER_|HAPPY_AUTOMATION_)/.test(key)) vi.stubEnv(key, undefined);
        }
        fixture.aborted = false;
        vi.stubEnv('HAPPY_INITIAL_PROMPT', 'First native completion');
        let releaseLookup!: () => void;
        fixture.readThread.mockImplementationOnce(() => new Promise(resolve => {
            releaseLookup = () => resolve({ thread: { id: 'thread', path: '/tmp/native-rollout.jsonl' } });
        }));
        fixture.onSend = async () => {
            if (fixture.send.mock.calls.length === 1) {
                fixture.completedTurnId = 'native-turn-1';
                await fixture.session.onUserMessage.mock.calls[0][0]({ role: 'user', content: { type: 'text', text: 'Second native completion' } });
            } else {
                fixture.completedTurnId = 'native-turn-2';
                fixture.completedThread = { id: 'thread', path: '/tmp/native-rollout.jsonl' };
                fixture.closeQueue?.();
            }
        };
        const ingestMemory = await import('@/memory/codexIngestHost');
        const ingest = vi.fn(async () => ({ reason: 'imported' as const, importedPrompts: 1,
            importedResponses: 1, skippedDuplicates: 0, completedTurns: 1 }));
        const close = vi.fn(async () => {});
        vi.spyOn(ingestMemory, 'prepareCodexIngestHost').mockResolvedValue({ ingest, close });
        const review = { prepareReviewTurn: vi.fn(async () => ({ revision: 9 })), reviewFinishedTurn: vi.fn(async () => 'reviewed' as const) };
        const { runCodex } = await import('./runCodex');
        const running = runCodex({ principal: { kind: 'account', credentials: { token: 'test-token' } as never },
            noSandbox: true, lessons: { turn: null, review, sessionKind: 'foreground' } });
        await vi.waitFor(() => expect(ingest).toHaveBeenCalledOnce());
        expect(fixture.send).toHaveBeenCalledTimes(2);
        expect(ingest).toHaveBeenCalledWith({ threadId: 'thread', transcriptPath: '/tmp/native-rollout.jsonl', throughTurnId: 'native-turn-2' });
        releaseLookup(); await running;
        expect(ingest).toHaveBeenCalledOnce();
        expect(close).toHaveBeenCalledOnce();
    });

    it('waits for a detached ingest before closing the session in a run-once session', async () => {
        for (const key of Object.keys(process.env)) {
            if (/^(HAPPY_RECONNECT_|HAPPY_INITIAL_|HAPPY_FORK|HAPPY_MANAGED_|SAYCODE_PROVIDER_|HAPPY_AUTOMATION_)/.test(key)) vi.stubEnv(key, undefined);
        }
        fixture.aborted = false;
        vi.stubEnv('HAPPY_AUTOMATION_RUN_ONCE', '1');
        vi.stubEnv('HAPPY_INITIAL_PROMPT', 'Durable native completion');
        const ingestMemory = await import('@/memory/codexIngestHost');
        let release!: () => void;
        const ingest = vi.fn(() => new Promise<never>(resolve => { release = () => resolve(undefined as never); }));
        const close = vi.fn(async () => {});
        vi.spyOn(ingestMemory, 'prepareCodexIngestHost').mockResolvedValue({ ingest, close });
        const review = { prepareReviewTurn: vi.fn(async () => ({ revision: 9 })), reviewFinishedTurn: vi.fn(async () => 'reviewed' as const) };
        const { runCodex } = await import('./runCodex');
        const running = runCodex({ principal: { kind: 'account', credentials: { token: 'test-token' } as never },
            noSandbox: true, lessons: { turn: null, review, sessionKind: 'foreground' } });
        await vi.waitFor(() => expect(ingest).toHaveBeenCalledOnce());
        const closeEarly = fixture.session.close.mock.calls.length;
        release(); await running;
        expect(closeEarly).toBe(0);
        expect(close).toHaveBeenCalledOnce();
        expect(fixture.session.close).toHaveBeenCalledOnce();
    });
});

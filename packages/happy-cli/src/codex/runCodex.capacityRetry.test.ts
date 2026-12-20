import { TurnInputEvidence, type EvidenceBatch } from '@/api/turnInputEvidence';
import type { SessionEnvelope } from '@slopus/happy-wire';
import type { UserMessage } from '@/api/types';
/**
 * A turn that Codex ends with "Selected model is at capacity" is continued automatically —
 * driven through the real consumer loop and the real `MessageQueue2`, with only the
 * app-server client, the API and the process boundary faked (same harness as
 * runCodex.channelClear.test.ts). The synchronous write-failure scenario delegates
 * to the actual app-server client's sendTurnAndWait/sendTurn/request methods.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExecSyncOptions } from 'node:child_process';
import { CODEX_CAPACITY_CONTINUE_PROMPT } from './codexCapacityRetry';

vi.mock('@/utils/broadKillShims', () => ({ installBroadKillShims: vi.fn() }));
vi.mock('node:child_process', async (importOriginal) => {
    const original = await importOriginal<typeof import('node:child_process')>();
    const execSync = ((command: string, options?: ExecSyncOptions) => {
        if (command === 'codex --version') return 'codex-cli 0.140.0';
        return original.execSync(command, options);
    }) as typeof original.execSync;
    return { ...original, execSync };
});
vi.mock('@/ui/logger', () => ({
    logger: { debug: vi.fn(), debugLargeJson: vi.fn(), info: vi.fn(), infoDeveloper: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('@/daemon/controlClient', () => ({ notifyDaemonSessionStarted: vi.fn(async () => {}) }));
vi.mock('@/daemon/run', () => ({ initialMachineMetadata: {} }));
vi.mock('@/persistence', async (importOriginal) => ({
    ...await importOriginal<typeof import('@/persistence')>(),
    readSettings: vi.fn(async () => ({ machineId: 'machine-test' })),
}));
vi.mock('@/claude/utils/startHappyServer', () => ({
    startHappyServer: vi.fn(async () => ({ url: 'http://127.0.0.1:1/', toolNames: [], stop: vi.fn(async () => {}) })),
}));
/** The developer machine's own memory hook must not decide whether a turn is sent. */
vi.mock('@/memory/codexRecallHost', async (importOriginal) => ({
    ...await importOriginal<typeof import('@/memory/codexRecallHost')>(),
    prepareCodexRecallHost: vi.fn(async () => null),
}));
const reportCapacityFailure = vi.hoisted(() => vi.fn(async () => true));
vi.mock('@/codex/reportAgentTaskCapacityFailure', () => ({ reportAgentTaskCapacityFailure: reportCapacityFailure }));
/** Real policy, shorter waits: the scenarios are about what is sent, not how long it waits. */
vi.mock('@/codex/codexCapacityRetry', async (importOriginal) => ({
    ...await importOriginal<typeof import('@/codex/codexCapacityRetry')>(),
    CODEX_CAPACITY_RETRY_DELAYS_MS: [20, 20],
}));

/** Only the codex on disk is faked; the loop's own update-and-retry wiring is real. */
const codexSelfUpdate = vi.hoisted(() => ({ update: vi.fn(async () => ({ text: '0.166.0', parts: [0, 166, 0], prerelease: false })), markRunning: vi.fn() }));
const runningCodex = vi.hoisted(() => ({ version: null as null | { text: string; parts: [number, number, number]; prerelease: boolean } }));
vi.mock('@/codex/codexSelfUpdate', async (importOriginal) => ({
    ...await importOriginal<typeof import('@/codex/codexSelfUpdate')>(),
    createCodexSelfUpdater: () => ({ get runningVersion() { return Promise.resolve(runningCodex.version); }, ...codexSelfUpdate }),
}));
const reconnects = vi.hoisted(() => vi.fn(async () => true));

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

const protocolMessages: SessionEnvelope[] = [];
let runtimeEvidence: TurnInputEvidence;
type Outcome = 'overloaded' | 'codex-too-old' | 'chatgpt-refused' | 'ok' | 'write-failure' | 'prepare-failure' | 'sync-write-failure';
let script: { outcome: Outcome; beforeWrite?: () => Promise<void>; after?: () => void | Promise<void> }[] = [];
let turnsSent: string[] = [];
let failingWrites = 0;
let eventHandler: ((msg: unknown) => void) | null = null;

const OVERLOADED = {
    type: 'task_complete',
    status: 'failed',
    error: {
        message: 'Selected model is at capacity. Please try a different model.',
        codexErrorInfo: 'serverOverloaded',
        additionalDetails: null,
    },
};

/** What a ChatGPT login gets from a codex older than the model (0.163.0 with gpt-6.2-sol, 2026-11-28). */
const CHATGPT_REFUSED = {
    type: 'task_complete',
    status: 'failed',
    error: { message: JSON.stringify({ type: 'error', status: 400, error: { type: 'invalid_request_error', message: "The 'gpt-6.2-sol' model is not supported when using Codex with a ChatGPT account.", code: 'model_not_found', subreason: 'model_not_in_accessible_catalog' } }), additionalDetails: null },
};

const CODEX_TOO_OLD = {
    type: 'task_complete',
    status: 'failed',
    error: { message: "The 'gpt-6.2-sol' model requires a newer version of Codex. Please upgrade to the latest app or CLI and try again.", additionalDetails: null },
};

vi.mock('@/codex/codexAppServerClient', async (importOriginal) => {
    const { CodexAppServerClient: ActualClient } = await importOriginal<typeof import('@/codex/codexAppServerClient')>();
    return { CodexAppServerClient: class {
        enableUsageAccountObservation = vi.fn();
        proxyUsageForResponse = () => null;
        setCuaShadow = () => {};
        setEventHandler = vi.fn((handler: (msg: unknown) => void) => { eventHandler = handler; });
        setApprovalHandler = vi.fn();
        setIntegrationNoticeHandler = vi.fn();
        setUserInputHandler = vi.fn();
        supportsGoalActions = () => false;
        hasActiveThread = () => true;
        threadContext = () => 'thread-context';
        readThread = vi.fn(async () => ({ thread: { id: 'thread-1', turns: [] } }));
        async connect() { await onConnect?.(); }
        async resumeThread() { return { id: 'thread-1' }; }
        async startThread() { return { id: 'thread-1' }; }
        clearThreadState = vi.fn();
        async sendTurnAndWait(input: unknown, options?: { beforeDispatch?: () => void; onDispatched?: () => void }) {
            const step = script.shift() ?? { outcome: 'ok' as const };
            await step.beforeWrite?.();
            if (step.outcome === 'prepare-failure') { closeQueue(); throw new Error('preparation failed'); }
            if (step.outcome === 'sync-write-failure') {
                // Exercise the actual sendTurnAndWait → sendTurn → request → stdin.write path.
                // Only the process boundary is fake; the real runner owns catch/finally settlement.
                const actual = new ActualClient();
                Object.assign(actual, { _threadId: 'thread-1', process: { stdin: { writable: true, write: (line: string) => {
                    failingWrites += 1;
                    expect(JSON.parse(line).method).toBe('turn/start');
                    expect(runtimeEvidence.takeContinuation()).toBeUndefined(); // already claimed
                    throw new Error('synchronous stdin write failure');
                } } } });
                try { return await actual.sendTurnAndWait(String(input), options); }
                finally { closeQueue(); }
            }
            options?.beforeDispatch?.();
            turnsSent.push(String(input));
            options?.onDispatched?.();
            if (step.outcome === 'write-failure') { closeQueue(); throw new Error('transport failed before start notification'); }
            eventHandler?.({ type: 'task_started', turn_id: `turn-${turnsSent.length}` });
            if (step.outcome === 'ok') eventHandler?.({ type: 'agent_message', phase: 'final_answer', message: 'fixed', turn_id: `turn-${turnsSent.length}` });
            eventHandler?.(step.outcome === 'overloaded'
                ? { ...OVERLOADED, turn_id: `turn-${turnsSent.length}` }
                : step.outcome === 'codex-too-old' ? { ...CODEX_TOO_OLD, turn_id: `turn-${turnsSent.length}` }
                : step.outcome === 'chatgpt-refused' ? { ...CHATGPT_REFUSED, turn_id: `turn-${turnsSent.length}` }
                : { type: 'task_complete', status: 'completed', turn_id: `turn-${turnsSent.length}` });
            await step.after?.();
            return { aborted: false };
        }
        abortPreparedTurn = vi.fn();
        abortTurnWithFallback = vi.fn(async () => ({ forcedRestart: false }));
        interruptTurn = vi.fn(async () => {});
        prepareProtectedTurn = vi.fn(() => ({ release: vi.fn() }));
        endInputAndAwaitExit = vi.fn(async () => {});
        reconnectAndResumeThread = reconnects;
        setGoal = vi.fn();
        clearGoal = vi.fn();
        disconnect = vi.fn(async () => {});
        dispose = vi.fn(async () => {});
    } };
});

let onConnect: (() => Promise<void>) | null = null;
let onUserMessage: ((message: { content: { type: 'text'; text: string } }) => unknown) | null = null;
const rpc = new Map<string, (params: unknown) => unknown>();
const sessionEvents: { message?: string }[] = [];
let sessionMetadata: Record<string, unknown> = { path: '/workspace/project', codexThreadId: 'thread-1' };

function sessionStub() {
    let evidenceEnabled = false;
    const evidence = runtimeEvidence = new TurnInputEvidence('runtime-test', envelope => { if (evidenceEnabled) protocolMessages.push(envelope); });
    return {
        inputEvidence: evidence,
        configureInputQueue: vi.fn((queue: InstanceType<typeof import('@/utils/MessageQueue2').MessageQueue2>, _mode: string, enabled: boolean) => {
            evidenceEnabled = enabled;
            queue.setInputValidator(input => !input.continuation || evidence.isContinuationCurrent(input.continuation));
        }),
        setInputSteerAvailable: vi.fn(),
        setPendingInputEvidence: (batch: EvidenceBatch | null) => evidence.setPending(batch),
        queueInput: (message: UserMessage) => ({ ref: { kind: 'rest', serverMessageId: message.serverMessageId ?? 'test-input', serverSeq: message.serverSeq ?? 1 } }),
        sessionId: 'sess-1',
        runtimeId: 'runtime-test',
        awaitMessageAck: vi.fn(async () => ({ ok: true })),
        sendSessionEvent: vi.fn((event: { message?: string }) => { sessionEvents.push(event); }),
        sendSessionProtocolMessage: vi.fn((envelope: typeof protocolMessages[number]) => {
            if (!evidenceEnabled && (envelope.ev.t === 'turn-input-evidence' || envelope.ev.t === 'hub-input-admission')) return;
            protocolMessages.push(evidenceEnabled ? evidence.stamp(envelope) : envelope);
            const ev = envelope.ev;
            if (ev?.t === 'channel-ready') queueMicrotask(() => {
                void rpc.get('channel-authorize')?.({ requestId: ev.requestId, expectedRuntimeId: 'runtime-test', nonce: ev.nonce, decision: 'allow' });
            });
        }),
        sendStreamDelta: vi.fn(),
        sendProviderUsageEvent: vi.fn(),
        uploadLocalImageAttachmentEnvelope: vi.fn(),
        updateMetadata: vi.fn((fn: (m: Record<string, unknown>) => Record<string, unknown>) => {
            sessionMetadata = fn(sessionMetadata);
        }),
        getMetadata: vi.fn(() => sessionMetadata),
        updateAgentState: vi.fn(),
        onUserMessage: vi.fn((handler: NonNullable<typeof onUserMessage>) => { onUserMessage = handler; }),
        onFileEvent: vi.fn(),
        on: vi.fn(),
        hasTitle: vi.fn(() => true),
        skipExistingMessages: vi.fn(),
        capRuntimeProcessedSeq: vi.fn(),
        suppressNextArchiveSignal: vi.fn(),
        trackAttachmentDownload: vi.fn(),
        drainAttachmentsForUserMessage: vi.fn(async () => []),
        rpcHandlerManager: {
            registerHandler: vi.fn((name: string, handler: (params: unknown) => unknown) => { rpc.set(name, handler); }),
        },
        keepAlive: vi.fn(),
        sendSessionDeath: vi.fn(),
        flush: vi.fn(async () => {}),
        close: vi.fn(async () => {}),
    };
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
let getOrCreateSession: ReturnType<typeof vi.fn>;
const closeQueue = () => { queues[0]!.close(); };

describe('automatic continuation after a capacity failure', () => {
    beforeEach(() => {
        protocolMessages.length = 0; queues.length = 0; sessionEvents.length = 0; rpc.clear(); turnsSent = []; failingWrites = 0; script = []; eventHandler = null; onUserMessage = null; reportCapacityFailure.mockClear();
        codexSelfUpdate.update.mockClear(); codexSelfUpdate.markRunning.mockClear(); reconnects.mockClear(); runningCodex.version = null;
        sessionMetadata = { path: '/workspace/project', codexThreadId: 'thread-1' };
        // Run from inside a Saycode session, the runner would otherwise pick up that
        // session's own lesson host, reconnect target and sandbox settings, and never exit.
        for (const key of Object.keys(process.env)) {
            if (key !== 'HAPPY_HOME_DIR' && /^(HAPPY|SAYCODE|APLUS|CODEX)_/.test(key)) vi.stubEnv(key, undefined);
        }
        vi.stubEnv('HAPPY_INPUT_EVIDENCE', '1'); // These receipt tests explicitly consume evidence.
    });
    afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

    async function run(seed: () => Promise<void>, afterCapture?: () => void) {
        const { runCodex } = await import('@/codex/runCodex');
        const { ApiClient } = await import('@/api/api');
        const stub = sessionStub();
        const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue('/workspace/project');
        getOrCreateSession = vi.fn(async () => ({
            id: 'sess-1', seq: 0, encryptionKey: new Uint8Array(32).fill(7),
            encryptionVariant: 'dataKey', metadata: sessionMetadata, metadataVersion: 0,
            agentState: null, agentStateVersion: 0,
        }));
        const createSpy = vi.spyOn(ApiClient, 'create').mockResolvedValue({
            getOrCreateMachine: vi.fn(async () => { afterCapture?.(); return { id: 'machine-test' }; }),
            getOrCreateSession,
            sessionSyncClient: vi.fn(() => stub),
            push: vi.fn(() => ({ sendToAllDevices: vi.fn() })),
        } as never);
        onConnect = seed;
        try {
            await runCodex({ principal: { kind: 'account', credentials: { token: 't', secret: new Uint8Array(32) } as never } });
            return stub;
        } finally {
            createSpy.mockRestore();
            cwdSpy.mockRestore();
        }
    }

    const continuations = () => turnsSent.filter(text => text.includes(CODEX_CAPACITY_CONTINUE_PROMPT));
    const notices = () => sessionEvents.filter(e => e.message?.includes('at capacity') && e.message.includes('continuing automatically'));

    it.each([undefined, '0', 'true', '1'])('T2RT-23 requires explicit evidence opt-in (%s)', async optIn => {
        vi.stubEnv('HAPPY_INPUT_EVIDENCE', optIn);
        script = [{ outcome: 'ok', after: closeQueue }];
        const stub = await run(async () => { queues[0]!.push('hello', { permissionMode: 'default' } as never); });
        expect(stub.configureInputQueue).toHaveBeenCalledWith(expect.anything(), 'remote', optIn === '1');
        const start = protocolMessages.find(event => event.ev.t === 'turn-start')!;
        expect('inputEvidence' in start.ev).toBe(optIn === '1');
    }, 60_000);

    it.each(['0', '1'])('T2RT-26 captures Codex %s before startup environment changes', async initial => {
        vi.stubEnv('HAPPY_INPUT_EVIDENCE', initial);
        script = [{ outcome: 'ok', after: closeQueue }];
        const stub = await run(async () => { queues[0]!.push('hello', { permissionMode: 'default' } as never); },
            () => { process.env.HAPPY_INPUT_EVIDENCE = initial === '1' ? '0' : '1'; });
        expect(stub.configureInputQueue).toHaveBeenCalledWith(expect.anything(), 'remote', initial === '1');
        expect((getOrCreateSession.mock.calls[0] as any)[0].metadata.inputEvidenceEnabled).toBe(initial === '1' ? true : undefined);
    }, 60_000);

    it.each([undefined, '0'])('T2RT-26 restores Codex session opt-in with override %s', async override => {
        vi.stubEnv('HAPPY_INPUT_EVIDENCE', override);
        vi.stubEnv('HAPPY_RECONNECT_SESSION_ID', 'sess-1');
        vi.stubEnv('HAPPY_RECONNECT_ENCRYPTION_KEY', Buffer.alloc(32).toString('base64'));
        vi.stubEnv('HAPPY_RECONNECT_ENCRYPTION_VARIANT', 'legacy');
        vi.stubEnv('HAPPY_RECONNECT_SEQ', '0');
        vi.stubEnv('HAPPY_RECONNECT_METADATA_VERSION', '1');
        vi.stubEnv('HAPPY_RECONNECT_AGENT_STATE_VERSION', '1');
        vi.stubEnv('HAPPY_RECONNECT_SNAPSHOT', Buffer.from(JSON.stringify({ metadata: { path: '/workspace/project',
            codexThreadId: 'thread-1', inputEvidenceEnabled: true }, seq: 0, metadataVersion: 1, agentStateVersion: 1 })).toString('base64'));
        script = [{ outcome: 'ok', after: closeQueue }];
        const stub = await run(async () => { queues[0]!.push('hello', { permissionMode: 'default' } as never); });
        expect(stub.configureInputQueue).toHaveBeenCalledWith(expect.anything(), 'remote', override !== '0');
    }, 60_000);

    it('T2RT-06 settles the original retry when the actual stdin.write throws after claim', async () => {
        script = [{ outcome: 'overloaded' }, { outcome: 'sync-write-failure' }];
        await run(async () => {
            queues[0]!.pushIsolated('original A', { permissionMode: 'default' } as never, undefined, undefined, undefined, undefined,
                { ref: { kind: 'rest', serverMessageId: 'A', serverSeq: 1 } });
        });
        const start = protocolMessages.find(event => event.ev.t === 'turn-start')!;
        expect(failingWrites).toBe(1);
        expect(runtimeEvidence.snapshot(start.turn)).toMatchObject({ terminal: true, continuation: { state: 'cancelled' } });
        expect(protocolMessages.at(-1)?.ev).toMatchObject({ t: 'turn-input-evidence', inputEvidence: {
            turnId: start.turn, terminal: true, continuation: { state: 'cancelled' },
        } });
        expect(protocolMessages.filter(event => event.ev.t === 'turn-start')).toHaveLength(1);
        expect(turnsSent).toHaveLength(1);
    }, 60_000);
    it('T2RT-22 settles the original root when a written retry fails before task_started', async () => {
        script = [{ outcome: 'overloaded' }, { outcome: 'write-failure' }];
        await run(async () => {
            queues[0]!.pushIsolated('original A', { permissionMode: 'default' } as never, undefined, undefined, undefined, undefined,
                { ref: { kind: 'rest', serverMessageId: 'A', serverSeq: 1 } });
        });
        const start = protocolMessages.find(event => event.ev.t === 'turn-start')!;
        const source = runtimeEvidence.snapshot(start.turn)!;
        expect(source).toMatchObject({ terminal: true, coverage: 'incomplete', inputs: [{ kind: 'rest', serverMessageId: 'A', serverSeq: 1 }],
            continuation: { kind: 'codex-capacity', state: 'cancelled' }, incompleteReasons: expect.arrayContaining(['missing-provider-turn']) });
        expect(protocolMessages.filter(event => event.ev.t === 'turn-input-evidence' && event.ev.inputEvidence.rootBatchId === source.rootBatchId
            && event.ev.inputEvidence.terminal)).toHaveLength(1);
        expect(protocolMessages.filter(event => event.ev.t === 'turn-start' || event.ev.t === 'turn-end').map(event => event.ev.t))
            .toEqual(['turn-start', 'turn-end']);
        expect(turnsSent).toHaveLength(2);
    }, 60_000);

    it('T2RT-01 drops a retry replaced while the client prepares its write', async () => {
        script = [{ outcome: 'overloaded' }, { outcome: 'ok', beforeWrite: async () => {
            await Promise.resolve();
            runtimeEvidence.cancelContinuation('replaced');
            queues[0]!.pushIsolated('replacement B', { permissionMode: 'default' } as never, undefined, undefined, undefined, undefined,
                { ref: { kind: 'rest', serverMessageId: 'B', serverSeq: 2 } });
        } }, { outcome: 'ok', after: closeQueue }];
        await run(async () => {
            queues[0]!.pushIsolated('original A', { permissionMode: 'default' } as never, undefined, undefined, undefined, undefined,
                { ref: { kind: 'rest', serverMessageId: 'A', serverSeq: 1 } });
        });
        expect(turnsSent).toHaveLength(2); expect(continuations()).toHaveLength(0);
        expect(turnsSent[1]).toContain('replacement B');
        expect(runtimeEvidence.snapshot(protocolMessages.find(event => event.ev.t === 'turn-start')!.turn)).toMatchObject({ terminal: true, continuation: { state: 'replaced' } });
        expect(protocolMessages.filter(event => event.ev.t === 'turn-start')).toHaveLength(2);
        expect(runtimeEvidence.snapshot()).toMatchObject({ inputs: [{ kind: 'rest', serverMessageId: 'B', serverSeq: 2 }],
            continuation: { kind: 'none' } });
    }, 60_000);
    it.each(['write-failure', 'prepare-failure'] as const)('T2RT-05 witnesses only dispatched REST failures: %s', outcome => {
        script = [{ outcome }];
        return run(async () => {
            queues[0]!.pushIsolated('A', { permissionMode: 'default' } as never, undefined, undefined, undefined, undefined,
                { ref: { kind: 'rest', serverMessageId: 'A', serverSeq: 1 } });
        }).then(() => {
            const starts = protocolMessages.filter(event => event.ev.t === 'turn-start');
            const ends = protocolMessages.filter(event => event.ev.t === 'turn-end');
            expect(starts).toHaveLength(0);
            expect(ends).toHaveLength(0);
            const revision = protocolMessages.find(event => event.ev.t === 'turn-input-evidence');
            if (outcome === 'write-failure') expect(revision).toMatchObject({ ev: { inputEvidence: {
                coverage: 'incomplete', inputs: [], terminal: true, incompleteReasons: ['provider-turn-unmapped'] } } });
            else expect(revision).toBeUndefined();
        });
    }, 60_000);
    it('continues the same thread once the overloaded turn has ended', async () => {
        script = [{ outcome: 'overloaded' }, { outcome: 'ok', after: closeQueue }];
        await run(async () => {
            queues[0]!.pushIsolated('fix the bug', { permissionMode: 'default' } as never, undefined, undefined, undefined, undefined,
                { ref: { kind: 'rest', serverMessageId: 'original-input', serverSeq: 1 } });
        });

        expect(turnsSent).toHaveLength(2);
        expect(turnsSent[0]).toContain('fix the bug');
        expect(turnsSent[1]).toContain(CODEX_CAPACITY_CONTINUE_PROMPT);
        expect(notices()).toHaveLength(1);
        const ends = protocolMessages.filter(event => event.ev.t === 'turn-end');
        expect(ends[0].ev).toMatchObject({ inputEvidence: { terminal: false,
            continuation: { kind: 'codex-capacity', state: 'pending' } } });
        expect(ends[1].ev).toMatchObject({ inputEvidence: { inputCount: 1,
            inputs: [{ kind: 'rest', serverMessageId: 'original-input', serverSeq: 1 }],
            terminal: true, continuation: { kind: 'codex-capacity', state: 'completed' } } });
    }, 60_000);

    it('gives up after the retry budget and leaves the failure to the user', async () => {
        script = [
            { outcome: 'overloaded' },
            { outcome: 'overloaded' },
            { outcome: 'overloaded', after: () => { setTimeout(closeQueue, 200); } },
        ];
        await run(async () => {
            queues[0]!.pushIsolated('fix the bug', { permissionMode: 'default' } as never, undefined, undefined, undefined, undefined,
                { ref: { kind: 'rest', serverMessageId: 'original-input', serverSeq: 1 } });
        });

        expect(turnsSent).toHaveLength(3);
        expect(continuations()).toHaveLength(2);
        expect(notices()).toHaveLength(2);
    }, 60_000);

    it('does not continue on its own once the user has sent something new', async () => {
        script = [
            {
                outcome: 'overloaded',
                after: () => { queueMicrotask(() => queues[0]!.pushIsolated('try another approach', { permissionMode: 'default' } as never)); },
            },
            { outcome: 'ok', after: async () => { await sleep(100); setTimeout(closeQueue, 100); } },
        ];
        await run(async () => {
            queues[0]!.pushIsolated('fix the bug', { permissionMode: 'default' } as never, undefined, undefined, undefined, undefined,
                { ref: { kind: 'rest', serverMessageId: 'original-input', serverSeq: 1 } });
        });

        expect(turnsSent).toHaveLength(2);
        expect(turnsSent[1]).toContain('try another approach');
        expect(continuations()).toHaveLength(0);
    }, 60_000);

    it('does not resume work the user stopped while it was waiting', async () => {
        script = [{
            outcome: 'overloaded',
            after: () => {
                setTimeout(() => { void rpc.get('abort')?.({}); }, 0);
                setTimeout(closeQueue, 200);
            },
        }];
        await run(async () => {
            queues[0]!.pushIsolated('fix the bug', { permissionMode: 'default' } as never, undefined, undefined, undefined, undefined,
                { ref: { kind: 'rest', serverMessageId: 'original-input', serverSeq: 1 } });
        });

        expect(rpc.has('abort')).toBe(true);
        expect(notices()).toHaveLength(1);
        expect(continuations()).toHaveLength(0);
    }, 60_000);
    it('does not resume work stopped between terminal notification and cleanup completion', async () => {
        script = [{
            outcome: 'overloaded',
            after: async () => {
                await rpc.get('abort')?.({});
                setTimeout(closeQueue, 150);
            },
        }];
        await run(async () => {
            queues[0]!.pushIsolated('fix the bug', { permissionMode: 'default' } as never, undefined, undefined, undefined, undefined,
                { ref: { kind: 'rest', serverMessageId: 'original-input', serverSeq: 1 } });
        });
        expect(continuations()).toHaveLength(0);
        expect(notices()).toHaveLength(0);
    }, 60_000);

    it('leaves a failed channel request terminal without an uncorrelated continuation', async () => {
        script = [{ outcome: 'overloaded', after: () => { setTimeout(closeQueue, 150); } }];
        await run(async () => {
            const accepted = await rpc.get('channel-prompt')?.({ text: 'fix the bug', requestId: 'request-1', expectedRuntimeId: 'runtime-test' });
            expect(accepted).toMatchObject({ ok: true, accepted: true });
        });
        expect(protocolMessages.filter(e => e.ev?.t === 'channel-ready')).toHaveLength(1);
        expect(protocolMessages.filter(e => e.ev?.t === 'turn-end')).toContainEqual(expect.objectContaining({ ev: expect.objectContaining({ requestId: 'request-1', status: 'failed' }) }));
        expect(continuations()).toHaveLength(0);
        expect(notices()).toHaveLength(0);
        expect(turnsSent).toHaveLength(1);
    }, 60_000);

    it('still delivers a correlated final answer for a successful channel request', async () => {
        script = [{ outcome: 'ok', after: closeQueue }];
        await run(async () => {
            const accepted = await rpc.get('channel-prompt')?.({ text: 'fix the bug', requestId: 'request-control', expectedRuntimeId: 'runtime-test' });
            expect(accepted).toMatchObject({ ok: true, accepted: true });
        });
        expect(protocolMessages.filter(e => e.ev?.t === 'final-answer')).toContainEqual(expect.objectContaining({ ev: expect.objectContaining({ requestId: 'request-control', text: 'fixed' }) }));
        expect(turnsSent).toHaveLength(1);
    }, 60_000);

    it('removes a continuation when Stop arrives immediately after enqueue', async () => {
        script = [{ outcome: 'overloaded' }];
        let queued = false;
        await run(async () => {
            const queue = queues[0]!;
            const unshift = queue.unshiftIsolated.bind(queue);
            vi.spyOn(queue, 'unshiftIsolated').mockImplementation((...args) => {
                unshift(...args);
                queued = true;
                void rpc.get('abort')?.({});
                setTimeout(closeQueue, 150);
            });
            queue.pushIsolated('fix the bug', { permissionMode: 'default' } as never);
        });
        expect(queued).toBe(true);
        expect(continuations()).toHaveLength(0);
    }, 60_000);

    it('does not dispatch a continuation stopped after dequeue', async () => {
        script = [{ outcome: 'overloaded' }];
        let collected = false;
        await run(async () => {
            const queue = queues[0]!;
            const collect = queue.waitForMessagesAndGetAsString.bind(queue);
            vi.spyOn(queue, 'waitForMessagesAndGetAsString').mockImplementation(async (...args) => {
                const batch = await collect(...args);
                if (batch?.message === CODEX_CAPACITY_CONTINUE_PROMPT) {
                    collected = true;
                    await rpc.get('abort')?.({});
                    setTimeout(closeQueue, 150);
                }
                return batch;
            });
            queue.pushIsolated('fix the bug', { permissionMode: 'default' } as never);
        });
        expect(collected).toBe(true);
        expect(continuations()).toHaveLength(0);
    }, 60_000);

    it('lets accepted user input replace an already dequeued continuation', async () => {
        script = [{ outcome: 'overloaded' }, { outcome: 'ok', after: closeQueue }];
        let collected = false;
        await run(async () => {
            const queue = queues[0]!;
            const collect = queue.waitForMessagesAndGetAsString.bind(queue);
            vi.spyOn(queue, 'waitForMessagesAndGetAsString').mockImplementation(async (...args) => {
                const batch = await collect(...args);
                if (batch?.message === CODEX_CAPACITY_CONTINUE_PROMPT) {
                    collected = true;
                    await onUserMessage!({ content: { type: 'text', text: 'try another approach' } });
                }
                return batch;
            });
            queue.pushIsolated('fix the bug', { permissionMode: 'default' } as never);
        });
        expect(collected).toBe(true);
        expect(turnsSent).toHaveLength(2);
        expect(turnsSent[1]).toContain('try another approach');
        expect(continuations()).toHaveLength(0);
    }, 60_000);

    describe('in an automation run-once session', () => {
        // The daemon's automation marker: the session exits after its turn instead of waiting for input.
        const runOnce = () => run(async () => {});
        beforeEach(() => {
            vi.stubEnv('HAPPY_AUTOMATION_RUN_ONCE', '1');
            vi.stubEnv('HAPPY_INITIAL_PROMPT', 'review the pull request');
        });

        // aplus-dev-studio specs/session-source-metadata — same contract as runClaude: recorded
        // once, and gone from this process's env so the session's own shell does not inherit it.
        it('records the daemon-supplied session source and removes it from the environment', async () => {
            vi.stubEnv('HAPPY_CREATED_BY_SOURCE', 'schedule');
            script = [{ outcome: 'ok' }];
            await runOnce();

            expect(getOrCreateSession).toHaveBeenCalledWith(expect.objectContaining({
                metadata: expect.objectContaining({ source: 'schedule' }),
            }));
            expect(process.env.HAPPY_CREATED_BY_SOURCE).toBeUndefined();
        }, 60_000);

        it('continues a turn that ended at capacity before exiting', async () => {
            script = [{ outcome: 'overloaded' }, { outcome: 'ok' }];
            await runOnce();

            expect(turnsSent).toHaveLength(2);
            expect(turnsSent[0]).toContain('review the pull request');
            expect(turnsSent[1]).toContain(CODEX_CAPACITY_CONTINUE_PROMPT);
            expect(notices()).toHaveLength(1);
        }, 60_000);

        it('retries a turn Codex refused as too old before exiting', async () => {
            script = [{ outcome: 'codex-too-old' }, { outcome: 'ok' }];
            await runOnce();

            expect(codexSelfUpdate.update).toHaveBeenCalledTimes(1);
            expect(turnsSent).toHaveLength(2);
            expect(turnsSent[1]).toContain('review the pull request');
        }, 60_000);

        it('exits once the retry budget is spent, telling the AgentTask server it can retry', async () => {
            script = [{ outcome: 'overloaded' }, { outcome: 'overloaded' }, { outcome: 'overloaded' }];
            await runOnce();

            expect(turnsSent).toHaveLength(3);
            expect(continuations()).toHaveLength(2);
            expect(reportCapacityFailure).toHaveBeenCalledTimes(1);
        }, 60_000);

        it('does not report a failure for a run that recovered', async () => {
            script = [{ outcome: 'overloaded' }, { outcome: 'ok' }];
            await run(async () => {});

            expect(reportCapacityFailure).not.toHaveBeenCalled();
        }, 60_000);

        it('exits without continuing when stopped while the continuation waits', async () => {
            script = [{ outcome: 'overloaded', after: () => { setTimeout(() => { void rpc.get('abort')?.({}); }, 0); } }];
            await runOnce();

            expect(notices()).toHaveLength(1);
            expect(continuations()).toHaveLength(0);
            expect(turnsSent).toHaveLength(1);
        }, 60_000);

        it('exits instead of idling when input that starts no turn replaces the continuation', async () => {
            // `/clear` cancels the continuation like any input, but resets the thread without a turn.
            script = [{ outcome: 'overloaded', after: () => { setTimeout(() => { void onUserMessage!({ content: { type: 'text', text: '/clear' } }); }, 0); } }];
            await runOnce();

            expect(notices()).toHaveLength(1);
            expect(continuations()).toHaveLength(0);
            expect(turnsSent).toHaveLength(1);
            expect(sessionEvents.some(e => e.message === 'Context was reset')).toBe(true);
        }, 60_000);

        it('exits without continuing when stopped after the continuation was dequeued', async () => {
            script = [{ outcome: 'overloaded' }];
            let collected = false;
            await run(async () => {
                const queue = queues[0]!;
                const collect = queue.waitForMessagesAndGetAsString.bind(queue);
                vi.spyOn(queue, 'waitForMessagesAndGetAsString').mockImplementation(async (...args) => {
                    const batch = await collect(...args);
                    if (batch?.message === CODEX_CAPACITY_CONTINUE_PROMPT) {
                        collected = true;
                        await rpc.get('abort')?.({});
                    }
                    return batch;
                });
            });

            expect(collected).toBe(true);
            expect(continuations()).toHaveLength(0);
        }, 60_000);

        it('exits when the continuation is skipped because late work reopened the turn', async () => {
            // Work Codex reports after turn/completed reopens the lifecycle while the continuation waits.
            script = [{
                outcome: 'overloaded',
                after: () => {
                    setTimeout(() => {
                        eventHandler?.({ type: 'task_started', turn_id: 'turn-1' });
                        setTimeout(() => { eventHandler?.({ type: 'task_complete', status: 'completed', turn_id: 'turn-1' }); }, 100);
                    }, 5);
                },
            }];
            const exited = runOnce().then(() => true);
            const settled = await Promise.race([exited, sleep(3_000).then(() => false)]);
            if (!settled) { closeQueue(); await exited; }

            expect(settled).toBe(true);
            expect(notices()).toHaveLength(1);
            expect(continuations()).toHaveLength(0);
            expect(turnsSent).toHaveLength(1);
        }, 60_000);
    });

    describe('Codex CLI too old for the model', () => {
        const updateNotices = () => sessionEvents.filter(e => e.message?.startsWith('Codex CLI'));
        const push = async () => {
            queues[0]!.pushIsolated('fix the bug', { permissionMode: 'default' } as never, undefined, undefined, undefined, undefined,
                { ref: { kind: 'rest', serverMessageId: 'original-input', serverSeq: 1 } });
        };

        it('updates codex, reconnects and sends the same input once more', async () => {
            script = [{ outcome: 'codex-too-old' }, { outcome: 'ok', after: closeQueue }];
            await run(push);

            expect(codexSelfUpdate.update).toHaveBeenCalledTimes(1);
            expect(reconnects).toHaveBeenCalledTimes(1);
            expect(codexSelfUpdate.markRunning).toHaveBeenCalledWith(expect.objectContaining({ text: '0.166.0' }));
            expect(turnsSent).toHaveLength(2);
            expect(turnsSent[0]).toContain('fix the bug');
            expect(turnsSent[1]).toContain('fix the bug');
            expect(updateNotices().map(e => e.message)).toEqual([
                'Codex CLI가 오래되어 자동 업데이트 중입니다. 완료 후 요청을 다시 시도합니다.',
                'Codex CLI 업데이트가 완료되어 요청을 다시 시도합니다.',
            ]);
        }, 60_000);

        it('updates codex for a channel request and asks for it again instead of promising a retry', async () => {
            // A channel request runs once; a queued retry would be refused and dropped without a word.
            script = [{ outcome: 'codex-too-old', after: () => { setTimeout(closeQueue, 150); } }];
            await run(async () => {
                const accepted = await rpc.get('channel-prompt')?.({ text: 'fix the bug', requestId: 'request-1', expectedRuntimeId: 'runtime-test' });
                expect(accepted).toMatchObject({ ok: true, accepted: true });
            });

            expect(codexSelfUpdate.update).toHaveBeenCalledTimes(1);
            expect(codexSelfUpdate.markRunning).toHaveBeenCalledWith(expect.objectContaining({ text: '0.166.0' }));
            expect(turnsSent).toHaveLength(1);
            expect(updateNotices().map(e => e.message)).toEqual([
                'Codex CLI가 오래되어 자동 업데이트 중입니다.',
                'Codex CLI 업데이트가 완료되었습니다. 요청을 다시 보내 주세요.',
            ]);
        }, 60_000);

        it('retries an input only once, even when the retried turn is refused again', async () => {
            script = [{ outcome: 'codex-too-old' }, { outcome: 'codex-too-old', after: closeQueue }];
            await run(push);

            expect(codexSelfUpdate.update).toHaveBeenCalledTimes(1);
            expect(turnsSent).toHaveLength(2);
        }, 60_000);

        it('reports a failed update and does not resend the input', async () => {
            codexSelfUpdate.update.mockRejectedValueOnce(new Error('Codex CLI is still 0.165.0 (running 0.165.0) after codex update'));
            script = [{ outcome: 'codex-too-old', after: closeQueue }];
            await run(push);

            expect(reconnects).not.toHaveBeenCalled();
            expect(turnsSent).toHaveLength(1);
            expect(updateNotices().at(-1)?.message).toBe('Codex CLI 자동 업데이트에 실패했습니다: Codex CLI is still 0.165.0 (running 0.165.0) after codex update');
        }, 60_000);

        it('updates codex when a ChatGPT login refuses a model the running codex is too old for', async () => {
            runningCodex.version = { text: '0.163.0', parts: [0, 163, 0], prerelease: false };
            script = [{ outcome: 'chatgpt-refused' }, { outcome: 'ok', after: closeQueue }];
            await run(push);

            expect(codexSelfUpdate.update).toHaveBeenCalledTimes(1);
            expect(turnsSent).toHaveLength(2);
            expect(updateNotices()[0]?.message).toBe('Codex CLI가 오래되어 자동 업데이트 중입니다. 완료 후 요청을 다시 시도합니다.');
        }, 60_000);

        it('leaves the ChatGPT refusal to the user when the running codex is already new enough', async () => {
            runningCodex.version = { text: '0.171.0', parts: [0, 171, 0], prerelease: false };
            script = [{ outcome: 'chatgpt-refused', after: closeQueue }];
            await run(push);
            expect(codexSelfUpdate.update).not.toHaveBeenCalled();
            expect(turnsSent).toHaveLength(1);
        }, 60_000);

        it('leaves other provider failures to the user', async () => {
            script = [{ outcome: 'overloaded', after: () => { setTimeout(closeQueue, 200); } }];
            await run(push);
            expect(codexSelfUpdate.update).not.toHaveBeenCalled();
        }, 60_000);
    });
});

import { TurnInputEvidence } from '@/api/turnInputEvidence';
/**
 * Saycode specs/prompt-delivery-restructure R2 on Codex: every client-turn block goes in front of the turn input once
 * per thread context, and again after it changed, a turn went without it, the thread context changed (new thread,
 * reconnect, compaction) or a turn did not complete; a lasting block a turn drops is withdrawn with one note. Driven through the real
 * consumer loop with only the app-server client, the API and the process boundary faked (runCodex.goalPause.test.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExecSyncOptions } from 'node:child_process';
import { wrapClientTurnPrompt } from '@slopus/happy-wire';
import { withdrawnInstructionsNote } from '@/prompt/turnPromptDelivery';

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



type Turn = { message: string; mode: Record<string, unknown>; aborted?: boolean; contextChangesBefore?: boolean };
let turns: Turn[] = [];
let sent: string[] = [];
let developerInstructions: Array<string | null> = [];
let contextEpoch = 0;

vi.mock('@/codex/codexAppServerClient', () => ({ CodexAppServerClient: class {
    threadId = 'thread-1';
    threadContext = () => `thread-1:${contextEpoch}`;
    enableUsageAccountObservation = vi.fn();
    proxyUsageForResponse = () => null;
    setCuaShadow = () => {};
    setEventHandler = vi.fn();
    setApprovalHandler = vi.fn();
    setIntegrationNoticeHandler = vi.fn();
    setUserInputHandler = vi.fn();
    supportsGoalActions = () => false;
    hasActiveThread = () => true;
    readThread = vi.fn(async () => ({ thread: { id: 'thread-1', turns: [] } }));
    async connect() { pushTurn(0); }
    async resumeThread(opts?: { developerInstructions?: string | null }) { developerInstructions.push(opts?.developerInstructions ?? null); return { id: 'thread-1' }; }
    async startThread(opts?: { developerInstructions?: string | null }) { developerInstructions.push(opts?.developerInstructions ?? null); return { id: 'thread-1' }; }
    clearThreadState = vi.fn();
    async sendTurnAndWait(prompt: string) {
        const index = sent.length;
        sent.push(prompt);
        const turn = turns[index];
        if (turns[index + 1]?.contextChangesBefore) contextEpoch += 1;
        if (index + 1 < turns.length) pushTurn(index + 1);
        else queues.at(-1)!.close();
        return { aborted: turn?.aborted === true };
    }
    abortPreparedTurn = vi.fn();
    abortTurnWithFallback = vi.fn(async () => ({ forcedRestart: false }));
    interruptTurn = vi.fn(async () => {});
    prepareProtectedTurn = vi.fn(() => ({ release: vi.fn() }));
    endInputAndAwaitExit = vi.fn(async () => {});
    reconnectAndResumeThread = vi.fn(async () => ({ id: 'thread-1' }));
    disconnect = vi.fn(async () => {});
    dispose = vi.fn(async () => {});
} }));

function pushTurn(index: number) {
    const turn = turns[index];
    queues.at(-1)!.push(turn.message, turn.mode as never);
}

let sessionMetadata: Record<string, unknown> = { path: '/workspace/project', codexThreadId: 'thread-1' };
const rpc = new Map<string, (params: unknown) => unknown>();
const agentStates: Record<string, unknown>[] = [];

function sessionStub() {
    return {
        inputEvidence: new TurnInputEvidence('runtime-test', () => {}),
        configureInputQueue: vi.fn((queue: InstanceType<typeof import('@/utils/MessageQueue2').MessageQueue2>) => {
            queue.setInputValidator(() => true);
        }),
        setInputSteerAvailable: vi.fn(),
        setPendingInputEvidence: vi.fn(),
        queueInput: () => ({ ref: { kind: 'rest', serverMessageId: 'x', serverSeq: 1 } }),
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
        updateAgentState: vi.fn((fn: (s: Record<string, unknown>) => Record<string, unknown>) => { agentStates.push(fn({})); }),
        onUserMessage: vi.fn(),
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


describe('Codex carry-over client-turn blocks', () => {
    const memory = wrapClientTurnPrompt('PERSONAL MEMORY')!;
    const guide = wrapClientTurnPrompt('APP GUIDE')!;
    const token = (block: string) => block.split('\n')[0].replace('<!-- saycode:client-turn-prompt:', '').replace(':start -->', '');
    // The guide belongs to its turn (turnOnlyPromptTokens); the memory stays in force once delivered.
    const withMemory = { permissionMode: 'default', saycodeSystemPromptEnabled: true, appendSystemPrompt: `USER CONTEXT\n\n${guide}\n\n${memory}`, turnOnlyPromptTokens: [token(guide)] };

    beforeEach(() => {
        queues.length = 0; rpc.clear(); agentStates.length = 0; sent = []; developerInstructions = []; turns = []; contextEpoch = 0;
        sessionMetadata = { path: '/workspace/project', codexThreadId: 'thread-1' };
        for (const key of Object.keys(process.env)) {
            if (key !== 'HAPPY_HOME_DIR' && /^(HAPPY|SAYCODE|APLUS|CODEX)_/.test(key)) vi.stubEnv(key, undefined);
        }
    });
    afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

    async function run(list: Turn[]) {
        turns = list;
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
        try {
            await runCodex({ principal: { kind: 'account', credentials: { token: 't', secret: new Uint8Array(32) } as never } });
        } finally {
            createSpy.mockRestore();
            cwdSpy.mockRestore();
        }
        return sent;
    }

    it('keeps lasting blocks in the thread’s developer instructions and sends a one-turn block with its turn (R2)', async () => {
        expect(await run([
            { message: 'one', mode: withMemory },
            { message: 'two', mode: withMemory },
            { message: 'three', mode: withMemory },
        ])).toEqual([`${guide}\n\none`, 'two', 'three']);
        expect(developerInstructions.at(-1)).toContain(memory);
        expect(developerInstructions.at(-1)).not.toContain(guide);
    }, 20_000);

    it('withdraws a lasting block a later turn drops without changing the developer instructions', async () => {
        expect(await run([
            { message: 'one', mode: withMemory },
            { message: 'two', mode: { ...withMemory, appendSystemPrompt: 'USER CONTEXT' } },
        ])).toEqual([`${guide}\n\none`, `${withdrawnInstructionsNote([memory])}\n\ntwo`]);
        expect(developerInstructions).toHaveLength(1);
    }, 20_000);

    it('sends the one-turn block again once the thread context changed (new thread, reconnect, compaction)', async () => {
        expect(await run([
            { message: 'one', mode: withMemory },
            { message: 'two', mode: withMemory, contextChangesBefore: true },
            { message: 'three', mode: withMemory },
        ])).toEqual([`${guide}\n\none`, `${guide}\n\ntwo`, 'three']);
    }, 20_000);

    it('does not count an interrupted turn as delivered', async () => {
        expect(await run([
            { message: 'one', mode: withMemory, aborted: true },
            { message: 'two', mode: withMemory },
            { message: 'three', mode: withMemory },
        ])).toEqual([`${guide}\n\none`, `${guide}\n\ntwo`, 'three']);
    }, 20_000);
});

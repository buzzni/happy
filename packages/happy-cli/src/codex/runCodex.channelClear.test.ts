/**
 * Channel input is never read as Codex session control — driven through the real consumer loop.
 *
 * `shouldHandleCodexClear` has its own unit tests, but nothing proved that `runCodex` *uses* it:
 * replacing the call with the ungated `isCodexClearText(message.message)` passed the entire suite.
 * That mutation lets an external sender wipe a session's Codex thread with seven characters, and
 * the daemon advertises `codex`, so the path is reachable today.
 *
 * So this drives the real runner: the real `MessageQueue2`, the real channel RPC handlers, the
 * real acceptance and approval, the real gate. Only the things that would reach the network, a
 * process, or a provider are faked (Saycode specs/desktop-messenger-channels — R1/R5).
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stageDeferredContinuationContext } from '@/utils/deferredContinuationContext';
import { catalogCodexSkills } from './codexSkillCatalog';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExecSyncOptions } from 'node:child_process';
import { logger } from '@/ui/logger';
import { buildReconnectSessionEnvironment, RECONNECT_FRESH_LAUNCH_ENV } from '@/daemon/reconnectSessionEnv';
import type { Metadata, UserMessage } from '@/api/types';
import { consumeLocalCodexSkillPermit } from '@/daemon/controlClient';

vi.mock('@/utils/broadKillShims', () => ({ installBroadKillShims: vi.fn() }));

/** Only that one command: a prefix would let any future `codex …` call be answered by a fake. */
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
vi.mock('@/daemon/controlClient', () => ({ notifyDaemonSessionStarted: vi.fn(async () => {}), consumeLocalCodexSkillPermit: vi.fn(async () => false) }));
vi.mock('@/daemon/run', () => ({ initialMachineMetadata: {} }));
vi.mock('./codexSelfUpdate', async (importOriginal) => ({
    ...await importOriginal<typeof import('./codexSelfUpdate')>(),
    createCodexSelfUpdater: () => ({
        get runningVersion() {
            return (async () => {
                if (stopDuringUpgrade === 'version') await rpc.get('abort')?.({});
                return null;
            })();
        },
        update: vi.fn(async () => {
            codexUpdatesStarted++;
            if (stopDuringUpgrade === 'install') await rpc.get('abort')?.({});
            return { text: '0.166.0' };
        }),
        markRunning: vi.fn(),
    }),
}));
vi.mock('@/memory/codexRecallHost', () => ({ prepareCodexRecallHost: vi.fn(async () => null), buildCodexMemoryReferenceBlock: (text: string) => text }));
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

/** What the fake app-server client did, so a scenario can assert on real effects. */
const clientLog: string[] = [];
let threadId: string | null = 'thread-before';
let onConnect: (() => Promise<void>) | null = null;
let onListSkills: ((cwd: string) => Promise<unknown>) | null = null;
let personalSkillLogin = true;
let firstTurnNeedsUpgrade = false;
let goalSetup: 'auto' | 'auto-stop' | 'empty' | 'stop' | 'fail' | null = null;
let stopDuringUpgrade: 'version' | 'install' | 'retry-queued' | null = null;
let codexUpdatesStarted = 0;
let turnsSent: { text: string; skillInputs?: unknown }[] = [];

vi.mock('@/codex/codexAppServerClient', () => ({
    CodexAppServerClient: class {
        enableUsageAccountObservation = vi.fn();
        proxyUsageForResponse = () => null;
        setCuaShadow = () => {};
        private eventHandler?: (message: unknown) => void;
        setEventHandler = (handler: (message: unknown) => void) => { this.eventHandler = handler; };
        setApprovalHandler = vi.fn();
        setIntegrationNoticeHandler = vi.fn();
        setUserInputHandler = vi.fn();
        authRecoverySource = 'cli-login';
        enableLocalSkillProviderCheck = vi.fn();
        hasPersonalSkillLogin = async () => personalSkillLogin;
        isConnected = true;
        supportsGoalActions = () => false;
        get threadId() { return threadId; }
        hasActiveThread = () => threadId !== null;
        threadContext = () => 'thread-context';
        readThread = vi.fn(async () => ({ thread: { id: threadId ?? 'thread-x', turns: [] } }));
        async connect() { await onConnect?.(); }
        async listSkills(cwd: string) { return onListSkills?.(cwd); }
        async injectItems({ items }: { items: { content: { text: string }[] }[] }) {
            clientLog.push('inject ' + items[0]?.content[0]?.text);
            if (goalSetup === 'fail') throw new Error('offline');
        }
        async resumeThread() { if (goalSetup === 'stop') await rpc.get('abort')?.({}); clientLog.push('resumeThread'); return { threadId, model: 'test-model' }; }
        async startThread() { threadId = 'thread-after'; clientLog.push('startThread'); return { threadId, model: 'test-model' }; }
        clearThreadState = vi.fn(() => { clientLog.push('clearThreadState'); threadId = null; });
        async sendTurnAndWait(input: unknown, options?: { beforeDispatch?: () => void; onDispatched?: () => void; onCompletionObservationSettled?: () => void }) {
            try {
                options?.beforeDispatch?.();
                options?.onDispatched?.();
                const text = typeof input === 'object' && input !== null && 'text' in input
                    ? String((input as { text: unknown }).text) : String(input);
                turnsSent.push({ text, skillInputs: options && (options as { extraInputItems?: unknown }).extraInputItems });
                clientLog.push('sendTurnAndWait');
                if (firstTurnNeedsUpgrade && turnsSent.length === 1) {
                    this.eventHandler?.({ type: 'task_complete', status: 'failed', error: 'This model requires a newer version of Codex' });
                }
                return { ok: true };
            } finally { options?.onCompletionObservationSettled?.(); }
        }
        abortPreparedTurn = vi.fn();
        abortTurnWithFallback = vi.fn(async () => {
            if (goalSetup === 'auto-stop') await new Promise<void>(resolve => setImmediate(() => {
                clientLog.push('stop-end');
                resolve();
            }));
            return { forcedRestart: false };
        });
        interruptTurn = vi.fn(async () => {});
        prepareProtectedTurn = vi.fn(() => ({ release: vi.fn() }));
        endInputAndAwaitExit = vi.fn(async () => {});
        reconnectAndResumeThread = vi.fn(async () => ({ id: threadId }));
        automaticGoalTurn?: Promise<void>;
        setGoal = vi.fn(({ objective }) => {
            clientLog.push('setGoal');
            if (goalSetup === 'auto' || goalSetup === 'auto-stop') {
                this.eventHandler?.({ type: 'task_started', turn_id: 'auto' });
                this.automaticGoalTurn = new Promise<void>(resolve => setImmediate(() => {
                    if (goalSetup === 'auto-stop') void rpc.get('abort')?.({});
                    clientLog.push('goal-end');
                    this.eventHandler?.({ type: 'task_complete', status: 'completed', turn_id: 'auto' });
                    this.automaticGoalTurn = undefined;
                    resolve();
                }));
            }
            return { goal: { threadId, objective, status: 'active' } };
        });
        clearGoal = vi.fn(() => { clientLog.push('clearGoal'); return { cleared: goalSetup !== 'empty' }; });
        disconnect = vi.fn(async () => { clientLog.push('disconnect'); });
        dispose = vi.fn(async () => {});
    },
}));

const rpc = new Map<string, (params: unknown) => Promise<unknown> | unknown>();
const protocolMessages: unknown[] = [];
const sessionEvents: unknown[] = [];
let receiveUserMessage: ((message: UserMessage) => void) | null = null;
let sessionMetadata: Record<string, unknown> = { path: '/workspace/project', codexThreadId: 'thread-before' };

function sessionStub() {
    return {
        configureInputQueue: vi.fn(), setInputSteerAvailable: vi.fn(), setPendingInputEvidence: vi.fn(),
        queueInput: vi.fn(() => ({ ref: { kind: 'unidentified', runtimeInputId: 'test-input' } })),
        inputEvidence: { attempt: vi.fn(() => ({ settle: vi.fn() })), commitPending: vi.fn(() => true), cancelPendingDispatch: vi.fn(), cancelContinuation: vi.fn(), continuePending: vi.fn(), takeContinuation: vi.fn() },
        sessionId: 'sess-1',
        runtimeId: 'runtime-test',
        awaitMessageAck: vi.fn(async () => ({ ok: true })),
        sendSessionEvent: vi.fn((event: unknown) => {
            sessionEvents.push(event);
            if (stopDuringUpgrade === 'retry-queued' && (event as { message?: string })?.message === 'Codex CLI 업데이트가 완료되어 요청을 다시 시도합니다.') {
                void rpc.get('abort')?.({});
            }
        }),
        sendSessionProtocolMessage: vi.fn((envelope: unknown) => {
            protocolMessages.push(envelope);
            // `channel-ready` is raised at the dispatch boundary, not at accept time. Core answers
            // it out of band, so the harness does too rather than trying to pre-answer it.
            const ev = (envelope as { ev?: { t?: string; requestId?: string; nonce?: string } }).ev;
            if (ev?.t === 'channel-ready' && ev.requestId && ev.nonce) {
                const { requestId, nonce } = ev;
                queueMicrotask(() => {
                    void rpc.get('channel-authorize')?.({
                        requestId, expectedRuntimeId: 'runtime-test', nonce, decision: 'allow',
                    });
                });
            }
        }),
        sendStreamDelta: vi.fn(),
        sendProviderUsageEvent: vi.fn(),
        uploadLocalImageAttachmentEnvelope: vi.fn(),
        updateMetadata: vi.fn((fn: (m: Record<string, unknown>) => Record<string, unknown>) => {
            sessionMetadata = fn(sessionMetadata);
        }),
        getMetadata: vi.fn(() => sessionMetadata),
        updateAgentState: vi.fn(),
        onUserMessage: vi.fn((handler: (message: UserMessage) => void) => { receiveUserMessage = handler; }),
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
        keepAlive: vi.fn((busy: boolean) => { if (!busy && goalSetup === 'auto') clientLog.push('idle'); }),
        sendSessionDeath: vi.fn(),
        flush: vi.fn(async () => {}),
        close: vi.fn(async () => {}),
    };
}

describe('the real Codex consumer loop', () => {
    beforeEach(() => {
        queues.length = 0; clientLog.length = 0; protocolMessages.length = 0; sessionEvents.length = 0;
        turnsSent = []; rpc.clear(); threadId = 'thread-before'; onConnect = null; onListSkills = null;
        personalSkillLogin = true;
        firstTurnNeedsUpgrade = false;
        goalSetup = null;
        stopDuringUpgrade = null;
        codexUpdatesStarted = 0;
        vi.mocked(consumeLocalCodexSkillPermit).mockReset().mockResolvedValue(false);
        sessionMetadata = { path: '/workspace/project', codexThreadId: 'thread-before' };
        vi.mocked(logger.warn).mockClear();
        for (const key of Object.keys(process.env)) {
            if (key.startsWith('HAPPY_RECONNECT_') || key.startsWith('HAPPY_FORK')
                || key.startsWith('HAPPY_INITIAL_') || key.startsWith('HAPPY_CREATED_BY')) delete process.env[key];
        }
    });
    afterEach(() => { vi.unstubAllEnvs(); });

    async function run(seed: () => Promise<void>, cwd = '/workspace/project', startedBy?: 'daemon') {
        const { runCodex } = await import('@/codex/runCodex');
        const { ApiClient } = await import('@/api/api');
        const stub = sessionStub();
        const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(cwd);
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
        onConnect = seed;
        const signals = ['SIGTERM', 'SIGINT'] as const;
        const initialSignalListeners = signals.map(signal => new Set(process.listeners(signal)));
        try {
            await runCodex({ startedBy, principal: { kind: 'account', credentials: { token: 't', secret: new Uint8Array(32) } as never } });
        } finally {
            createSpy.mockRestore();
            cwdSpy.mockRestore();
            signals.forEach((signal, index) => {
                for (const listener of process.listeners(signal)) {
                    if (!initialSignalListeners[index].has(listener)) process.removeListener(signal, listener as NodeJS.SignalsListener);
                }
            });
        }
        expect(vi.mocked(logger.warn).mock.calls.filter(([message]) => message === 'Error in codex session:')
            .map(([, error]) => error instanceof Error ? error.stack : error)).toEqual([]);
        return { stub };
    }

    /**
     * Drive a channel turn through the *real* RPCs: accept it, then answer the approval the
     * runner asks for with the nonce it actually minted. Nothing here short-circuits
     * `prepareExecution`/`beginExecution` — the approval round is the real one.
     */
    /**
     * Accept a channel turn through the *real* RPC. The approval that follows is answered by the
     * session stub when the runner actually asks for it — at the dispatch boundary, which is the
     * only place `prepareExecution` runs. Nothing here short-circuits the approval round.
     */
    async function sendChannelTurn(text: string, requestId: string) {
        const accept = await rpc.get('channel-prompt')!({ text, requestId, expectedRuntimeId: 'runtime-test' });
        expect(accept, `channel-prompt refused ${requestId}`).toMatchObject({ ok: true, accepted: true });
    }

    /** The clear branch's own announcement — the effect nothing else in the loop produces. */
    function resetAnnouncements(): unknown[] {
        return sessionEvents.filter(e =>
            typeof e === 'object' && e !== null && (e as { message?: unknown }).message === 'Context was reset');
    }

    /** The approval actually happened, rather than the turn having skipped it. */
    function expectApproved(requestId: string) {
        const ready = protocolMessages
            .map(m => (m as { ev?: { t?: string; requestId?: string } }).ev)
            .filter(ev => ev?.t === 'channel-ready' && ev.requestId === requestId);
        expect(ready, `no channel-ready for ${requestId}`).toHaveLength(1);
    }

    it.each([true, false])('delivers a precreated session initial prompt once only for a fresh launch (%s)', async fresh => {
        sessionMetadata = { path: '/workspace/project', flavor: 'codex' };
        const reconnect = buildReconnectSessionEnvironment({
            sessionId: 'sess-1', encryption: { encryptionKey: new Uint8Array(32).fill(7), encryptionVariant: 'dataKey', seq: 0, metadataVersion: 1, agentStateVersion: 1 },
            serverSnapshot: { metadata: sessionMetadata as Metadata, seq: 0, metadataVersion: 1, agentStateVersion: 1 }, baselineSeq: 0,
        });
        for (const [key, value] of Object.entries(reconnect)) vi.stubEnv(key, value);
        if (fresh) vi.stubEnv(RECONNECT_FRESH_LAUNCH_ENV, '1');
        vi.stubEnv('HAPPY_INITIAL_PROMPT', 'start this owned conversation');
        vi.stubEnv('HAPPY_INITIAL_PROMPT_LOCAL_ID', 'owned-first-prompt');
        const { stub } = await run(async () => { queues[0]!.close(); });
        expect(turnsSent).toHaveLength(fresh ? 1 : 0);
        if (fresh) {
            expect(turnsSent[0].text).toContain('start this owned conversation');
            expect(stub.sendSessionProtocolMessage).toHaveBeenCalledWith(
                expect.objectContaining({ role: 'user', ev: { t: 'text', text: 'start this owned conversation' } }), 'owned-first-prompt');
        }
        expect(protocolMessages.filter(m => (m as { role?: string }).role === 'user')).toHaveLength(fresh ? 1 : 0);
        expect(process.env.HAPPY_INITIAL_PROMPT).toBeUndefined();
        expect(process.env.HAPPY_INITIAL_PROMPT_LOCAL_ID).toBeUndefined();
        expect(process.env[RECONNECT_FRESH_LAUNCH_ENV]).toBeUndefined();
    }, 60_000);

    /** Step A: the harness itself. Nothing below means anything if this cannot run one turn. */
    it('consumes one local message, takes a turn, and ends when the queue closes', async () => {
        await run(async () => {
            const queue = queues[0]!;
            queue.pushIsolated('hello', { permissionMode: 'default' } as never);
            queue.close();
        });

        expect(turnsSent).toHaveLength(1);
        expect(clientLog).toContain('sendTurnAndWait');
    }, 60_000);

    /**
     * S1 — the property the whole contract exists for. A channel `/clear` is ordinary text to
     * Codex: it must reach the provider as a turn and must not reset anything.
     */
    it('does not let a channel /clear reset the Codex thread', async () => {
        await run(async () => {
            await sendChannelTurn('/clear', 'req-clear');
            queues[0]!.close();
        });

        expectApproved('req-clear');
        // The reset itself, and the durable record of it. `startThread` is not part of the
        // judgement: this harness's client starts one for an ordinary turn too, and asserting on
        // it would be asserting on the fake rather than on the reset.
        expect(clientLog).not.toContain('clearThreadState');
        expect(resetAnnouncements()).toEqual([]);
        // And it was not silently dropped either — it ran as a turn.
        expect(turnsSent).toHaveLength(1);
    }, 60_000);

    /**
     * S2 — the control. "clearThreadState was not called" means nothing unless a local `/clear`
     * does call it through this same harness.
     */
    it('does not reset the thread when a selected skill on /clear cannot be resolved', async () => {
        await run(async () => {
            expect(await rpc.get('codex-skill:status')?.({})).toEqual({ version: 1 });
            const queue = queues[0]!;
            queue.pushIsolated('/clear', { permissionMode: 'default', skill: { ref: 'a'.repeat(64), messageId: 'selected' } } as never);
            queue.close();
        });
        expect(clientLog).not.toContain('clearThreadState');
        expect(turnsSent).toHaveLength(0);
        expect(sessionEvents).toContainEqual(expect.objectContaining({ type: 'message', isError: true }));
        expect(protocolMessages).toContainEqual(expect.objectContaining({ ev: { t: 'turn-end', status: 'failed' } }));
    }, 60_000);

    it.each(['version', 'install', 'retry-queued'] as const)('does not restart ordinary input stopped during upgrade at %s', async stop => {
        firstTurnNeedsUpgrade = true;
        stopDuringUpgrade = stop;
        await run(async () => {
            receiveUserMessage!({ role: 'user', content: { type: 'text', text: '중단할 일반 요청' }, meta: {} });
            await vi.waitFor(() => expect(queues[0]?.size()).toBe(1));
            queues[0]!.close();
        });
        expect(turnsSent).toHaveLength(1);
        expect(codexUpdatesStarted).toBe(stop === 'version' ? 0 : 1);
    });

    it.skipIf(process.platform !== 'darwin').each([
        { permitted: true, losesLogin: false, upgrade: false, stop: null },
        { permitted: false, losesLogin: false, upgrade: false, stop: null },
        { permitted: true, losesLogin: true, upgrade: false, stop: null },
        { permitted: true, losesLogin: false, upgrade: true, stop: null },
        { permitted: true, losesLogin: false, upgrade: true, stop: 'install' as const },
        { permitted: true, losesLogin: false, upgrade: true, stop: 'version' as const },
        { permitted: true, losesLogin: false, upgrade: true, stop: 'retry-queued' as const },
    ])('checks the local skill at dispatch (permit=$permitted, login lost=$losesLogin, upgrade=$upgrade, stop=$stop)', async ({ permitted, losesLogin, upgrade, stop }) => {
        const cwd = realpathSync(tmpdir());
        const skill = { name: 'local-skill', path: join(cwd, '.agents/skills/local/SKILL.md'), scope: 'user', enabled: true };
        const catalog = { data: [{ cwd, skills: [skill] }] };
        const [{ ref }] = catalogCodexSkills(catalog, 'machine-test', cwd);
        const permit = 'k'.repeat(43);
        const text = 'local turn text';
        onListSkills = async () => catalog;
        firstTurnNeedsUpgrade = upgrade;
        stopDuringUpgrade = stop;
        vi.mocked(consumeLocalCodexSkillPermit).mockResolvedValueOnce(permitted);
        await run(async () => {
            expect(await rpc.get('codex-skill:status')?.({})).toMatchObject({ localPermit: true });
            receiveUserMessage!({ role: 'user', content: { type: 'text', text }, meta: { codexSkillRef: ref, codexSkillLocalPermit: permit } });
            await vi.waitFor(() => expect(queues[0]?.size()).toBe(1));
            personalSkillLogin = !losesLogin;
            if (losesLogin) expect(await rpc.get('codex-skill:status')?.({})).toMatchObject({ localPermit: false });
            queues[0]!.close();
        }, cwd, 'daemon');
        expect(consumeLocalCodexSkillPermit).toHaveBeenCalledTimes(losesLogin ? 0 : 1);
        if (!losesLogin) expect(consumeLocalCodexSkillPermit).toHaveBeenCalledWith({ machineId: 'machine-test', sessionId: 'sess-1', cwd, ref, permit,
            turnHash: createHash('sha256').update(text).digest('hex') });
        expect(turnsSent).toHaveLength(permitted && !losesLogin ? (upgrade && !stop ? 2 : 1) : 0);
        expect(codexUpdatesStarted).toBe(upgrade && stop !== 'version' ? 1 : 0);
        for (const turn of turnsSent) expect(turn.skillInputs).toContainEqual({ type: 'skill', name: skill.name, path: skill.path });
    }, 60_000);

    it.each(['stale-then-skill', 'stale-then-plain', 'stale-then-goal', 'skill-then-plain', 'skill-then-channel'])(
        'gives staged continuation context to the first dispatch (%s)', async scenario => {
        const home = mkdtempSync(join(tmpdir(), 'happy-codex-한글 & skill-'));
        try {
            // Both the skill listing RPC and the consumer use native realpath. realpathSync
            // can retain a Windows short path or drive letter casing that the native call expands.
            const cwd = await realpath(home);
            const staged = await stageDeferredContinuationContext('earlier conversation', cwd);
            vi.stubEnv('HAPPY_DEFERRED_CONTINUATION_CONTEXT_FILE', staged.file);
            const skill = { name: 'selected', path: join(cwd, '.agents/skills/selected/SKILL.md'), scope: 'user', enabled: true };
            const catalog = { data: [{ cwd, skills: [skill] }] };
            const [{ ref }] = catalogCodexSkills(catalog, 'machine-test', cwd);
            const listed = vi.fn(async (_requested: string) => catalog);
            onListSkills = listed;
            await run(async () => {
                const queue = queues[0]!;
                const receive = receiveUserMessage!;
                const validFirst = scenario.startsWith('skill-then-');
                receive({ role: 'user', content: { type: 'text', text: validFirst ? 'first skill' : '/clear' },
                    meta: { codexSkillRef: validFirst ? ref : 'a'.repeat(64) } });
                if (scenario === 'skill-then-channel') {
                    await vi.waitFor(() => expect(queue.size()).toBe(1));
                    await sendChannelTurn('/goal continue here', 'req-after-skill');
                } else {
                    receive({ role: 'user', content: { type: 'text', text: scenario === 'stale-then-goal' ? '/goal continue here' : 'continue here' },
                        ...(scenario === 'stale-then-skill' ? { meta: { codexSkillRef: ref } } : {}) });
                }
                await vi.waitFor(() => expect(queue.size()).toBe(2));
                queue.close();
            }, cwd);
            const validFirst = scenario.startsWith('skill-then-');
            expect(listed).toHaveBeenCalledWith(cwd);
            expect(turnsSent).toHaveLength(validFirst ? 2 : 1);
            expect(turnsSent[0].text).toContain('earlier conversation');
            expect(turnsSent[0].text).toContain(validFirst ? 'first skill' : 'continue here');
            if (validFirst) expect(turnsSent[1].text).not.toContain('earlier conversation');
            expect(clientLog).not.toContain('setGoal');
            expect(existsSync(staged.file)).toBe(false);
        } finally { rmSync(home, { recursive: true, force: true }); }
    }, 60_000);

    it('does not dispatch a valid skill if Stop finishes during the native lookup', async () => {
        const cwd = realpathSync(tmpdir());
        const skill = { name: 'selected', path: cwd + '/.agents/skills/selected/SKILL.md', scope: 'user', enabled: true };
        const catalog = { data: [{ cwd, skills: [skill] }] };
        const [{ ref }] = catalogCodexSkills(catalog, 'machine-test', cwd);
        onListSkills = async () => {
            clientLog.push('listSkills');
            await rpc.get('abort')?.({});
            return catalog;
        };
        await run(async () => {
            const queue = queues[0]!;
            queue.pushIsolated('hello', { permissionMode: 'default', skill: { ref, messageId: 'selected' } } as never);
            queue.close();
        }, cwd);
        expect(clientLog).toContain('listSkills');
        expect(turnsSent).toHaveLength(0);
    }, 60_000);

    it('sends a profile request separately from reference text', async () => {
        const { wrapClientTurnPrompt } = await import('@slopus/happy-wire');
        const memory = await import('@/memory/codexRecallHost');
        vi.mocked(memory.prepareCodexRecallHost).mockResolvedValueOnce({
            recall: async () => ({ reason: 'context_returned', context: 'project history', startupIncluded: true }),
            markSubmitted: vi.fn(),
        });
        await run(async () => {
            queues[0]!.push('원문', { permissionMode: 'default', sessionPrompt: true, appendSystemPrompt: wrapClientTurnPrompt('문서 경로') } as never);
            queues[0]!.close();
        });
        expect(JSON.stringify(turnsSent[0].skillInputs)).toContain('project history');
        expect(turnsSent).toEqual([{ text: '원문', skillInputs: [{ type: 'text', text: expect.stringContaining('문서 경로') }] }]);
        expect(JSON.stringify(turnsSent)).not.toContain('client-turn-prompt');
    }, 60_000);

    it.each([null, 'auto', 'auto-stop'] as const)('keeps the first goal and waits for its automatic turn before reporting idle or dispatching (%s)', async setup => {
        goalSetup = setup;
        threadId = null;
        sessionMetadata = { path: '/workspace/project' };
        await run(async () => {
            const queue = queues[0]!;
            queue.pushIsolated('/goal 보고서 작성', { permissionMode: 'default' } as never);
            queue.push('계속해 줘', { permissionMode: 'default' } as never);
            queue.close();
        });
        expect(clientLog).toContain('setGoal');
        if (setup === 'auto-stop') {
            expect(clientLog).toContain('stop-end');
            expect(clientLog.indexOf('sendTurnAndWait')).toBeGreaterThan(clientLog.indexOf('stop-end'));
        }
        if (setup === 'auto') {
            const after = clientLog.slice(clientLog.indexOf('setGoal') + 1);
            expect(after.indexOf('goal-end')).toBeGreaterThanOrEqual(0);
            expect(after.indexOf('idle')).toBeGreaterThan(after.indexOf('goal-end'));
            expect(after.indexOf('sendTurnAndWait')).toBeGreaterThan(after.indexOf('goal-end'));
        }
        expect(clientLog).not.toContain('clearThreadState');
        expect(clientLog.filter(action => action === 'startThread')).toHaveLength(1);
        expect(sessionMetadata.codexThreadId).toBe('thread-after');
        expect(turnsSent).toHaveLength(1);
    }, 60_000);

    it.each([null, 'fail', 'stop'] as const)('refreshes instructions before activating a goal, respecting cancellation (%s)', async setup => {
        threadId = null;
        sessionMetadata = { path: '/workspace/project' };
        goalSetup = setup;
        await run(async () => {
            const queue = queues[0]!;
            const mode = { permissionMode: 'default', sessionPrompt: true };
            queue.push('처음', { ...mode, appendSystemPrompt: 'policy A' } as never);
            queue.push('/goal 보고서', { ...mode, appendSystemPrompt: 'policy B' } as never);
            queue.close();
        });
        expect(turnsSent).toHaveLength(1);
        expect(clientLog.filter(line => /^(inject|setGoal)/.test(line))).toEqual(setup === 'stop' ? [] :
            [expect.stringMatching(/^inject .*policy B/s), ...(setup ? [] : ['setGoal'])]);
    }, 60_000);

    it.each([null, 'empty'] as const)('never sends goal control as a regular message, including an empty clear (%s)', async setup => {
        goalSetup = setup;
        await run(async () => {
            const queue = queues[0]!;
            for (const text of ['이전 질문', '/goal clear', '다음 질문']) queue.push(text, { permissionMode: 'default' } as never);
            queue.close();
        });
        expect(clientLog).toContain('clearGoal');
        expect(clientLog).not.toContain('setGoal');
        expect(turnsSent.map(turn => turn.text)).toEqual([expect.stringContaining('이전 질문'), expect.stringContaining('다음 질문')]);
    }, 60_000);

    it('still lets a local /clear reset the Codex thread', async () => {
        await run(async () => {
            const queue = queues[0]!;
            queue.pushIsolated('/clear', { permissionMode: 'default' } as never);
            queue.close();
        });

        expect(clientLog).toContain('clearThreadState');
        expect(resetAnnouncements()).toHaveLength(1);
        expect(sessionMetadata.codexThreadId).toBeUndefined();
        // A reset takes no turn.
        expect(turnsSent).toHaveLength(0);
    }, 60_000);

    /**
     * S3 — the isolation holds once the session is already in use, and the id does not leak into
     * the local turn that follows.
     */
    it('keeps the channel turn separate from the local turns around it', async () => {
        await run(async () => {
            const queue = queues[0]!;
            queue.pushIsolated('before', { permissionMode: 'default' } as never);
            await sendChannelTurn('/clear', 'req-mid');
            queue.pushIsolated('after', { permissionMode: 'default' } as never);
            queue.close();
        });

        expectApproved('req-mid');
        expect(clientLog).not.toContain('clearThreadState');
        expect(resetAnnouncements()).toEqual([]);
        expect(turnsSent.map(t => t.text.includes('before') || t.text.includes('after') || t.text.includes('/clear')))
            .toEqual([true, true, true]);
        expect(turnsSent).toHaveLength(3);
    }, 60_000);

    /**
     * S4 — the same shape locally, as the other half of the control. A local reset in the middle
     * really does reset, and the turns on either side still run.
     */
    it('resets in the middle of local turns and starts a new thread', async () => {
        await run(async () => {
            const queue = queues[0]!;
            queue.pushIsolated('before', { permissionMode: 'default' } as never);
            queue.pushIsolated('/clear', { permissionMode: 'default' } as never);
            queue.pushIsolated('after', { permissionMode: 'default' } as never);
            queue.close();
        });

        expect(clientLog).toContain('clearThreadState');
        expect(resetAnnouncements()).toHaveLength(1);
        // The reset takes no turn of its own, so only the two ordinary ones run.
        expect(turnsSent).toHaveLength(2);
        // And the run kept going after it rather than ending on the reset.
        expect(clientLog.filter(c => c === 'startThread').length).toBeGreaterThanOrEqual(1);
    }, 60_000);
});

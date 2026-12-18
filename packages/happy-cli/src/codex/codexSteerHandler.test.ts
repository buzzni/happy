import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createEnvelope, type SessionEnvelope } from '@slopus/happy-wire';
import { TurnInputEvidence } from '@/api/turnInputEvidence';
import { recordInputControlPolicy, resetInputControlPolicyForTest } from '@/inputControl/rule';
import { registerCodexSteerHandler } from './codexSteerHandler';

function createHarness(
    steerTurn = vi.fn(async (_text: string): Promise<void> => undefined),
    managedRun = false,
    inputEvidence?: TurnInputEvidence,
) {
    let handler: ((params: Record<string, unknown>) => Promise<unknown>) | undefined;
    const sendSessionProtocolMessage = vi.fn((_envelope: SessionEnvelope) => undefined);
    const onFailure = vi.fn();

    registerCodexSteerHandler({
        client: { steerTurn },
        protocolTurnId: () => inputEvidence?.currentTurn() ?? null,
        session: {
            inputEvidence,
            rpcHandlerManager: {
                registerHandler: (_method, registeredHandler) => {
                    handler = registeredHandler;
                },
            },
            sendSessionProtocolMessage,
        },
        onFailure,
        managedRun,
    });

    if (!handler) throw new Error('steer handler was not registered');
    return { handler, steerTurn, sendSessionProtocolMessage, onFailure };
}

describe('registerCodexSteerHandler', () => {
    it('records an accepted steer as one user protocol message', async () => {
        const harness = createHarness();

        await expect(harness.handler({ text: 'apply this now' })).resolves.toEqual({ success: true });
        expect(harness.steerTurn).toHaveBeenCalledWith('apply this now');
        expect(harness.sendSessionProtocolMessage).toHaveBeenCalledOnce();
        expect(harness.sendSessionProtocolMessage).toHaveBeenCalledWith(expect.objectContaining({
            role: 'user',
            ev: { t: 'text', text: 'apply this now' },
        }));
    });

    it('does not record a user message when Codex rejects the steer', async () => {
        const harness = createHarness(vi.fn(async () => {
            throw new Error('no active turn');
        }));

        await expect(harness.handler({ text: 'too late' })).resolves.toEqual({
            success: false,
            error: 'no active turn',
        });
        expect(harness.sendSessionProtocolMessage).not.toHaveBeenCalled();
        expect(harness.onFailure).toHaveBeenCalledWith('no active turn');
    });

    it('rejects empty text without steering or recording it', async () => {
        const harness = createHarness();

        await expect(harness.handler({ text: '   ' })).resolves.toEqual({
            success: false,
            error: 'Steer text is required',
        });
        expect(harness.steerTurn).not.toHaveBeenCalled();
        expect(harness.sendSessionProtocolMessage).not.toHaveBeenCalled();
    });

    /**
     * Steering injects free text into the turn that is already running. For a
     * managed Cloud run that is an instruction its admission never covered, so
     * it is refused before the turn is touched at all — not after, and not by
     * the provider.
     */
    it('refuses to steer a managed run, without reaching the turn', async () => {
        const steerTurn = vi.fn(async (_text: string): Promise<void> => undefined);
        const { handler, sendSessionProtocolMessage, onFailure } = createHarness(steerTurn, true);

        await expect(handler({ text: 'do something else' }))
            .resolves.toEqual({ success: false, error: 'A managed run cannot be steered' });

        expect(steerTurn).not.toHaveBeenCalled();
        // Nothing was recorded either: a refused instruction is not a message
        // the session took.
        expect(sendSessionProtocolMessage).not.toHaveBeenCalled();
        expect(onFailure).not.toHaveBeenCalled();
    });

    it('still steers an ordinary run', async () => {
        const steerTurn = vi.fn(async (_text: string): Promise<void> => undefined);
        const { handler } = createHarness(steerTurn, false);
        await expect(handler({ text: 'do something else' })).resolves.toEqual({ success: true });
        expect(steerTurn).toHaveBeenCalledWith('do something else');
    });

    /** aplus-dev-studio-desktop specs/org-input-control R9: a steer is judged like a turn, before the turn is touched. */
    it('refuses a steer holding what the organization input control blocks, without reaching the turn', async () => {
        resetInputControlPolicyForTest();
        recordInputControlPolicy('token-a', { kind: 'response', body: { inputControl: { version: 1, categories: ['rrn'], keywords: [] } } },
            join(mkdtempSync(join(tmpdir(), 'steer-input-control-')), 'policy'));
        try {
            const { handler, steerTurn, sendSessionProtocolMessage } = createHarness();

            await expect(handler({ text: '이것도 900101-1234567' })).resolves.toEqual({
                success: false,
                error: '조직 보안 정책(입력 통제)으로 이 메시지를 AI에 보내지 않았어요. '
                    + '찾은 항목: 주민·외국인등록번호 1건(900101-1••••••). 해당 내용을 지우고 다시 보내 주세요.',
            });
            expect(steerTurn).not.toHaveBeenCalled();
            expect(sendSessionProtocolMessage).not.toHaveBeenCalled();
            await expect(handler({ text: '다음 단계로 가 줘' })).resolves.toEqual({ success: true });
        } finally {
            resetInputControlPolicyForTest();
        }
    });
});

it('writes a pending attempt before awaiting provider ACK and keeps unknown on ACK loss', async () => {
    const events: SessionEnvelope[] = [];
    const evidence = new TurnInputEvidence('runtime', event => events.push(event));
    evidence.setPending({ inputs: [{ kind: 'rest', serverMessageId: 'input', serverSeq: 1 }], inputCount: 1 });
    evidence.stamp(createEnvelope('agent', { t: 'turn-start' }, { turn: 'native-mapped-turn' }));
    let reject!: (error: Error) => void;
    const provider = new Promise<void>((_resolve, fail) => { reject = fail; });
    const harness = createHarness(vi.fn(() => provider), false, evidence);
    const response = harness.handler({ text: 'a private instruction' });
    expect(events.at(-1)?.ev).toMatchObject({ inputEvidence: { additional: { attempted: 1, pending: 1 } } });
    evidence.stamp(createEnvelope('agent', { t: 'turn-end', status: 'completed' }, { turn: 'native-mapped-turn' }));
    reject(new Error('ACK lost'));
    await response;
    expect(evidence.snapshot('native-mapped-turn')?.additional).toMatchObject({ attempted: 1, pending: 0, unknown: 1 });
    expect(JSON.stringify(events)).not.toContain('private instruction');
});

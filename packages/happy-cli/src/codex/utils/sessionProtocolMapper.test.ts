import { describe, expect, it } from 'vitest';
import { mapCodexMcpMessageToSessionEnvelopes, mapCodexProcessorMessageToSessionEnvelopes, mapCodexThreadItemToSessionEnvelopes } from './sessionProtocolMapper';

it('backfills the typed Codex input without exposing a separate or flattened reference', async () => {
    const { turnReference } = await import('@/prompt/promptProvenance');
    const ref = turnReference('개인 메모리');
    const replay = (...texts: string[]) => mapCodexThreadItemToSessionEnvelopes({ id: 't' } as never, {
        type: 'userMessage', id: 'id', content: texts.map(text => ({ type: 'text', text })),
    } as never).map(item => item.ev);
    const expected = [{ t: 'text', text: '다 보여줘' }];
    expect(replay('다 보여줘', ref)).toEqual(expected);
    expect(replay('다 보여줘' + ref)).toEqual(expected);
    expect(replay(ref)).toEqual([]);
    expect(replay(ref + ' 인용')).toEqual([{ t: 'text', text: (ref + ' 인용').trim() }]);
});

describe('channel request correlation on Codex turn boundaries', () => {
    it('records an isolated automation final without enabling unrelated input evidence', () => {
        const state = { currentTurnId: 'turn-A', currentRequestId: null };
        const map = (message: Record<string, unknown>, current = state) => Reflect.apply(
            mapCodexMcpMessageToSessionEnvelopes, undefined, [message, current, false, true],
        ) as ReturnType<typeof mapCodexMcpMessageToSessionEnvelopes>;
        const fullAnswer = 'result '.repeat(500);
        const final = map({ type: 'agent_message', phase: 'final_answer', message: fullAnswer });
        expect(final.envelopes.map(event => event.ev.t)).toEqual(['text', 'final-answer']);
        expect(final.envelopes[1]).toMatchObject({ turn: 'turn-A', ev: { text: fullAnswer } });
        expect(map({ type: 'agent_message', phase: 'commentary', message: 'working' }).envelopes.map(e => e.ev.t)).toEqual(['text']);
        expect(map({ type: 'agent_message', phase: 'final_answer', message: 'unmapped' }, { currentTurnId: null as any, currentRequestId: null })
            .envelopes.map(e => e.ev.t)).toEqual(['text']);
        expect(map({ type: 'agent_message', phase: 'final_answer', message: 'subagent', subagent: 'child' })
            .envelopes.some(e => e.ev.t === 'final-answer')).toBe(false);
        expect(state).toEqual({ currentTurnId: 'turn-A', currentRequestId: null });
    });

    it.each([false, true])('T2RT-25 gates only the non-channel final candidate (evidence=%s)', enabled => {
        for (const requestId of [null, 'channel-A']) {
            for (const turn of [null, 'native-A']) {
                const state = { currentTurnId: turn, currentRequestId: requestId };
                const mapped = mapCodexMcpMessageToSessionEnvelopes({ type: 'agent_message', phase: 'final_answer', message: 'done' }, state, enabled);
                expect(mapped.envelopes.map(event => event.ev.t)).toEqual(requestId || (enabled && turn) ? ['text', 'final-answer'] : ['text']);
                expect(state).toEqual({ currentTurnId: turn, currentRequestId: requestId });
            }
        }
    });
    // Saycode specs/desktop-messenger-channels. Same contract as the Claude mapper: the handle
    // rides the turn boundary, because that is what says which work a reply belongs to.
    it('stamps the pending request id on the turn it opens and repeats it on the end', () => {
        const state = { currentTurnId: null, pendingRequestId: 'core-req-1' } as never as
            Parameters<typeof mapCodexMcpMessageToSessionEnvelopes>[1];
        const started = mapCodexMcpMessageToSessionEnvelopes({ type: 'task_started' }, state);
        const start = started.envelopes.find((envelope) => (envelope.ev as { t: string }).t === 'turn-start');
        expect(start?.ev).toMatchObject({ t: 'turn-start', requestId: 'core-req-1' });
        // Consumed, so a later unrelated turn cannot inherit it.
        expect((state as { pendingRequestId?: unknown }).pendingRequestId).toBeNull();

        const ended = mapCodexMcpMessageToSessionEnvelopes(
            { type: 'task_complete' },
            { ...state, currentTurnId: started.currentTurnId } as never,
        );
        const end = ended.envelopes.find((envelope) => (envelope.ev as { t: string }).t === 'turn-end');
        expect(end?.ev).toMatchObject({ t: 'turn-end', requestId: 'core-req-1' });
    });

    it('leaves an ordinary in-app turn with no request id', () => {
        const state = { currentTurnId: null } as never as
            Parameters<typeof mapCodexMcpMessageToSessionEnvelopes>[1];
        const started = mapCodexMcpMessageToSessionEnvelopes({ type: 'task_started' }, state);
        const start = started.envelopes.find((envelope) => (envelope.ev as { t: string }).t === 'turn-start');
        expect(start?.ev).toEqual({ t: 'turn-start' });
    });
});

describe('Codex terminal paths that produce no turn', () => {
    it('answers a request whose run failed before task_started', () => {
        // The terminal arrives with nothing open. Returning no envelopes strands the id: the
        // caller waits forever and the next unrelated turn inherits it.
        const state = { currentTurnId: null, pendingRequestId: 'core-req-1' } as never as
            Parameters<typeof mapCodexMcpMessageToSessionEnvelopes>[1];
        const closed = mapCodexMcpMessageToSessionEnvelopes({ type: 'turn_aborted', status: 'failed' }, state);

        expect(closed.envelopes.map((envelope) => (envelope.ev as { t: string }).t))
            .toEqual(['turn-start', 'turn-end']);
        expect(closed.envelopes[0].ev).toMatchObject({ requestId: 'core-req-1' });
        expect(closed.envelopes[1].ev).toMatchObject({ requestId: 'core-req-1' });
        expect((state as { pendingRequestId?: unknown }).pendingRequestId).toBeNull();
    });

    it('stays silent for an in-app run that produced no turn', () => {
        const state = { currentTurnId: null } as never as
            Parameters<typeof mapCodexMcpMessageToSessionEnvelopes>[1];
        expect(mapCodexMcpMessageToSessionEnvelopes({ type: 'task_complete' }, state).envelopes)
            .toHaveLength(0);
    });

    it('does not let a channel id bleed into the next ordinary turn', () => {
        const state = { currentTurnId: null, pendingRequestId: 'core-req-A' } as never as
            Parameters<typeof mapCodexMcpMessageToSessionEnvelopes>[1];
        mapCodexMcpMessageToSessionEnvelopes({ type: 'turn_aborted', status: 'failed' }, state);

        const next = mapCodexMcpMessageToSessionEnvelopes({ type: 'task_started' }, state);
        const start = next.envelopes.find((envelope) => (envelope.ev as { t: string }).t === 'turn-start');
        expect(start?.ev).toEqual({ t: 'turn-start' });
    });
});

// Saycode specs/channel-turn-failure-reasons — R2·R8: the failed terminal names a structured cause.
describe('Codex turn-end failure reason', () => {
    const end = (message: Record<string, unknown>, open = true) => {
        const state = (open ? { currentTurnId: 'turn-A', currentRequestId: 'core-req-1' } : { currentTurnId: null, pendingRequestId: 'core-req-1' }) as never as
            Parameters<typeof mapCodexMcpMessageToSessionEnvelopes>[1];
        return mapCodexMcpMessageToSessionEnvelopes(message, state).envelopes.find(envelope => envelope.ev.t === 'turn-end')?.ev;
    };

    it('reads the reason from codexErrorInfo, as a string or as a keyed object', () => {
        for (const [info, failureReason] of [
            ['usageLimitExceeded', 'usage_limit'],
            ['unauthorized', 'auth_required'],
            ['serverOverloaded', 'provider_unavailable'],
            ['internalServerError', 'provider_unavailable'],
            [{ httpConnectionFailed: { httpStatusCode: 502 } }, 'provider_unavailable'],
            [{ responseStreamDisconnected: { httpStatusCode: null } }, 'provider_unavailable'],
        ] as const) {
            expect(end({ type: 'task_complete', status: 'failed', error: { message: 'private', codexErrorInfo: info } }))
                .toEqual({ t: 'turn-end', status: 'failed', requestId: 'core-req-1', failureReason });
        }
    });

    it('calls a connection failure an outage only when the server failed, not when it refused the request', () => {
        for (const httpStatusCode of [400, 401, 404, 429]) {
            expect(end({ type: 'task_complete', status: 'failed', error: { message: 'private', codexErrorInfo: { httpConnectionFailed: { httpStatusCode } } } }))
                .toEqual({ t: 'turn-end', status: 'failed', requestId: 'core-req-1' });
        }
        expect(end({ type: 'task_complete', status: 'failed', error: { message: 'private', codexErrorInfo: { responseStreamConnectionFailed: { httpStatusCode: 503 } } } }))
            .toEqual({ t: 'turn-end', status: 'failed', requestId: 'core-req-1', failureReason: 'provider_unavailable' });
    });

    it('carries the reason the runtime gave a dispatch failure, on an open turn and on one it opens', () => {
        expect(end({ type: 'turn_aborted', status: 'failed', failureReason: 'runtime_crashed' }))
            .toEqual({ t: 'turn-end', status: 'failed', requestId: 'core-req-1', failureReason: 'runtime_crashed' });
        expect(end({ type: 'turn_aborted', status: 'failed', failureReason: 'usage_limit' }, false))
            .toEqual({ t: 'turn-end', status: 'failed', requestId: 'core-req-1', failureReason: 'usage_limit' });
    });

    it('names nothing without a known signal, and nothing on a turn that did not fail', () => {
        expect(end({ type: 'task_complete', status: 'failed', error: { message: 'private', codexErrorInfo: 'badRequest' } }))
            .toEqual({ t: 'turn-end', status: 'failed', requestId: 'core-req-1' });
        expect(end({ type: 'turn_aborted', status: 'failed', failureReason: 'not a reason' }))
            .toEqual({ t: 'turn-end', status: 'failed', requestId: 'core-req-1' });
        expect(end({ type: 'task_complete', failureReason: 'usage_limit', error: null }))
            .toEqual({ t: 'turn-end', status: 'completed', requestId: 'core-req-1' });
    });
});

it('preserves typed browser quota failures in legacy Codex tool receipts', () => {
 const result=mapCodexProcessorMessageToSessionEnvelopes({type:'tool-call-result',callId:'browser-quota',output:{content:JSON.stringify({error:{code:'QUOTA_EXCEEDED',quotaKind:'spaces'}})}} as any,{currentTurnId:'turn'});
 expect(result.find(e=>e.ev.t==='tool-call-end')?.ev).toMatchObject({browserQuotaKind:'spaces'});
});

it('preserves typed quota from live and history MCP browser receipts', () => {
 const invocation={server:'browser',tool:'browser_task_create_space',arguments:{}};
 const output={isError:true,content:[{type:'text',text:JSON.stringify({error:{code:'QUOTA_EXCEEDED',quotaKind:'spaces'}})}]};
 const state={currentTurnId:'turn'};
 const start=mapCodexMcpMessageToSessionEnvelopes({type:'mcp_tool_call_begin',call_id:'c',invocation},state);
 expect(start.envelopes[0]?.ev).toMatchObject({t:'tool-call-start',name:invocation.tool});
 const end=mapCodexMcpMessageToSessionEnvelopes({type:'mcp_tool_call_end',call_id:'c',invocation,result:{Ok:output}},state);
 expect(end.envelopes[0]?.ev).toMatchObject({t:'tool-call-end',browserQuotaKind:'spaces'});
 const history=mapCodexThreadItemToSessionEnvelopes({id:'t',status:'completed',items:[]} as any,{type:'mcpToolCall',id:'c',...invocation,result:output});
 expect(history.find(e=>e.ev.t==='tool-call-end')?.ev).toMatchObject({browserQuotaKind:'spaces'});
});

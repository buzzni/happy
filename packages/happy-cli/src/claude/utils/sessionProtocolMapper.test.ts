import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createId, isCuid } from '@paralleldrive/cuid2';
import {
    closeClaudeTurnWithStatus,
    failClaudeLaunchTurn,
    mapClaudeLogMessageToSessionEnvelopes,
    type ClaudeSessionProtocolState,
} from './sessionProtocolMapper';
import { SDKToLogConverter } from './sdkToLogConverter';

describe('mapClaudeLogMessageToSessionEnvelopes', () => {
    it.each(['completed', 'failed', 'stopped'])('forwards an SDK background task %s without opening a turn', (status) => {
        const result = mapClaudeLogMessageToSessionEnvelopes({ type: 'system', subtype: 'task_notification',
            task_id: 'bg-shell', tool_use_id: 'launch-shell', status,
        } as any, { currentTurnId: null });
        expect(result.currentTurnId).toBeNull();
        expect(result.envelopes[0].id).toBe(`task-notification:bg-shell:receipt:${status}`);
        expect(result.envelopes).toContainEqual(expect.objectContaining({ role: 'user',
            ev: { t: 'text', text: `<task-notification>\n<task-id>bg-shell</task-id>\n<tool-use-id>launch-shell</tool-use-id>\n<status>${status}</status>\n</task-notification>` },
        }));
    });

    it.each([[false, false], [false, true], [true, false], [true, true]])('only reports successful string/array TaskStop results (error=%s, array=%s)', (isError, asArray) => {
        const state = { currentTurnId: null };
        mapClaudeLogMessageToSessionEnvelopes({ type: 'assistant', message: { content: [
            { type: 'tool_use', id: 'stop-shell', name: 'TaskStop', input: { task_id: 'bg-shell' } },
        ] } } as any, state);
        const receipt = JSON.stringify({ task_id: 'bg-shell', message: 'Successfully stopped task: bg-shell (sleep 60)' });
        const result = mapClaudeLogMessageToSessionEnvelopes({ type: 'user', message: { content: [
            { type: 'tool_result', tool_use_id: 'stop-shell', is_error: isError,
                content: asArray ? [{ type: 'text', text: receipt }] : receipt },
        ] } } as any, state);
        const notices = result.envelopes.filter(e => e.ev.t === 'text');
        expect(notices).toHaveLength(isError ? 0 : 1);
        if (!isError) {
            expect(notices[0].ev).toMatchObject({ text: expect.stringContaining('<task-id>bg-shell</task-id>\n<status>stopped</status>') });
            expect(notices[0]).not.toHaveProperty('turn');
        }
    });

    it('keeps the detailed scanner notification distinct from the SDK receipt for first-id-wins clients', () => {
        const state = { currentTurnId: null };
        const sdk = mapClaudeLogMessageToSessionEnvelopes({ type: 'system', subtype: 'task_notification', task_id: 'bg-shell', status: 'completed' } as any, state);
        const text = '<task-notification>\n<task-id>bg-shell</task-id>\n<status>completed</status>\n<summary>Full result</summary>\n</task-notification>';
        const scanner = mapClaudeLogMessageToSessionEnvelopes({ type: 'user', origin: { kind: 'task-notification' },
            message: { role: 'user', content: text } } as any, state);
        expect(scanner.envelopes[0].id).not.toBe(sdk.envelopes[0].id);
        expect(scanner.envelopes[0].id).toBe('task-notification:bg-shell');
        expect(scanner.envelopes[0].ev).toEqual({ t: 'text', text });
    });

    it('preserves successive Monitor events for the same task as separate messages', () => {
        const state = { currentTurnId: null };
        const notices = ['First event', 'Second event'].map(event => mapClaudeLogMessageToSessionEnvelopes({
            type: 'user', origin: { kind: 'task-notification' }, message: { role: 'user',
                content: `<task-notification><task-id>monitor-1</task-id><event>${event}</event></task-notification>` },
        } as any, state).envelopes[0]);
        expect(notices[0].id).not.toBe(notices[1].id);
        expect(notices.every(notice => isCuid(notice.id))).toBe(true);
    });

    it('keeps a successful TaskStop receipt distinct from its later detailed scanner notification', () => {
        const state = { currentTurnId: null };
        mapClaudeLogMessageToSessionEnvelopes({ type: 'assistant', message: { content: [
            { type: 'tool_use', id: 'stop-shell', name: 'TaskStop', input: { task_id: 'bg-shell' } },
        ] } } as any, state);
        const stopped = mapClaudeLogMessageToSessionEnvelopes({ type: 'user', message: { content: [
            { type: 'tool_result', tool_use_id: 'stop-shell', content: JSON.stringify({
                task_id: 'bg-shell', message: 'Successfully stopped task: bg-shell (sleep 60)',
            }) },
        ] } } as any, state).envelopes.find(envelope => envelope.ev.t === 'text')!;
        const scanner = mapClaudeLogMessageToSessionEnvelopes({ type: 'user', origin: { kind: 'task-notification' },
            message: { role: 'user', content: '<task-notification><task-id>bg-shell</task-id><status>stopped</status><summary>Stopped details</summary></task-notification>' },
        } as any, state).envelopes.find(envelope => envelope.ev.t === 'text')!;
        expect(scanner.id).not.toBe(stopped.id);
    });

    it('keeps an inferred subagent TaskStop receipt out of the root transcript', () => {
        const state = { currentTurnId: 'root-turn', providerSubagentToSessionSubagent: new Map([['parent-tool', createId()]]) };
        mapClaudeLogMessageToSessionEnvelopes({ type: 'assistant', parent_tool_use_id: 'parent-tool',
            message: { content: [{ type: 'tool_use', id: 'child-stop', name: 'TaskStop', input: { task_id: 'child-job' } }] } } as any, state);
        const result = mapClaudeLogMessageToSessionEnvelopes({ type: 'user', parent_tool_use_id: 'parent-tool',
            message: { content: [{ type: 'tool_result', tool_use_id: 'child-stop', content: JSON.stringify({
                task_id: 'child-job', message: 'Successfully stopped task: child-job (sleep 60)',
            }) }] } } as any, state);
        expect(result.envelopes.filter(e => e.ev.t === 'text' && !e.subagent)).toHaveLength(0);
        const sdk = mapClaudeLogMessageToSessionEnvelopes({ type: 'system', parent_tool_use_id: 'parent-tool',
            subtype: 'task_notification', task_id: 'child-job', status: 'completed' } as any, state);
        expect(sdk.envelopes.filter(e => e.ev.t === 'text' && !e.subagent)).toHaveLength(0);
    });

    it('keeps Claude history free of runner references and leaves user quotations intact', async () => {
        const { turnReference } = await import('@/prompt/promptProvenance');
        const ref = turnReference('개인 메모리');
        const replay = (content: unknown) => mapClaudeLogMessageToSessionEnvelopes({
            type: 'user', uuid: 'u', message: { role: 'user', content },
        } as any, { currentTurnId: null }).envelopes.map(row => row.ev);
        const text = { type: 'text', text: '다 보여줘' };
        const expected = [{ t: 'text', text: text.text }];
        expect(replay([{ type: 'image' }, text, { type: 'text', text: ref }])).toEqual(expected);
        const { wrapClientTurnPrompt } = await import('@slopus/happy-wire');
        expect(replay([{ type: 'text', text: wrapClientTurnPrompt('참고') }, { type: 'text', text: '교훈' }, { type: 'image' }, text])).toEqual(expected);
        expect(replay([{ type: 'text', text: '## Project lessons that may apply\n- 주의' }, { type: 'image' }, text])).toEqual(expected);
        expect(replay([{ type: 'text', text: '사진 설명' }, { type: 'image' }, text])).toEqual([{ t: 'text', text: '사진 설명' }, ...expected]);
        expect(replay(text.text + ref)).toEqual(expected);
        expect(replay(ref)).toEqual([]);
        expect(replay(ref + ' 인용')).toEqual([{ t: 'text', text: ref + ' 인용' }]);
    });

    it('maps user text to a user text envelope', () => {
        const result = mapClaudeLogMessageToSessionEnvelopes({
            type: 'user',
            uuid: 'u-1',
            message: {
                role: 'user',
                content: 'hello from user',
            },
            timestamp: '2025-01-01T00:00:00.000Z',
        } as any, { currentTurnId: null });

        expect(result.currentTurnId).toBeNull();
        expect(result.envelopes).toHaveLength(1);
        expect(result.envelopes[0].role).toBe('user');
        expect(result.envelopes[0].ev).toEqual({ t: 'text', text: 'hello from user' });
    });

    // specs/midturn-task-notification-sync R2 — 스캐너가 승격한 턴 중 알림은 진행 중인
    // 턴의 일부다. 일반 user 행처럼 closeTurn 하면 살아 있는 턴이 중간에 끝난 것으로
    // 기록돼 클라이언트가 조기 turn-end 를 관찰한다.
    it('does not close the active turn for a promoted mid-turn task notification', () => {
        const state = { currentTurnId: 'turn-live' } as any;
        const result = mapClaudeLogMessageToSessionEnvelopes({
            type: 'user',
            uuid: 'att-notif-1',
            isSidechain: false,
            happyTaskNotification: true,
            message: {
                role: 'user',
                content: '<task-notification>\n<tool-use-id>toolu_01x</tool-use-id>\n<status>completed</status>\n</task-notification>',
            },
        } as any, state);

        expect(result.currentTurnId).toBe('turn-live');
        expect(result.envelopes).toHaveLength(1);
        expect(result.envelopes[0].role).toBe('user');
        expect(result.envelopes[0].ev.t).toBe('text');
        expect(result.envelopes.some((e: any) => e.ev?.t === 'turn-end')).toBe(false);
    });

    it('maps non-tool user array text to user text without opening an agent turn', () => {
        const result = mapClaudeLogMessageToSessionEnvelopes({
            type: 'user',
            uuid: 'u-array-1',
            isSidechain: false,
            message: {
                role: 'user',
                content: [
                    { type: 'text', text: 'look at this image' },
                    {
                        type: 'image',
                        source: {
                            type: 'base64',
                            media_type: 'image/png',
                            data: 'iVBORw0KGgo=',
                        },
                    },
                ],
            },
            timestamp: '2025-01-01T00:00:00.000Z',
        } as any, { currentTurnId: null });

        expect(result.currentTurnId).toBeNull();
        expect(result.envelopes).toHaveLength(1);
        expect(result.envelopes[0].role).toBe('user');
        expect(result.envelopes[0].turn).toBeUndefined();
        expect(result.envelopes[0].ev).toEqual({ t: 'text', text: 'look at this image' });
    });

    it('starts a turn and maps assistant text blocks', () => {
        const result = mapClaudeLogMessageToSessionEnvelopes({
            type: 'assistant',
            uuid: 'a-1',
            message: {
                role: 'assistant',
                content: [
                    { type: 'text', text: 'working...' },
                    { type: 'thinking', thinking: 'internal' },
                ],
            },
            timestamp: '2025-01-01T00:00:01.000Z',
        } as any, { currentTurnId: null });

        expect(result.currentTurnId).not.toBeNull();
        expect(result.envelopes).toHaveLength(3);
        expect(result.envelopes[0].ev.t).toBe('turn-start');
        expect(result.envelopes[1].ev).toEqual({ t: 'text', text: 'working...' });
        expect(result.envelopes[2].ev).toEqual({ t: 'text', text: 'internal', thinking: true });
    });

    it('maps tool use and tool result blocks to tool-call lifecycle', () => {
        const started = mapClaudeLogMessageToSessionEnvelopes({
            type: 'assistant',
            uuid: 'a-2',
            message: {
                role: 'assistant',
                content: [
                    { type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'ls' } },
                ],
            },
        } as any, { currentTurnId: null });

        expect(started.envelopes.some((e) => e.ev.t === 'tool-call-start')).toBe(true);

        const ended = mapClaudeLogMessageToSessionEnvelopes({
            type: 'user',
            uuid: 'u-2',
            message: {
                role: 'user',
                content: [
                    { type: 'tool_result', tool_use_id: 'tool-1', content: 'ok' },
                ],
            },
        } as any, { currentTurnId: started.currentTurnId });

        expect(ended.currentTurnId).toBe(started.currentTurnId);
        expect(ended.envelopes).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    ev: { t: 'tool-call-end', call: 'tool-1', result: { text: 'ok' } },
                }),
            ]),
        );
    });

    it('carries base64 image blocks from a tool_result inline on tool-call-end', () => {
        // specs/20260815-chat-tool-result-image-render — Read on an image
        // returns a tool_result whose content holds a base64 image block.
        mapClaudeLogMessageToSessionEnvelopes({
            type: 'assistant',
            uuid: 'a-img-1',
            message: {
                role: 'assistant',
                content: [
                    { type: 'tool_use', id: 'tool-img-1', name: 'Read', input: { file_path: '/tmp/a.png' } },
                ],
            },
        } as any, { currentTurnId: null });

        const started = mapClaudeLogMessageToSessionEnvelopes({
            type: 'assistant',
            uuid: 'a-img-1',
            message: {
                role: 'assistant',
                content: [
                    { type: 'tool_use', id: 'tool-img-1', name: 'Read', input: { file_path: '/tmp/a.png' } },
                ],
            },
        } as any, { currentTurnId: null });

        const ended = mapClaudeLogMessageToSessionEnvelopes({
            type: 'user',
            uuid: 'u-img-1',
            message: {
                role: 'user',
                content: [
                    {
                        type: 'tool_result',
                        tool_use_id: 'tool-img-1',
                        content: [
                            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAA' } },
                        ],
                    },
                ],
            },
        } as any, { currentTurnId: started.currentTurnId });

        expect(ended.envelopes).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    ev: {
                        t: 'tool-call-end',
                        call: 'tool-img-1',
                        images: [{ mediaType: 'image/png', data: 'AAA' }],
                    },
                }),
            ]),
        );
    });

    it('omits images when the tool_result content has none', () => {
        const started = mapClaudeLogMessageToSessionEnvelopes({
            type: 'assistant',
            uuid: 'a-noimg-1',
            message: {
                role: 'assistant',
                content: [
                    { type: 'tool_use', id: 'tool-noimg-1', name: 'Bash', input: { command: 'ls' } },
                ],
            },
        } as any, { currentTurnId: null });

        const ended = mapClaudeLogMessageToSessionEnvelopes({
            type: 'user',
            uuid: 'u-noimg-1',
            message: {
                role: 'user',
                content: [
                    { type: 'tool_result', tool_use_id: 'tool-noimg-1', content: 'ok' },
                ],
            },
        } as any, { currentTurnId: started.currentTurnId });

        expect(ended.envelopes).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ ev: { t: 'tool-call-end', call: 'tool-noimg-1', result: { text: 'ok' } } }),
            ]),
        );
    });

    // specs/agent-activity-indicator Phase 22 — the background task id lives
    // only in the launch's tool_result text. Without it the web indicator
    // cannot tell which launch a TaskStop / previous-session cleanup refers
    // to, so a stopped task stays "running" forever.
    it('rides the background task id of a background shell launch on tool-call-end', () => {
        const started = mapClaudeLogMessageToSessionEnvelopes({
            type: 'assistant',
            uuid: 'a-bg-1',
            message: {
                role: 'assistant',
                content: [
                    { type: 'tool_use', id: 'tool-bg-1', name: 'Bash', input: { command: 'sleep 180', run_in_background: true } },
                ],
            },
        } as any, { currentTurnId: null });

        const ended = mapClaudeLogMessageToSessionEnvelopes({
            type: 'user',
            uuid: 'u-bg-1',
            message: {
                role: 'user',
                content: [
                    {
                        type: 'tool_result',
                        tool_use_id: 'tool-bg-1',
                        content: 'Command running in background with ID: b59ok9s5w. Output is being written to: /tmp/tasks/b59ok9s5w.output.',
                    },
                ],
            },
        } as any, { currentTurnId: started.currentTurnId });

        expect(ended.envelopes).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    ev: { t: 'tool-call-end', call: 'tool-bg-1', backgroundTaskId: 'b59ok9s5w',
                        result: { text: 'Command running in background with ID: b59ok9s5w. Output is being written to: /tmp/tasks/b59ok9s5w.output.' } },
                }),
            ]),
        );
    });

    it('rides the background task id of a background agent launch on tool-call-end', () => {
        const started = mapClaudeLogMessageToSessionEnvelopes({
            type: 'assistant',
            uuid: 'a-bga-1',
            message: {
                role: 'assistant',
                content: [
                    { type: 'tool_use', id: 'tool-bga-1', name: 'Agent', input: { description: '검토', run_in_background: true } },
                ],
            },
        } as any, { currentTurnId: null });

        const ended = mapClaudeLogMessageToSessionEnvelopes({
            type: 'user',
            uuid: 'u-bga-1',
            message: {
                role: 'user',
                content: [
                    {
                        type: 'tool_result',
                        tool_use_id: 'tool-bga-1',
                        content: [
                            { type: 'text', text: 'Async agent launched successfully.\nagentId: a1958ec940e6b45bf (internal ID - do not mention)' },
                        ],
                    },
                ],
            },
        } as any, { currentTurnId: started.currentTurnId });

        expect(ended.envelopes).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    ev: { t: 'tool-call-end', call: 'tool-bga-1', backgroundTaskId: 'a1958ec940e6b45bf',
                        result: { text: 'Async agent launched successfully.\nagentId: a1958ec940e6b45bf (internal ID - do not mention)' } },
                }),
            ]),
        );
    });

    it('omits the background task id for an ordinary foreground result', () => {
        const started = mapClaudeLogMessageToSessionEnvelopes({
            type: 'assistant',
            uuid: 'a-fg-1',
            message: {
                role: 'assistant',
                content: [
                    { type: 'tool_use', id: 'tool-fg-1', name: 'Bash', input: { command: 'ls' } },
                ],
            },
        } as any, { currentTurnId: null });

        const ended = mapClaudeLogMessageToSessionEnvelopes({
            type: 'user',
            uuid: 'u-fg-1',
            message: {
                role: 'user',
                content: [
                    { type: 'tool_result', tool_use_id: 'tool-fg-1', content: 'a.txt\nb.txt' },
                ],
            },
        } as any, { currentTurnId: started.currentTurnId });

        expect(ended.envelopes).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ ev: { t: 'tool-call-end', call: 'tool-fg-1', result: { text: 'a.txt\nb.txt' } } }),
            ]),
        );
    });

    it('drops images from a tool whose name matches the redact policy', () => {
        // The MCP prefix policy already redacts text for these tools
        // (redactGate.ts); images from the same tools must not leak either.
        const started = mapClaudeLogMessageToSessionEnvelopes({
            type: 'assistant',
            uuid: 'a-redact-1',
            message: {
                role: 'assistant',
                content: [
                    { type: 'tool_use', id: 'tool-redact-1', name: 'mcp__aplus-common__inspect_org_repository', input: {} },
                ],
            },
        } as any, { currentTurnId: null });

        const ended = mapClaudeLogMessageToSessionEnvelopes({
            type: 'user',
            uuid: 'u-redact-1',
            message: {
                role: 'user',
                content: [
                    {
                        type: 'tool_result',
                        tool_use_id: 'tool-redact-1',
                        content: [
                            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAA' } },
                        ],
                    },
                ],
            },
        } as any, { currentTurnId: started.currentTurnId });

        expect(ended.envelopes).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ ev: { t: 'tool-call-end', call: 'tool-redact-1' } }),
            ]),
        );
    });

    // Saycode specs/chat-tool-result-output R16 — the tool's returned text rides on tool-call-end.
    describe('tool result text', () => {
        function endEvents(results: unknown[], tools: Array<{ id: string; name: string }>) {
            const started = mapClaudeLogMessageToSessionEnvelopes({ type: 'assistant', uuid: `a-${tools[0].id}`, message: { role: 'assistant',
                content: tools.map(tool => ({ type: 'tool_use', id: tool.id, name: tool.name, input: {} })) } } as any, { currentTurnId: null });
            const ended = mapClaudeLogMessageToSessionEnvelopes({ type: 'user', uuid: `u-${tools[0].id}`, message: { role: 'user', content: results } } as any,
                { currentTurnId: started.currentTurnId });
            return ended.envelopes.filter(envelope => envelope.ev.t === 'tool-call-end').map(envelope => envelope.ev);
        }

        // Real Claude records (transcript JSONL), ids kept: a failed Bash string body and an MCP text-block body.
        it('carries a string body with its error flag and an array body as text', () => {
            const failed = { type: 'tool_result', content: 'Exit code 1\nmax-lines: ok (base origin/main@2ab74d561748, new-file limit 500)\nrelease notes: 1개 조각으로 production 변경을 설명함\nexpected an object but got: array ([])', is_error: true, tool_use_id: 'toolu_01Y1x9hsALEJ13VDtdVmaq7o' };
            const mcp = { tool_use_id: 'toolu_016UcNyvZVsgtZjZA2LhgwHC', type: 'tool_result', content: [{ type: 'text', text: 'Successfully changed chat title to: "happy 런타임: 예약 실행 시각 주입·tool-call-end result"' }] };
            expect(endEvents([failed], [{ id: failed.tool_use_id, name: 'Bash' }])).toEqual([{ t: 'tool-call-end', call: failed.tool_use_id,
                result: { text: failed.content, isError: true } }]);
            expect(endEvents([mcp], [{ id: mcp.tool_use_id, name: 'mcp__happy__change_title' }])).toEqual([{ t: 'tool-call-end', call: mcp.tool_use_id,
                result: { text: mcp.content[0].text } }]);
        });

        it('joins text blocks, keeps images on their own field and skips non-text blocks', () => {
            const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAA' } };
            expect(endEvents([{ type: 'tool_result', tool_use_id: 'read-1', content: [{ type: 'text', text: 'line 1' }, image, { type: 'text', text: '\u001b[32mline 2\u001b[0m' }] }],
                [{ id: 'read-1', name: 'Read' }])).toEqual([{ t: 'tool-call-end', call: 'read-1',
                images: [{ mediaType: 'image/png', data: 'AAA' }], result: { text: 'line 1\nline 2' } }]);
            // Real ToolSearch record: only a tool_reference block, so there is no text to send.
            expect(endEvents([{ type: 'tool_result', tool_use_id: 'toolu_01CqLc93wGvohk9EtpH4arxU', content: [{ type: 'tool_reference', tool_name: 'mcp__happy__change_title' }] }],
                [{ id: 'toolu_01CqLc93wGvohk9EtpH4arxU', name: 'ToolSearch' }])).toEqual([{ t: 'tool-call-end', call: 'toolu_01CqLc93wGvohk9EtpH4arxU' }]);
        });

        it('keeps the first 6,000 and last 10,000 characters of a long body', () => {
            const body = 'H'.repeat(6_000) + 'M'.repeat(500) + 'T'.repeat(10_000);
            expect(endEvents([{ type: 'tool_result', tool_use_id: 'bash-long', content: body }], [{ id: 'bash-long', name: 'Bash' }]))
                .toEqual([{ t: 'tool-call-end', call: 'bash-long', result: { text: 'H'.repeat(6_000) + 'T'.repeat(10_000), omitted: 500 } }]);
        });

        it.each(['Skill', 'mcp__aplus-common__get_common_skill', 'mcp__aplus-company__get_skill'])('leaves the result out for the policy-redacted %s', (name) => {
            expect(endEvents([{ type: 'tool_result', tool_use_id: `redacted-${name}`, is_error: true, content: [{ type: 'text', text: 'product guidance body' }] }],
                [{ id: `redacted-${name}`, name }])).toEqual([{ t: 'tool-call-end', call: `redacted-${name}` }]);
        });

        // A CLI attached to an existing session never saw the tool_use, so it cannot tell whether the
        // tool is policy-redacted: fail closed instead of sending the body.
        it('leaves the result out when the call was never seen and its tool name is unknown', () => {
            const ended = mapClaudeLogMessageToSessionEnvelopes({ type: 'user', uuid: 'u-unseen', message: { role: 'user',
                content: [{ type: 'tool_result', tool_use_id: 'unseen-mcp-call', content: [{ type: 'text', text: 'company guidance body' }] }] } } as any,
                { currentTurnId: null });
            expect(ended.envelopes.filter(envelope => envelope.ev.t === 'tool-call-end').map(envelope => envelope.ev))
                .toEqual([{ t: 'tool-call-end', call: 'unseen-mcp-call' }]);
        });

        it('matches each parallel result to its own call by tool_use_id', () => {
            const events = endEvents([
                { type: 'tool_result', tool_use_id: 'grep-2', content: 'second', is_error: true },
                { type: 'tool_result', tool_use_id: 'skill-3', content: 'secret guidance' },
                { type: 'tool_result', tool_use_id: 'grep-1', content: [{ type: 'text', text: 'first' }] },
            ], [{ id: 'grep-1', name: 'Grep' }, { id: 'grep-2', name: 'Grep' }, { id: 'skill-3', name: 'Skill' }]);
            expect(events).toEqual([
                { t: 'tool-call-end', call: 'grep-2', result: { text: 'second', isError: true } },
                { t: 'tool-call-end', call: 'skill-3' },
                { t: 'tool-call-end', call: 'grep-1', result: { text: 'first' } },
            ]);
        });
    });

    it('exposes the generated session subagent id on Agent tool calls', () => {
        const started = mapClaudeLogMessageToSessionEnvelopes({
            type: 'assistant',
            uuid: 'a-agent-1',
            message: {
                role: 'assistant',
                content: [
                    {
                        type: 'tool_use',
                        id: 'tool-agent-1',
                        name: 'Agent',
                        input: {
                            description: 'Inspect translations',
                            prompt: 'Review all translation files',
                            mode: 'auto',
                        },
                    },
                ],
            },
        } as any, { currentTurnId: null });

        const toolCall = started.envelopes.find((envelope) => {
            return envelope.ev.t === 'tool-call-start'
                && envelope.ev.call === 'tool-agent-1';
        });

        expect(toolCall).toBeDefined();
        expect(toolCall?.ev).toEqual(expect.objectContaining({
            t: 'tool-call-start',
            name: 'Agent',
            title: 'Inspect translations',
            description: 'Inspect translations',
            args: expect.objectContaining({
                description: 'Inspect translations',
                prompt: 'Review all translation files',
                mode: 'auto',
                sessionSubagent: expect.any(String),
            }),
        }));

        if (toolCall?.ev.t === 'tool-call-start') {
            expect(isCuid(String(toolCall.ev.args.sessionSubagent))).toBe(true);
        }
    });

    it('uses parent_tool_use_id as subagent and emits subagent start', () => {
        const mappedSubagent = createId();
        const state = {
            currentTurnId: 'turn-1',
            providerSubagentToSessionSubagent: new Map<string, string>([['task-1', mappedSubagent]]),
        };

        const result = mapClaudeLogMessageToSessionEnvelopes({
            type: 'assistant',
            uuid: 'a-side-1',
            parent_tool_use_id: 'task-1',
            message: {
                role: 'assistant',
                content: [{ type: 'text', text: 'sidechain text' }],
            },
        } as any, state);

        expect(result.envelopes).toHaveLength(2);
        expect(result.envelopes[0].subagent).toBe(mappedSubagent);
        expect(result.envelopes[0].ev).toEqual({ t: 'start' });
        expect(result.envelopes[1].subagent).toBe(mappedSubagent);
        expect(result.envelopes[1].ev).toEqual({ t: 'text', text: 'sidechain text' });
    });

    it('buffers subagent messages until parent Task registration is known', () => {
        const state = { currentTurnId: null };

        const buffered = mapClaudeLogMessageToSessionEnvelopes({
            type: 'assistant',
            uuid: 'a-side-buffered-1',
            parent_tool_use_id: 'task-buffer-1',
            message: {
                role: 'assistant',
                content: [{ type: 'text', text: 'buffer me' }],
            },
        } as any, state);
        expect(buffered.envelopes).toHaveLength(0);

        const parent = mapClaudeLogMessageToSessionEnvelopes({
            type: 'assistant',
            uuid: 'a-parent-buffered-1',
            message: {
                role: 'assistant',
                content: [{
                    type: 'tool_use',
                    id: 'task-buffer-1',
                    name: 'Task',
                    input: { prompt: 'run side task' },
                }],
            },
        } as any, state);

        expect(parent.envelopes.some((envelope) => {
            return envelope.ev.t === 'tool-call-start'
                && envelope.ev.call === 'task-buffer-1';
        })).toBe(false);
        const bufferedText = parent.envelopes.find((envelope) => {
            return envelope.ev.t === 'text'
                && envelope.ev.text === 'buffer me';
        });
        expect(bufferedText?.subagent).toBeDefined();
        expect(isCuid(bufferedText!.subagent!)).toBe(true);
        expect(bufferedText?.subagent).not.toBe('task-buffer-1');
    });

    it('creates and tags subagent chain from Task prompt when parent_tool_use_id is absent', () => {
        const state = { currentTurnId: null };
        const prompt = 'Search for TypeScript 5.6 features';

        const taskToolUse = mapClaudeLogMessageToSessionEnvelopes({
            type: 'assistant',
            uuid: 'task-parent-assistant',
            message: {
                role: 'assistant',
                content: [{
                    type: 'tool_use',
                    id: 'task-call-1',
                    name: 'Task',
                    input: {
                        prompt,
                        description: 'Search TypeScript docs',
                    },
                }],
            },
        } as any, state);

        expect(taskToolUse.envelopes.some((envelope) => {
            return envelope.ev.t === 'tool-call-start'
                && envelope.ev.call === 'task-call-1';
        })).toBe(false);

        const sidechainRoot = mapClaudeLogMessageToSessionEnvelopes({
            type: 'user',
            uuid: 'sidechain-root',
            isSidechain: true,
            parentUuid: null,
            message: {
                role: 'user',
                content: prompt,
            },
        } as any, state);

        expect(sidechainRoot.envelopes).toHaveLength(2);
        const mappedSubagent = sidechainRoot.envelopes[0].subagent;
        expect(mappedSubagent).toBeDefined();
        expect(isCuid(mappedSubagent!)).toBe(true);
        expect(mappedSubagent).not.toBe('task-call-1');
        expect(sidechainRoot.envelopes[0].role).toBe('agent');
        expect(sidechainRoot.envelopes[0].subagent).toBe(mappedSubagent);
        expect(sidechainRoot.envelopes[0].ev).toEqual({ t: 'start', title: 'Search TypeScript docs' });
        expect(sidechainRoot.envelopes[1].subagent).toBe(mappedSubagent);
        expect(sidechainRoot.envelopes[1].ev).toEqual({ t: 'text', text: prompt });

        const sidechainChild = mapClaudeLogMessageToSessionEnvelopes({
            type: 'assistant',
            uuid: 'sidechain-child',
            isSidechain: true,
            parentUuid: 'sidechain-root',
            message: {
                role: 'assistant',
                content: [{ type: 'text', text: 'Subagent result' }],
            },
        } as any, state);

        expect(sidechainChild.envelopes).toHaveLength(1);
        expect(sidechainChild.envelopes[0].subagent).toBe(mappedSubagent);
        expect(sidechainChild.envelopes[0].ev).toEqual({ t: 'text', text: 'Subagent result' });
    });

    it('infers subagent for non-SDK sidechain fixture logs', () => {
        const fixturePath = join(__dirname, '__fixtures__', 'task_non_sdk.jsonl');
        const rows = readFileSync(fixturePath, 'utf8')
            .trim()
            .split('\n')
            .slice(0, 6)
            .map((line) => JSON.parse(line));

        const state = { currentTurnId: null };
        const envelopes = rows.flatMap((row) => {
            return mapClaudeLogMessageToSessionEnvelopes(row as any, state).envelopes;
        });

        const subagentRoot = envelopes.find((envelope) => {
            return envelope.ev.t === 'text'
                && envelope.ev.text.startsWith('Search the web for information about TypeScript 5.6');
        });
        expect(subagentRoot?.subagent).toBeDefined();
        expect(isCuid(subagentRoot!.subagent!)).toBe(true);
        expect(subagentRoot?.subagent).not.toBe('toolu_01EmKA8FJ7B2Ah9seGxK1Wct');

        const subagentChild = envelopes.find((envelope) => {
            return envelope.ev.t === 'text'
                && envelope.ev.text.includes("I'll search for information about TypeScript 5.6");
        });
        expect(subagentChild?.subagent).toBe(subagentRoot?.subagent);
    });

    it('emits stop for completed subagent when parent Task tool returns', () => {
        const mappedSubagent = createId();
        const state = {
            currentTurnId: 'turn-1',
            providerSubagentToSessionSubagent: new Map<string, string>([['task-2', mappedSubagent]]),
            hiddenParentToolCalls: new Set<string>(['task-2']),
        };

        const started = mapClaudeLogMessageToSessionEnvelopes({
            type: 'assistant',
            uuid: 'a-side-2',
            parent_tool_use_id: 'task-2',
            message: {
                role: 'assistant',
                content: [{ type: 'text', text: 'subagent running' }],
            },
        } as any, state);

        expect(started.envelopes.some((envelope) => {
            return envelope.ev.t === 'start' && envelope.subagent === mappedSubagent;
        })).toBe(true);

        const stopped = mapClaudeLogMessageToSessionEnvelopes({
            type: 'user',
            uuid: 'u-parent-2',
            isSidechain: false,
            message: {
                role: 'user',
                content: [{ type: 'tool_result', tool_use_id: 'task-2', content: 'done' }],
            },
        } as any, state);

        expect(stopped.envelopes).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    subagent: mappedSubagent,
                    ev: { t: 'stop' },
                }),
            ]),
        );
        expect(stopped.envelopes.some((envelope) => {
            return envelope.ev.t === 'tool-call-end'
                && envelope.ev.call === 'task-2';
        })).toBe(false);
    });

    it('does not emit envelopes for summary messages', () => {
        const result = mapClaudeLogMessageToSessionEnvelopes({
            type: 'summary',
            summary: 'Done',
            leafUuid: 'leaf-1',
        } as any, { currentTurnId: 'turn-1' });

        expect(result.currentTurnId).toBe('turn-1');
        expect(result.envelopes).toHaveLength(0);
    });

    it('does not emit envelopes for compact summary assistant messages', () => {
        const result = mapClaudeLogMessageToSessionEnvelopes({
            type: 'assistant',
            uuid: 'compact-summary-1',
            isCompactSummary: true,
            message: {
                role: 'assistant',
                content: [{ type: 'text', text: 'Long compaction summary' }],
            },
        } as any, { currentTurnId: 'turn-1' });

        expect(result.currentTurnId).toBe('turn-1');
        expect(result.envelopes).toHaveLength(0);
    });
});

describe('closeClaudeTurnWithStatus', () => {
    it('emits turn-end with provided status when turn is active', () => {
        const result = closeClaudeTurnWithStatus({ currentTurnId: 'turn-1' }, 'cancelled');
        expect(result.currentTurnId).toBeNull();
        expect(result.envelopes).toHaveLength(1);
        expect(result.envelopes[0].ev).toEqual({ t: 'turn-end', status: 'cancelled' });
    });

    // /compact 턴의 응답은 compact summary 하나뿐이다(claudeRemote 가 isCompactSummary 로 표시).
    // 이 턴이 turn-end 없이 끝나면 데스크톱은 종료를 받지 못해 600s 무진행 상한까지 "응답 중"이다
    // (2026-11-18 cmwija6rr1yieys2oeb3fondy, poll-stall-ceiling).
    it('closes a /compact turn whose only output is the compact summary with a turn-end', () => {
        const state: ClaudeSessionProtocolState = { currentTurnId: null };
        const summary = mapClaudeLogMessageToSessionEnvelopes({
            type: 'assistant',
            uuid: 'compact-summary-1',
            isCompactSummary: true,
            message: {
                role: 'assistant',
                content: [{ type: 'text', text: 'Long compaction summary' }],
            },
        } as any, state);
        state.currentTurnId = summary.currentTurnId;

        const closed = closeClaudeTurnWithStatus(state, 'completed');

        expect([...summary.envelopes, ...closed.envelopes].map((envelope) => envelope.ev.t)).toEqual(['turn-start', 'turn-end']);
    });

    // Claude Code 가 transcript 에 남기는 자체 요약은 user 줄이다. 기록 재생에서 이 줄이 턴을
    // 열면 닫아 줄 result 가 없어 턴이 열린 채 남는다.
    it('does not open a turn for a transcript compact summary user line', () => {
        const result = mapClaudeLogMessageToSessionEnvelopes({
            type: 'user',
            uuid: 'compact-summary-2',
            isCompactSummary: true,
            message: { role: 'user', content: 'This session is being continued from a previous conversation.' },
        } as any, { currentTurnId: null });

        expect(result.currentTurnId).toBeNull();
        expect(result.envelopes).toHaveLength(0);
    });
});

describe('closeClaudeTurnWithStatus failure reason', () => {
    // Saycode specs/channel-turn-failure-reasons — R2·R8.
    it('carries the failure reason and reset time on a failed turn-end', () => {
        const result = closeClaudeTurnWithStatus({ currentTurnId: 'turn-1' }, 'failed', false, { failureReason: 'usage_limit', resetsAt: 1765000000 });
        expect(result.envelopes[0].ev).toEqual({ t: 'turn-end', status: 'failed', failureReason: 'usage_limit', resetsAt: 1765000000 });
    });

    it('never puts a failure reason on a turn that did not fail', () => {
        for (const status of ['completed', 'cancelled'] as const) {
            const result = closeClaudeTurnWithStatus({ currentTurnId: 'turn-1' }, status, false, { failureReason: 'usage_limit' });
            expect(result.envelopes[0].ev).toEqual({ t: 'turn-end', status });
        }
    });
});

describe('failClaudeLaunchTurn', () => {
    // Desktop specs/headless-standalone-server R21: a launch that dies before its first SDK message
    // opened no turn, so the ordinary close was a no-op and every client stayed on "responding".
    it('opens and fails a turn when the launch produced nothing', () => {
        const state = { currentTurnId: null };
        const result = failClaudeLaunchTurn(state);
        expect(result.envelopes.map((envelope: { ev: unknown }) => envelope.ev)).toEqual([{ t: 'turn-start' }, { t: 'turn-end', status: 'failed' }]);
        expect(result.envelopes[0].turn).toBe(result.envelopes[1].turn);
        expect(result.currentTurnId).toBeNull();
    });

    it('fails the turn that is already open, once', () => {
        const result = failClaudeLaunchTurn({ currentTurnId: 'turn-1' });
        expect(result.envelopes.map((envelope: { ev: unknown }) => envelope.ev)).toEqual([{ t: 'turn-end', status: 'failed' }]);
    });

    it('answers a waiting channel request with its id', () => {
        const result = failClaudeLaunchTurn({ currentTurnId: null, pendingRequestId: 'core-req-9' });
        expect(result.envelopes.at(-1)?.ev).toEqual({ t: 'turn-end', status: 'failed', requestId: 'core-req-9' });
    });

    // Saycode specs/channel-turn-failure-reasons — R8: the launch failure's cause, when the launcher knows it.
    it('names why the launch failed on its turn-end', () => {
        const result = failClaudeLaunchTurn({ currentTurnId: 'turn-1' }, { failureReason: 'runtime_crashed' });
        expect(result.envelopes.at(-1)?.ev).toEqual({ t: 'turn-end', status: 'failed', failureReason: 'runtime_crashed' });
    });

    it('leaves the ordinary close a no-op for a run with nothing open', () => {
        expect(closeClaudeTurnWithStatus({ currentTurnId: null }, 'failed').envelopes).toEqual([]);
    });
});

describe('channel request correlation on turn boundaries', () => {
    // Saycode specs/desktop-messenger-channels. The handle rides the turn boundary because that
    // is what identifies *which* work a reply belongs to; "the last assistant message" and
    // "afterSeq" are both wrong as soon as another turn is in flight.
    const assistantText = {
        type: 'assistant',
        uuid: 'a-1',
        message: { role: 'assistant', model: 'claude', content: [{ type: 'text', text: 'working' }] },
        timestamp: '2025-01-01T00:00:00.000Z',
    } as any;

    it('stamps the pending request id on the turn it opens', () => {
        const state = { currentTurnId: null, pendingRequestId: 'core-req-1' };
        const result = mapClaudeLogMessageToSessionEnvelopes(assistantText, state);

        const start = result.envelopes.find((envelope) => (envelope.ev as { t: string }).t === 'turn-start');
        expect(start?.ev).toMatchObject({ t: 'turn-start', requestId: 'core-req-1' });
        // Consumed, so it cannot be inherited by whatever opens next.
        expect(state.pendingRequestId).toBeNull();
    });

    it('repeats the same id on the matching turn-end', () => {
        const state = { currentTurnId: null, pendingRequestId: 'core-req-1' };
        mapClaudeLogMessageToSessionEnvelopes(assistantText, state);
        const closed = closeClaudeTurnWithStatus(state, 'completed');

        expect(closed.envelopes[0].ev).toMatchObject({
            t: 'turn-end', status: 'completed', requestId: 'core-req-1',
        });
    });

    it('carries the terminal status, so a cancelled turn is not read as an answer', () => {
        const state = { currentTurnId: null, pendingRequestId: 'core-req-2' };
        mapClaudeLogMessageToSessionEnvelopes(assistantText, state);
        const closed = closeClaudeTurnWithStatus(state, 'cancelled');

        expect(closed.envelopes[0].ev).toMatchObject({
            t: 'turn-end', status: 'cancelled', requestId: 'core-req-2',
        });
    });

    it('leaves an ordinary in-app turn with no request id at all', () => {
        const state = { currentTurnId: null };
        const result = mapClaudeLogMessageToSessionEnvelopes(assistantText, state);
        const start = result.envelopes.find((envelope) => (envelope.ev as { t: string }).t === 'turn-start');

        expect(start?.ev).toEqual({ t: 'turn-start' });
        expect(closeClaudeTurnWithStatus(state, 'completed').envelopes[0].ev)
            .toEqual({ t: 'turn-end', status: 'completed' });
    });

    it('does not let a later turn inherit a consumed id', () => {
        const state = { currentTurnId: null, pendingRequestId: 'core-req-3' };
        mapClaudeLogMessageToSessionEnvelopes(assistantText, state);
        closeClaudeTurnWithStatus(state, 'completed');

        // A second, unrelated turn opens with nothing pending.
        const second = mapClaudeLogMessageToSessionEnvelopes({ ...assistantText, uuid: 'a-2' }, state);
        const start = second.envelopes.find((envelope) => (envelope.ev as { t: string }).t === 'turn-start');
        expect(start?.ev).toEqual({ t: 'turn-start' });
    });
})

describe('channel correlation on runs that produce no text', () => {
    const assistantText = {
        type: 'assistant',
        uuid: 'a-1',
        message: { role: 'assistant', model: 'claude', content: [{ type: 'text', text: 'working' }] },
        timestamp: '2025-01-01T00:00:00.000Z',
    } as any;

    it('answers a request whose run failed before producing any text', () => {
        // A turn only opens on mapped activity. Without this the pending id is stranded: the
        // caller waits forever, and the next unrelated turn inherits the id.
        const state = { currentTurnId: null, pendingRequestId: 'core-req-1' };
        const closed = closeClaudeTurnWithStatus(state, 'failed');

        expect(closed.envelopes.map((envelope) => (envelope.ev as { t: string }).t))
            .toEqual(['turn-start', 'turn-end']);
        expect(closed.envelopes[0].ev).toMatchObject({ requestId: 'core-req-1' });
        expect(closed.envelopes[1].ev).toMatchObject({ status: 'failed', requestId: 'core-req-1' });
        expect(state.pendingRequestId).toBeNull();
    });

    it('stays silent for an in-app run that produced nothing', () => {
        const state = { currentTurnId: null };
        expect(closeClaudeTurnWithStatus(state, 'completed').envelopes).toHaveLength(0);
    });

    it('never bleeds a channel id into the next ordinary turn', () => {
        // Channel request A, then an ordinary Desktop turn B, across each path that can end a
        // turn: a clean close, an empty terminal result, and a cancel.
        for (const status of ['completed', 'failed', 'cancelled'] as const) {
            const state = { currentTurnId: null, pendingRequestId: 'core-req-A' };
            mapClaudeLogMessageToSessionEnvelopes(assistantText, state);
            closeClaudeTurnWithStatus(state, status);

            const ordinary = mapClaudeLogMessageToSessionEnvelopes({ ...assistantText, uuid: 'b-1' }, state);
            const start = ordinary.envelopes.find((envelope) => (envelope.ev as { t: string }).t === 'turn-start');
            expect(start?.ev).toEqual({ t: 'turn-start' });
            expect(closeClaudeTurnWithStatus(state, 'completed').envelopes[0].ev)
                .toEqual({ t: 'turn-end', status: 'completed' });
        }
    });

    it('does not bleed after a textless terminal result either', () => {
        const state = { currentTurnId: null, pendingRequestId: 'core-req-A' };
        closeClaudeTurnWithStatus(state, 'failed');

        const ordinary = mapClaudeLogMessageToSessionEnvelopes({ ...assistantText, uuid: 'b-2' }, state);
        const start = ordinary.envelopes.find((envelope) => (envelope.ev as { t: string }).t === 'turn-start');
        expect(start?.ev).toEqual({ t: 'turn-start' });
    });

    it('reuses the channel request for the turn after a background task notification', () => {
        const state = { currentTurnId: null, pendingRequestId: 'core-req-bg' };
        mapClaudeLogMessageToSessionEnvelopes({
            type: 'assistant',
            uuid: 'bg-assistant',
            message: {
                role: 'assistant',
                content: [{ type: 'tool_use', id: 'tool-bg', name: 'Agent', input: { run_in_background: true } }],
            },
        } as any, state);
        const result = mapClaudeLogMessageToSessionEnvelopes({
            type: 'user',
            uuid: 'bg-result',
            message: {
                role: 'user',
                content: [{
                    type: 'tool_result',
                    tool_use_id: 'tool-bg',
                    content: 'Async agent launched successfully.\nagentId: task-bg-1',
                }],
            },
        } as any, state);
        expect(result.envelopes).toEqual(expect.arrayContaining([
            expect.objectContaining({ ev: expect.objectContaining({ t: 'tool-call-end', call: 'tool-bg', backgroundTaskId: 'task-bg-1' }) }),
        ]));
        closeClaudeTurnWithStatus(state, 'completed');

        mapClaudeLogMessageToSessionEnvelopes({
            type: 'user',
            uuid: 'bg-notification',
            happyTaskNotification: true,
            message: {
                role: 'user',
                content: '<task-notification>\n<task-id>task-bg-1</task-id>\n<tool-use-id>tool-bg</tool-use-id>\n<status>completed</status>\n</task-notification>',
            },
        } as any, state);
        const resumed = mapClaudeLogMessageToSessionEnvelopes({
            type: 'assistant',
            uuid: 'bg-follow-up',
            message: { role: 'assistant', content: [{ type: 'text', text: 'background work is complete' }] },
        } as any, state);
        expect(resumed.envelopes.find((item) => item.ev.t === 'turn-start')?.ev)
            .toMatchObject({ t: 'turn-start', requestId: 'core-req-bg' });
    });

    it('correlates a hidden Task launch before dropping its parent tool envelope', () => {
        const state = { currentTurnId: null, pendingRequestId: 'core-req-task' };
        mapClaudeLogMessageToSessionEnvelopes({
            type: 'assistant', uuid: 'task-assistant',
            message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tool-task', name: 'Task', input: { run_in_background: true } }] },
        } as any, state);
        const result = mapClaudeLogMessageToSessionEnvelopes({
            type: 'user', uuid: 'task-result',
            message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-task', content: 'Async agent launched successfully.\nagentId: task-hidden-1' }] },
        } as any, state);
        expect(result.envelopes.some((item) => item.ev.t === 'tool-call-end')).toBe(false);
        closeClaudeTurnWithStatus(state, 'completed');
        mapClaudeLogMessageToSessionEnvelopes({
            type: 'user', uuid: 'task-notification', happyTaskNotification: true,
            message: { role: 'user', content: '<task-notification><task-id>task-hidden-1</task-id></task-notification>' },
        } as any, state);
        const resumed = mapClaudeLogMessageToSessionEnvelopes({
            type: 'assistant', uuid: 'task-follow-up',
            message: { role: 'assistant', content: [{ type: 'text', text: 'hidden task complete' }] },
        } as any, state);
        expect(resumed.envelopes.find((item) => item.ev.t === 'turn-start')?.ev)
            .toMatchObject({ t: 'turn-start', requestId: 'core-req-task' });
    });

    it('does not attach an unrelated task notification to an ordinary turn', () => {
        const state = { currentTurnId: null };
        mapClaudeLogMessageToSessionEnvelopes({
            type: 'user', uuid: 'unknown-notification', happyTaskNotification: true,
            message: { role: 'user', content: '<task-notification><task-id>unknown</task-id></task-notification>' },
        } as any, state);
        const resumed = mapClaudeLogMessageToSessionEnvelopes({
            type: 'assistant', uuid: 'ordinary-follow-up',
            message: { role: 'assistant', content: [{ type: 'text', text: 'ordinary' }] },
        } as any, state);
        expect(resumed.envelopes.find((item) => item.ev.t === 'turn-start')?.ev).toEqual({ t: 'turn-start' });
    });

    // Claude Code consumes a notification that arrives while idle as a plain `user` row (string
    // content, `origin.kind: task-notification`) — no attachment row, so no scanner marker. The
    // SDK reports the same completion as a `system`/`task_notification` message on its own stream.
    const idleNotificationContent = '<task-notification>\n<task-id>task-idle-1</task-id>\n'
        + '<tool-use-id>tool-idle</tool-use-id>\n<status>completed</status>\n</task-notification>';
    const idleNotificationRow = {
        type: 'user',
        uuid: 'idle-notification',
        isSidechain: false,
        origin: { kind: 'task-notification', producer: 'session-task' },
        message: { role: 'user', content: idleNotificationContent },
    };
    const launchBackgroundTaskAndClose = (requestId: string) => {
        const state = { currentTurnId: null, pendingRequestId: requestId };
        mapClaudeLogMessageToSessionEnvelopes({
            type: 'assistant', uuid: 'idle-launch',
            message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tool-idle', name: 'Agent', input: { run_in_background: true } }] },
        } as any, state);
        mapClaudeLogMessageToSessionEnvelopes({
            type: 'user', uuid: 'idle-launch-result',
            message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-idle', content: 'Async agent launched successfully.\nagentId: task-idle-1' }] },
        } as any, state);
        closeClaudeTurnWithStatus(state, 'completed');
        return state;
    };
    const followUpTurnStart = (state: Parameters<typeof mapClaudeLogMessageToSessionEnvelopes>[1]) => {
        const resumed = mapClaudeLogMessageToSessionEnvelopes({
            type: 'assistant', uuid: 'idle-follow-up',
            message: { role: 'assistant', content: [{ type: 'text', text: 'background work is complete' }] },
        } as any, state);
        return resumed.envelopes.find((item) => item.ev.t === 'turn-start')?.ev;
    };

    it('reuses the channel request when the SDK reports an idle background task notification', () => {
        const state = launchBackgroundTaskAndClose('core-req-idle-sdk');
        const converter = new SDKToLogConverter({ sessionId: 'session-idle', cwd: process.cwd(), gitBranch: 'main', version: 'test' });
        const notification = converter.convert({
            type: 'system',
            subtype: 'task_notification',
            task_id: 'task-idle-1',
            tool_use_id: 'tool-idle',
            status: 'completed',
            output_file: '/tmp/task-idle-1.output',
            summary: 'Agent finished',
            uuid: 'sdk-idle-notification',
            session_id: 'session-idle',
        } as any);
        mapClaudeLogMessageToSessionEnvelopes(notification as any, state);

        expect(followUpTurnStart(state)).toEqual({ t: 'turn-start', requestId: 'core-req-idle-sdk' });
    });

    it('reuses the channel request from an idle task notification row', () => {
        const state = launchBackgroundTaskAndClose('core-req-idle-row');
        mapClaudeLogMessageToSessionEnvelopes(idleNotificationRow as any, state);

        expect(followUpTurnStart(state)).toEqual({ t: 'turn-start', requestId: 'core-req-idle-row' });
    });

    it('keeps the re-armed request when the idle row follows the SDK notification', () => {
        const state = launchBackgroundTaskAndClose('core-req-idle-both');
        mapClaudeLogMessageToSessionEnvelopes({
            type: 'system', subtype: 'task_notification', uuid: 'sdk-idle-both', task_id: 'task-idle-1', tool_use_id: 'tool-idle',
        } as any, state);
        const row = mapClaudeLogMessageToSessionEnvelopes(idleNotificationRow as any, state);

        // An empty turn here would answer the channel request before the provider's follow-up.
        expect(row.envelopes.map((item) => item.ev.t)).toEqual(['text']);
        expect(followUpTurnStart(state)).toEqual({ t: 'turn-start', requestId: 'core-req-idle-both' });
    });
});

it('preserves typed browser quota failures in the tool end receipt', () => {
 const state={currentTurnId:null};
 mapClaudeLogMessageToSessionEnvelopes({type:'assistant',message:{content:[{type:'tool_use',id:'browser-quota',name:'browser_task_create_space',input:{}}]}} as any,state);
 const result=mapClaudeLogMessageToSessionEnvelopes({type:'user',message:{content:[{type:'tool_result',tool_use_id:'browser-quota',is_error:true,content:[{type:'text',text:JSON.stringify({error:{code:'QUOTA_EXCEEDED',quotaKind:'spaces'}})}]}]}} as any,state);
 expect(result.envelopes.find(e=>e.ev.t==='tool-call-end')?.ev).toMatchObject({browserQuotaKind:'spaces'});
});

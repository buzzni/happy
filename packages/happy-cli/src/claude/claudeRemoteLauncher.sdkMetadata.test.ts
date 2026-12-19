import { describe, expect, it, vi } from 'vitest';
import { query, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { claudeRemoteLauncher } from './claudeRemoteLauncher';
import type { Session } from './session';
import type { EnhancedMode } from './loop';
import { MessageQueue2 } from '@/utils/MessageQueue2';
import { hashObject } from '@/utils/deterministicJson';

vi.mock('@anthropic-ai/claude-agent-sdk', async (original) => ({
    ...await original<typeof import('@anthropic-ai/claude-agent-sdk')>(),
    query: vi.fn(),
}));

function assistant(id: string) {
    return {
        type: 'assistant',
        uuid: `uuid-${id}`,
        session_id: '',
        parent_tool_use_id: null,
        message: {
            id, role: 'assistant', model: 'claude-sonnet-5',
            content: [{ type: 'text', text: 'hi' }],
            usage: { input_tokens: 1, output_tokens: 1 },
        },
    };
}

function streamEvent(event: Record<string, unknown>) {
    return { type: 'stream_event', uuid: `stream-${String(event.type)}`, session_id: '', parent_tool_use_id: null, event };
}

async function runOneTurn(onAssistant: () => void = () => {}) {
    const queue = new MessageQueue2<EnhancedMode>(hashObject);
    const handlers = new Map<string, () => Promise<unknown>>();
    const client = {
        sessionId: 'sdk-metadata-test',
        rpcHandlerManager: { registerHandler: (name: string, handler: () => Promise<unknown>) => handlers.set(name, handler) },
        updateAgentState: vi.fn(), updateMetadata: vi.fn(), getMetadata: () => ({}),
        setClaudeRuntimeAccount: vi.fn(), sendClaudeSessionMessage: vi.fn(), sendStreamDelta: vi.fn(),
        setPendingTurnRequestId: vi.fn(), sendFinalAnswerForChannelTurn: vi.fn(),
        applyClaudeTurnResult: vi.fn(), noteContextUsageSignal: vi.fn(), closeClaudeSessionTurn: vi.fn(), sendSessionEvent: vi.fn(),
        noteClaudeStreamEvent: vi.fn(),
    };
    vi.mocked(query).mockImplementation(({ prompt }) => {
        const response = (async function* () {
            yield { type: 'system', subtype: 'init', session_id: '', tools: ['Read'], mcp_servers: [{ name: 'notion', status: 'connected' }], slash_commands: ['/compact'], skills: ['docx'], plugins: [], apiKeySource: 'none' };
            for await (const _message of prompt as AsyncIterable<SDKUserMessage>) {
                onAssistant();
                yield streamEvent({ type: 'message_start', message: { id: 'msg-1' } });
                yield assistant('msg-1');
                yield streamEvent({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } });
                yield { type: 'result', subtype: 'success', result: 'hi', is_error: false, uuid: 'result-1' };
                void handlers.get('switch')!();
                return;
            }
        })();
        return Object.assign(response, {
            mcpServerStatus: async () => [],
            setPermissionMode: async () => {},
        }) as unknown as ReturnType<typeof query>;
    });
    queue.push('hello', { permissionMode: 'default', model: 'claude-sonnet-5' });
    const session = {
        lessonReviewLifecycle: { controller: new AbortController(), completedAssistantTurns: 0 },
        cancelLessonReview: vi.fn(),
        sessionId: null, path: process.cwd(), queue, client, mcpServers: {},
        api: { push: () => ({ sendSessionNotification: vi.fn() }) },
        consumeOneTimeFlags: vi.fn(), onThinkingChange: vi.fn(),
    } as unknown as Session;
    await claudeRemoteLauncher(session);
    return client;
}


// aplus-dev-studio specs/platform-speed-optimization V1-4(e) — system/init repeats every turn; the same lists are not written back.
describe('claudeRemoteLauncher SDK metadata', () => {
    it('asks for a skipped write when system/init reports the lists the session already holds', async () => {
        const client = await runOneTurn();
        const call = client.updateMetadata.mock.calls.find(([, options]) => (options as { skipUnchanged?: boolean } | undefined)?.skipUnchanged);
        expect(call).toBeDefined();
        const handler = call![0] as (metadata: Record<string, unknown>) => Record<string, unknown>;
        const held = { path: '/w', tools: ['Read'], slashCommands: ['/compact'], mcpServers: [{ name: 'notion', status: 'connected' }], skills: ['docx'], plugins: [] };
        expect(handler(held)).toBe(held);
        expect(handler({ ...held, tools: [] })).toEqual({ ...held, tools: ['Read'] });
    });
});

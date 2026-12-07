/**
 * A stop must close the stopped turn after the transcript it already produced. Tool calls wait in
 * the outgoing queue for their results; closing the turn ahead of them let the late flush open an
 * unlinked "cleanup" turn that never closed, and the next request was answered inside it with no
 * turn-start of its own (Saycode desktop alert analysis, 2026-12-07).
 */
import { describe, expect, it, vi } from 'vitest';
import { query, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { SessionEnvelope, SessionTurnEndStatus } from '@slopus/happy-wire';
import { claudeRemoteLauncher } from './claudeRemoteLauncher';
import { closeClaudeTurnWithStatus, mapClaudeLogMessageToSessionEnvelopes, type ClaudeSessionProtocolState } from './utils/sessionProtocolMapper';
import type { RawJSONLines } from './types';
import type { Session } from './session';
import type { EnhancedMode } from './loop';
import { MessageQueue2 } from '@/utils/MessageQueue2';
import { hashObject } from '@/utils/deterministicJson';

vi.mock('@anthropic-ai/claude-agent-sdk', async (original) => ({
    ...await original<typeof import('@anthropic-ai/claude-agent-sdk')>(),
    query: vi.fn(),
}));
vi.mock('./utils/claudeCheckSession', () => ({ claudeCheckSession: () => true }));
vi.mock('./sdk/credentialPin', async original => ({
    ...await original<typeof import('./sdk/credentialPin')>(),
    queryWithPinnedEndpoint: (create: typeof query, params: Parameters<typeof query>[0]) => create(params),
}));

const MODE: EnhancedMode = { permissionMode: 'default', model: 'claude-sonnet-5' };

const toolUse = {
    type: 'assistant', uuid: 'uuid-tool', session_id: 'claude-1', parent_tool_use_id: null,
    message: {
        id: 'msg-tool', role: 'assistant', model: 'claude-sonnet-5',
        content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'sleep 60', description: 'Wait' } }],
        usage: { input_tokens: 5, output_tokens: 3 },
    },
};

const text = {
    type: 'assistant', uuid: 'uuid-text', session_id: 'claude-1', parent_tool_use_id: null,
    message: { id: 'msg-text', role: 'assistant', model: 'claude-sonnet-5', content: [{ type: 'text', text: 'Checking.' }], usage: { input_tokens: 5, output_tokens: 3 } },
};

async function stopDuringToolCall(output: readonly object[]) {
    const queue = new MessageQueue2<EnhancedMode>(hashObject);
    const handlers = new Map<string, () => Promise<unknown>>();
    const protocol: ClaudeSessionProtocolState = { currentTurnId: null };
    const envelopes: SessionEnvelope[] = [];
    const client = {
        sessionId: 'happy-session-1',
        rpcHandlerManager: { registerHandler: (name: string, handler: () => Promise<unknown>) => handlers.set(name, handler) },
        updateAgentState: vi.fn(), updateMetadata: vi.fn(), getMetadata: () => ({}),
        setClaudeRuntimeAccount: vi.fn(), sendStreamDelta: vi.fn(), sendFinalAnswerForChannelTurn: vi.fn(),
        sendClaudeSessionMessage: vi.fn((body: RawJSONLines) => { envelopes.push(...mapClaudeLogMessageToSessionEnvelopes(body, protocol).envelopes); }),
        setPendingTurnRequestId: vi.fn((id: string | null) => { protocol.pendingRequestId = id; }),
        closeClaudeSessionTurn: vi.fn((status: SessionTurnEndStatus) => { envelopes.push(...closeClaudeTurnWithStatus(protocol, status).envelopes); }),
        applyClaudeTurnResult: vi.fn(), noteContextUsageSignal: vi.fn(), sendSessionEvent: vi.fn(), failClaudeLaunchTurn: vi.fn(),
    };
    let generations = 0;
    vi.mocked(query).mockImplementation(({ prompt, options }) => {
        generations += 1;
        const generation = generations;
        const response = (async function* () {
            yield { type: 'system', subtype: 'init', session_id: '', tools: [], mcp_servers: [], apiKeySource: 'none' };
            for await (const _message of prompt as AsyncIterable<SDKUserMessage>) {
                if (generation > 1) return;
                for (const message of output) yield message;
                // The stop arrives while the tool call still waits in the outgoing queue for its result.
                void handlers.get('abort')!();
                const signal = options!.abortController!.signal;
                if (!signal.aborted) await new Promise((resolve) => signal.addEventListener('abort', resolve));
                return;
            }
        })();
        return Object.assign(response, { mcpServerStatus: async () => [], setPermissionMode: async () => {} }) as unknown as ReturnType<typeof query>;
    });
    queue.push('hello', MODE);
    const session = {
        lessonReviewLifecycle: { controller: new AbortController(), completedAssistantTurns: 0 },
        cancelLessonReview: vi.fn(), onAbort: vi.fn(),
        sessionId: 'claude-1', path: process.cwd(), queue, client, mcpServers: {},
        api: { push: () => ({ sendSessionNotification: vi.fn() }) },
        consumeOneTimeFlags: vi.fn(), onThinkingChange: vi.fn(),
    } as unknown as Session;
    const run = claudeRemoteLauncher(session);
    await vi.waitFor(() => expect(client.sendSessionEvent).toHaveBeenCalledWith({ type: 'message', message: 'Aborted by user' }), { timeout: 5_000 });
    // Past the queue's tool-call delay: a late flush would have opened its own turn by now.
    await new Promise((resolve) => setTimeout(resolve, 400));
    await handlers.get('switch')!();
    await run;
    return { envelopes, protocol };
}

describe('stopping a remote Claude turn (claudeRemoteLauncher)', () => {
    it.each([
        ['the tool call is its first output', [toolUse], ['turn-start', 'tool-call-start', 'tool-call-end', 'turn-end:cancelled']],
        ['text preceded the tool call', [text, toolUse], ['turn-start', 'text', 'tool-call-start', 'tool-call-end', 'turn-end:cancelled']],
    ])('closes the stopped turn after the tool call still waiting in the outgoing queue when %s', async (_case, output, expected) => {
        const { envelopes, protocol } = await stopDuringToolCall(output);
        const boundaries = envelopes.map(envelope => envelope.ev.t === 'turn-end' ? `turn-end:${envelope.ev.status}` : envelope.ev.t);

        expect(boundaries).toEqual(expected);
        expect(protocol.currentTurnId).toBeNull();
    });
});

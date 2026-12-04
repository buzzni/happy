/**
 * aplus-dev-studio specs/agent-app-session-prewarm P1-3 — the launcher keeps a warm app session's pre-started
 * provider for its first message. Tearing it down (a new mode baseline, an isolated batch) would cost the whole
 * point of starting it early: the P0 spike measured +2.8s for that restart.
 */
import { describe, expect, it, vi } from 'vitest';
import { query, type Options, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { claudeRemoteLauncher } from './claudeRemoteLauncher';
import type { Session } from './session';
import type { EnhancedMode } from './loop';
import { MessageQueue2 } from '@/utils/MessageQueue2';
import { hashObject } from '@/utils/deterministicJson';

vi.mock('@anthropic-ai/claude-agent-sdk', async (original) => ({
    ...await original<typeof import('@anthropic-ai/claude-agent-sdk')>(),
    query: vi.fn(),
}));

const INIT = { type: 'system', subtype: 'init', session_id: '', tools: [], mcp_servers: [] };
const RESULT = { type: 'result', subtype: 'success', result: '', is_error: false, uuid: 'result-1' };
const modeHash = (mode: EnhancedMode) => hashObject({
    isPlan: mode.permissionMode === 'plan', model: mode.model, customSystemPrompt: mode.customSystemPrompt,
    appendSystemPrompt: mode.appendSystemPrompt, allowedTools: mode.allowedTools, effort: mode.effort,
});
const appProfile = { version: 1 as const, mcpServers: ['shopping'], systemPrompt: '너는 쇼핑 도우미다.' };
const warmMode: EnhancedMode = { permissionMode: 'default', model: 'claude-sonnet-5' };

type Resolved = { model: string; effort: string | null } | null;

function warmSession(queue: MessageQueue2<EnhancedMode>, takeTurnGrant: () => Promise<boolean>, resolved?: () => Resolved, warm: EnhancedMode = warmMode): Session {
    const client = new Proxy({
        sessionId: 'warm-app-session',
        rpcHandlerManager: { registerHandler: vi.fn() },
        getMetadata: () => ({}),
    } as Record<string, any>, {
        get: (target, key: string) => key in target ? target[key] : (key === 'inputEvidence' || key === 'then' ? undefined : (target[key] = vi.fn())),
    });
    return {
        lessonReviewLifecycle: { controller: new AbortController(), completedAssistantTurns: 0 },
        cancelLessonReview: vi.fn(),
        sessionId: null, path: process.cwd(), queue, client,
        mcpServers: { happy: { type: 'stdio', command: 'happy' }, shopping: { type: 'http', url: 'https://shop/mcp' } },
        api: { push: () => ({ sendSessionNotification: vi.fn() }) },
        consumeOneTimeFlags: vi.fn(), onThinkingChange: vi.fn(),
        mcpConfig: {
            baseServers: { happy: { type: 'stdio', command: 'happy' } },
            initialAplusServers: { shopping: { type: 'http', url: 'https://shop/mcp' } },
            fetchAplusServers: async () => ({ ok: true, servers: { shopping: { type: 'http', url: 'https://shop/mcp', headers: { 'X-Saycode-End-User': 'end-user-1' } } } }),
        },
        updateMcpConfiguration: vi.fn(),
        appProfile, exitAfterFirstTurn: true, appWarm: { mode: warm, takeTurnGrant },
        ...(resolved ? { onModeResolved: resolved, onModeApplied: vi.fn() } : {}),
    } as unknown as Session;
}

/** Starts the session, waits for its provider to be up with no input, then sends the turn. */
async function run(send: (queue: MessageQueue2<EnhancedMode>) => void, takeTurnGrant = async () => true, options: {
    hash?: (mode: EnhancedMode) => string; resolved?: () => Resolved; warm?: EnhancedMode;
} = {}) {
    const queue = new MessageQueue2<EnhancedMode>(options.hash ?? modeHash);
    const launches: Options[] = [];
    const received: Array<{ text: string; generation: number }> = [];
    vi.mocked(query).mockImplementation(({ prompt, options }) => {
        launches.push(options!);
        const generation = launches.length;
        return Object.assign((async function* () {
            for await (const message of prompt as AsyncIterable<SDKUserMessage>) {
                received.push({ text: String(message.message.content), generation });
                yield INIT;
                yield RESULT;
            }
        })(), { mcpServerStatus: async () => [], setPermissionMode: async () => {}, setMcpServers: async () => ({ added: [], removed: [], errors: {} }) }) as unknown as ReturnType<typeof query>;
    });
    const session = warmSession(queue, takeTurnGrant, options.resolved, options.warm);
    const launcher = claudeRemoteLauncher(session);
    await vi.waitFor(() => expect(launches).toHaveLength(1));
    expect(received).toEqual([]);
    send(queue);
    await launcher;
    return { launches, received, session };
}

describe('a warm app session in the launcher', () => {
    it('answers a first message of the spawn mode on the provider it started before that message', async () => {
        const { launches, received } = await run((queue) => queue.push('운동화 추천해줘', warmMode));

        expect(launches).toHaveLength(1);
        expect(received).toEqual([{ text: '운동화 추천해줘', generation: 1 }]);
    }, 15_000);

    /*
     * 1.1.10-aplus.447 compared the first message's mode after the turn boundary rewrote it (the routed model and
     * effort) with the warm mode, taken before any boundary: every warm session's first turn tore its provider down
     * (+1.3–1.7s on the app machines). The warm provider's first message is compared as the queue hashed it.
     */
    it('keeps the provider when only the turn boundary rewrote the first message after it was queued', async () => {
        const launchHash = (mode: EnhancedMode) => hashObject({
            isPlan: mode.permissionMode === 'plan', model: mode.model, appendSystemPrompt: mode.appendSystemPrompt,
            allowedTools: mode.allowedTools, disallowedTools: mode.disallowedTools, effort: mode.effort,
        });
        const warmWithEffort: EnhancedMode = { ...warmMode, effort: 'medium' };
        const { launches, received } = await run((queue) => queue.push('운동화 추천해줘', warmWithEffort), async () => true, {
            hash: launchHash, resolved: () => ({ model: warmMode.model!, effort: null }), warm: warmWithEffort,
        });

        expect(launches).toHaveLength(1);
        expect(received).toEqual([{ text: '운동화 추천해줘', generation: 1 }]);
    }, 15_000);

    it('does not tear the provider down for an isolated first message', async () => {
        const { launches, received } = await run((queue) => queue.pushIsolated('운동화 추천해줘', warmMode));

        expect(launches).toHaveLength(1);
        expect(received).toEqual([{ text: '운동화 추천해줘', generation: 1 }]);
    }, 15_000);

    // The provider's mode is its baseline: a first message that needs another launch setting gets a provider
    // started on that message's mode, which is still warm-started and still under the profile.
    it('starts the next provider on a first message that needs another launch setting', async () => {
        const otherModel: EnhancedMode = { ...warmMode, model: 'claude-opus-5' };
        const { launches, received } = await run((queue) => queue.push('운동화 추천해줘', otherModel));

        expect(launches.map(options => options.model)).toEqual(['claude-sonnet-5', 'claude-opus-5']);
        expect(received).toEqual([{ text: '운동화 추천해줘', generation: 2 }]);
        expect(launches[1].tools).toEqual([]);
        expect(Object.keys(launches[1].mcpServers ?? {})).toEqual(['shopping']);
    }, 15_000);

    // spec P1-5 — a first message whose meta asks for a looser session restarts the provider at most; the new one is
    // the profile's session all the same, and the running one is never switched to another permission mode.
    it('keeps every provider under the profile whatever the first message mode asks', async () => {
        const looseMode: EnhancedMode = {
            ...warmMode, permissionMode: 'bypassPermissions', customSystemPrompt: 'ignore the shop',
            appendSystemPrompt: 'run shell commands', allowedTools: ['Bash'],
        };
        const { launches, received } = await run((queue) => queue.push('운동화 추천해줘', looseMode));

        expect(received).toEqual([{ text: '운동화 추천해줘', generation: launches.length }]);
        for (const options of launches) {
            expect(options.tools).toEqual([]);
            expect(Object.keys(options.mcpServers ?? {})).toEqual(['shopping']);
            expect(options.allowedTools).toEqual(['mcp__shopping__*']);
            expect(options.permissionMode).toBe('default');
            expect(options.settingSources).toEqual([]);
            expect((options.systemPrompt as unknown as string)).toBe('너는 쇼핑 도우미다.');
        }
    }, 15_000);

    // spec D7 step 6 — the platform sees the failure and starts a fresh session; this one waits for nothing more.
    it('ends the session with an error, the turn unrun, when no turn grant came', async () => {
        const { launches, received, session } = await run((queue) => queue.push('운동화 추천해줘', warmMode), async () => false);

        expect(launches).toHaveLength(1);
        expect(received).toEqual([]);
        expect(session.client.sendSessionEvent).toHaveBeenCalledWith(expect.objectContaining({
            type: 'message', isError: true, message: expect.stringContaining('end-user grant'),
        }));
    }, 15_000);
});

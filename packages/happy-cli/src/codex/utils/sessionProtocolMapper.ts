import { textFromUserItem } from '../codexThreadFork';
import { browserQuotaFailure } from '../../utils/browserQuotaFailure';
import { isSessionDigestMcpInvocation } from './sessionDigestMcpInvocation';
import { isSeiDiscoveryMcpInvocation, seiDiscoveryMcpResult } from './seiDiscoveryMcpInvocation';
import { randomUUID } from 'node:crypto';
import { createId } from '@paralleldrive/cuid2';
import type { ReasoningOutput } from './reasoningProcessor';
import type { DiffToolCall, DiffToolResult } from './diffProcessor';
import { createEnvelope, sessionTurnFailureReasonSchema, type CreateEnvelopeOptions, type SessionEnvelope, type SessionTurnFailureReason } from '@slopus/happy-wire';
import type { Thread, ThreadItem, ThreadTurn } from '../codexAppServerTypes';

export type CodexTurnState = {
    currentTurnId: string | null;
    /**
     * Correlation for a turn that answers an external messenger request
     * (Saycode specs/desktop-messenger-channels). Set before the turn opens and consumed by the
     * `turn-start` it stamps; held in `currentRequestId` for the matching `turn-end`. Kept apart
     * so an id waiting for a turn that never opens cannot be inherited by a later, unrelated one.
     */
    pendingRequestId?: string | null;
    currentRequestId?: string | null;
    currentProviderTurnId?: string | null;
    /**
     * Provider turn id → the protocol turn it opened (Saycode specs/desktop-messenger-channels R8/R9).
     *
     * Recorded because an approval request is the one thing that needs to name its turn but is not
     * given one: `ApprovalHandler`'s params carry no turn or thread id, and the approval arrives
     * *before* the `exec_command_begin`/`patch_apply_begin` whose `tool-call-start` would have
     * established call-level membership — and that event's `call_id` is a different namespace from
     * the approval's `itemId` anyway. The provider turn id is supplied on both sides, so it is the
     * only correlation here that is not a guess about what is current.
     *
     * Entries live only as long as their turn: the close paths drop them, and `codexProtocolTurnFor`
     * additionally requires the mapped turn to still be open, so a stale provider turn id resolves
     * to nothing rather than to the wrong turn.
     */
    providerTurnToProtocol?: Map<string, string>;
    startedSubagents?: Set<string>;
    activeSubagents?: Set<string>;
    providerSubagentToSessionSubagent?: Map<string, string>;
};

type CodexMapperResult = {
    currentTurnId: string | null;
    currentProviderTurnId: string | null;
    startedSubagents: Set<string>;
    activeSubagents: Set<string>;
    providerSubagentToSessionSubagent: Map<string, string>;
    envelopes: SessionEnvelope[];
};

type LegacyToolLikeMessage = {
    type: 'tool-call' | 'tool-call-result';
    callId: string;
    name?: string;
    input?: unknown;
    output?: {
        content?: string;
        status?: 'completed' | 'canceled';
    };
};

type TurnEndStatus = 'completed' | 'failed' | 'cancelled';

function getProviderTurnToProtocol(state: CodexTurnState): Map<string, string> {
    if (!state.providerTurnToProtocol) state.providerTurnToProtocol = new Map<string, string>();
    return state.providerTurnToProtocol;
}

/**
 * The protocol turn a provider turn opened, **while that turn is still open**, or null.
 *
 * Both halves matter. Without the mapping this would be a guess about the current turn; without
 * the open-turn check a provider turn id left over from a completed turn would answer for a later
 * approval and point a messenger at the wrong request.
 */
export function codexProtocolTurnFor(
    state: CodexTurnState,
    providerTurnId: string | null,
): { turnId: string; requestId: string | null } | null {
    if (!providerTurnId) return null;
    const turnId = state.providerTurnToProtocol?.get(providerTurnId);
    if (!turnId) return null;
    if (state.currentTurnId !== turnId) return null;
    return { turnId, requestId: state.currentRequestId ?? null };
}

function getStartedSubagents(state: CodexTurnState): Set<string> {
    return state.startedSubagents ?? new Set<string>();
}

function getActiveSubagents(state: CodexTurnState): Set<string> {
    return state.activeSubagents ?? new Set<string>();
}

function getProviderSubagentToSessionSubagent(state: CodexTurnState): Map<string, string> {
    return state.providerSubagentToSessionSubagent ?? new Map<string, string>();
}

function maybeEmitSubagentStart(
    subagent: string | undefined,
    opts: CreateEnvelopeOptions,
    startedSubagents: Set<string>,
    activeSubagents: Set<string>,
    envelopes: SessionEnvelope[],
): void {
    if (!subagent || startedSubagents.has(subagent)) {
        return;
    }

    envelopes.push(createEnvelope('agent', { t: 'start' }, { ...opts, subagent }));
    startedSubagents.add(subagent);
    activeSubagents.add(subagent);
}

function emitSubagentStops(
    opts: CreateEnvelopeOptions,
    startedSubagents: Set<string>,
    activeSubagents: Set<string>,
): SessionEnvelope[] {
    const envelopes: SessionEnvelope[] = [];
    for (const subagent of activeSubagents) {
        envelopes.push(createEnvelope('agent', { t: 'stop' }, { ...opts, subagent }));
    }
    activeSubagents.clear();
    startedSubagents.clear();
    return envelopes;
}

function buildEnvelopeOptions(currentTurnId: string | null, subagent?: string): CreateEnvelopeOptions {
    return {
        ...(currentTurnId ? { turn: currentTurnId } : {}),
        ...(subagent ? { subagent } : {}),
    };
}

function pickProviderSubagent(message: Record<string, unknown>): string | undefined {
    const candidates = [message.subagent, message.parent_call_id, message.parentCallId];
    for (const candidate of candidates) {
        if (typeof candidate === 'string' && candidate.length > 0) {
            return candidate;
        }
    }
    return undefined;
}

function resolveSessionSubagent(
    message: Record<string, unknown>,
    providerSubagentToSessionSubagent: Map<string, string>,
): string | undefined {
    const providerSubagent = pickProviderSubagent(message);
    if (!providerSubagent) {
        return undefined;
    }

    const existing = providerSubagentToSessionSubagent.get(providerSubagent);
    if (existing) {
        return existing;
    }

    const created = createId();
    providerSubagentToSessionSubagent.set(providerSubagent, created);
    return created;
}

function pickCallId(message: Record<string, unknown>): string {
    const callId = message.call_id ?? message.callId;
    if (typeof callId === 'string' && callId.length > 0) {
        return callId;
    }
    return randomUUID();
}

function summarizeCommand(command: unknown): string | null {
    if (typeof command === 'string' && command.trim().length > 0) {
        return command;
    }
    if (Array.isArray(command)) {
        const cmd = command.map(v => String(v)).join(' ').trim();
        return cmd.length > 0 ? cmd : null;
    }
    return null;
}

function commandToTitle(command: string | null): string {
    if (!command) {
        return 'Run command';
    }
    const short = command.length > 80 ? `${command.slice(0, 77)}...` : command;
    return `Run \`${short}\``;
}

export function turnTimestampMs(turn: ThreadTurn): number {
    const seconds = turn.startedAt ?? turn.completedAt;
    return typeof seconds === 'number' && Number.isFinite(seconds)
        ? seconds * 1000
        : Date.now();
}

export function completedTimestampMs(turn: ThreadTurn): number {
    const seconds = turn.completedAt ?? turn.startedAt;
    return typeof seconds === 'number' && Number.isFinite(seconds)
        ? seconds * 1000
        : Date.now();
}

function reasoningText(item: ThreadItem): string | null {
    const summary = (item as { summary?: unknown }).summary;
    const content = (item as { content?: unknown }).content;
    const parts = [
        ...(Array.isArray(summary) ? summary : []),
        ...(Array.isArray(content) ? content : []),
    ].filter((value): value is string => typeof value === 'string' && value.trim().length > 0);
    const text = parts.join('\n').trim();
    return text.length > 0 ? text : null;
}

export function turnStatus(turn: ThreadTurn): TurnEndStatus {
    const status = typeof turn.status === 'string' ? turn.status : null;
    if (status === 'failed') {
        return 'failed';
    }
    if (status === 'cancelled' || status === 'canceled' || status === 'aborted' || status === 'interrupted') {
        return 'cancelled';
    }
    return 'completed';
}

function emitHistoricalToolCall(
    envelopes: SessionEnvelope[],
    turn: ThreadTurn,
    item: ThreadItem,
    name: string,
    title: string,
    args: Record<string, unknown>,
    output: string | null,
    timestamps?: {
        startedAt: number;
        completedAt: number;
    },
    discoveryResult?: ReturnType<typeof seiDiscoveryMcpResult>,
): void {
    const time = timestamps?.startedAt ?? turnTimestampMs(turn);
    const opts = { turn: turn.id, time, codexItemId: item.id } satisfies CreateEnvelopeOptions;
    envelopes.push(createEnvelope('agent', {
        t: 'tool-call-start',
        call: item.id,
        name,
        title,
        description: title,
        args,
    }, {
        ...opts,
        id: `${item.id}:start`,
    }));

    if (output && output.trim().length > 0) {
        envelopes.push(createEnvelope('agent', {
            t: 'text',
            text: output,
            thinking: true,
        }, {
            ...opts,
            id: `${item.id}:output`,
        }));
    }

    envelopes.push(createEnvelope('agent', {
        t: 'tool-call-end',
        call: item.id,
        browserQuotaKind: browserQuotaFailure(output),
        ...(discoveryResult ? { result: discoveryResult } : {}),
    }, {
        ...opts,
        id: `${item.id}:end`,
        time: timestamps?.completedAt ?? completedTimestampMs(turn),
    }));
}

export function mapCodexThreadItemToSessionEnvelopes(
    turn: ThreadTurn,
    item: ThreadItem,
    timestamps?: {
        startedAt: number;
        completedAt: number;
    },
): SessionEnvelope[] {
    const startedAt = timestamps?.startedAt ?? turnTimestampMs(turn);
    const completedAt = timestamps?.completedAt ?? completedTimestampMs(turn);

    switch (item.type) {
        case 'userMessage': {
            const text = textFromUserItem(item);
            return text
                ? [createEnvelope('user', { t: 'text', text }, {
                    id: item.id,
                    time: startedAt,
                    codexItemId: item.id,
                })]
                : [];
        }
        case 'agentMessage': {
            const text = typeof item.text === 'string' ? item.text.trim() : '';
            return text.length > 0
                ? [createEnvelope('agent', { t: 'text', text }, {
                    id: item.id,
                    turn: turn.id,
                    time: completedAt,
                    codexItemId: item.id,
                })]
                : [];
        }
        case 'reasoning': {
            const text = reasoningText(item);
            return text
                ? [createEnvelope('agent', { t: 'text', text, thinking: true }, {
                    id: item.id,
                    turn: turn.id,
                    time: startedAt,
                    codexItemId: item.id,
                })]
                : [];
        }
        case 'commandExecution': {
            const envelopes: SessionEnvelope[] = [];
            const command = typeof item.command === 'string' ? item.command : '';
            emitHistoricalToolCall(
                envelopes,
                turn,
                item,
                'CodexBash',
                commandToTitle(command),
                { command, cwd: item.cwd },
                typeof item.aggregatedOutput === 'string' ? item.aggregatedOutput : null,
                { startedAt, completedAt },
            );
            return envelopes;
        }
        case 'fileChange': {
            const envelopes: SessionEnvelope[] = [];
            emitHistoricalToolCall(
                envelopes,
                turn,
                item,
                'CodexPatch',
                'Apply patch',
                { changes: item.changes, status: item.status },
                null,
                { startedAt, completedAt },
            );
            return envelopes;
        }
        case 'mcpToolCall': {
            const envelopes: SessionEnvelope[] = [];
            const title = `${item.server}.${item.tool}`;
            const output = item.error !== undefined && item.error !== null
                ? String(item.error)
                : (item.result !== undefined && item.result !== null ? (typeof item.result === 'string' ? item.result : JSON.stringify(item.result)) : null);
            emitHistoricalToolCall(
                envelopes,
                turn,
                item,
                'McpTool',
                title,
                {
                    server: item.server,
                    tool: item.tool,
                    arguments: item.arguments,
                },
                output,
                { startedAt, completedAt },
                isSeiDiscoveryMcpInvocation({server:item.server,tool:item.tool}) ? seiDiscoveryMcpResult(item.result, item.error) : undefined,
            );
            return envelopes;
        }
        default:
            return [];
    }
}

export function mapCodexThreadToSessionEnvelopes(thread: Pick<Thread, 'turns'>): SessionEnvelope[] {
    const envelopes: SessionEnvelope[] = [];

    for (const turn of thread.turns ?? []) {
        const startedAt = turnTimestampMs(turn);
        const completedAt = completedTimestampMs(turn);
        envelopes.push(createEnvelope('agent', { t: 'turn-start' }, {
            id: `${turn.id}:start`,
            turn: turn.id,
            time: startedAt,
        }));

        const timestamps = { startedAt, completedAt };
        for (const item of turn.items ?? []) {
            envelopes.push(...mapCodexThreadItemToSessionEnvelopes(turn, item, timestamps));
        }

        envelopes.push(createEnvelope('agent', { t: 'turn-end', status: turnStatus(turn) }, {
            id: `${turn.id}:end`,
            turn: turn.id,
            time: completedAt,
        }));
    }

    return envelopes;
}

function patchDescription(changes: unknown): string {
    if (!changes || typeof changes !== 'object') {
        return 'Applying patch';
    }
    const fileCount = Object.keys(changes as Record<string, unknown>).length;
    if (fileCount === 1) {
        return 'Applying patch to 1 file';
    }
    return `Applying patch to ${fileCount} files`;
}

function pickTurnEndStatus(message: Record<string, unknown>, type: unknown): TurnEndStatus {
    const rawStatus = message.status;
    if (rawStatus === 'completed' || rawStatus === 'failed' || rawStatus === 'cancelled') {
        return rawStatus;
    }
    if (rawStatus === 'canceled') {
        return 'cancelled';
    }

    // Abort events are treated as cancelled unless they explicitly look like failures.
    if (type === 'turn_aborted') {
        const reason = message.reason;
        const error = message.error;
        if ((typeof reason === 'string' && /(fail|error)/i.test(reason))
            || (typeof error === 'string' && error.length > 0)
            || (error !== undefined && error !== null && typeof error === 'object')) {
            return 'failed';
        }
        return 'cancelled';
    }

    if (message.error !== undefined && message.error !== null) {
        return 'failed';
    }

    return 'completed';
}

/** `codexErrorInfo` values that name a cause; a keyed object (`{ httpConnectionFailed: {...} }`) is read by its key. */
const CODEX_ERROR_REASONS = new Map<string, SessionTurnFailureReason>([
    ['usageLimitExceeded', 'usage_limit'],
    ['unauthorized', 'auth_required'],
    ['serverOverloaded', 'provider_unavailable'],
    ['internalServerError', 'provider_unavailable'],
    ['httpConnectionFailed', 'provider_unavailable'],
    ['responseStreamConnectionFailed', 'provider_unavailable'],
    ['responseStreamDisconnected', 'provider_unavailable'],
    ['responseTooManyFailedAttempts', 'provider_unavailable'],
]);

/**
 * Why a failed Codex turn failed (Saycode specs/channel-turn-failure-reasons — R2·R8): the provider's
 * `codexErrorInfo`, or the closed reason the runtime set on a dispatch failure it synthesized. Never
 * the error text.
 */
function turnEndFailure(message: Record<string, unknown>, status: TurnEndStatus): { failureReason?: SessionTurnFailureReason } {
    if (status !== 'failed') return {};
    const given = sessionTurnFailureReasonSchema.safeParse(message.failureReason);
    if (given.success) return { failureReason: given.data };
    const info = (message.error as { codexErrorInfo?: unknown } | null | undefined)?.codexErrorInfo;
    const key = typeof info === 'string' ? info : info && typeof info === 'object' ? Object.keys(info)[0] : undefined;
    // A keyed failure that carries an HTTP status is an outage only when the server failed: a 4xx is the request refused.
    const httpStatus = key && info && typeof info === 'object' ? (info as Record<string, { httpStatusCode?: unknown } | null>)[key]?.httpStatusCode : undefined;
    if (typeof httpStatus === 'number' && httpStatus < 500) return {};
    const failureReason = key ? CODEX_ERROR_REASONS.get(key) : undefined;
    return failureReason ? { failureReason } : {};
}

export function mapCodexMcpMessageToSessionEnvelopes(message: Record<string, unknown>, state: CodexTurnState, inputEvidence = false, recordAutomationFinal = false): CodexMapperResult {
    const type = message.type;
    const rawProviderTurnId = message.turn_id ?? message.turnId;
    const providerTurnId = typeof rawProviderTurnId === 'string' && rawProviderTurnId.length > 0
        ? rawProviderTurnId
        : null;
    const startedSubagents = getStartedSubagents(state);
    const activeSubagents = getActiveSubagents(state);
    const providerSubagentToSessionSubagent = getProviderSubagentToSessionSubagent(state);

    if (type === 'task_started') {
        if (state.currentTurnId) {
            return {
                currentTurnId: state.currentTurnId,
                currentProviderTurnId: state.currentProviderTurnId ?? null,
                startedSubagents,
                activeSubagents,
                providerSubagentToSessionSubagent,
                envelopes: [],
            };
        }
        const turnId = createId();
        const requestId = state.pendingRequestId ?? undefined;
        const turnStart = createEnvelope(
            'agent',
            { t: 'turn-start', ...(requestId ? { requestId } : {}) },
            { turn: turnId },
        );
        state.pendingRequestId = null;
        state.currentRequestId = requestId ?? null;
        // The only correlation an approval can use — see `providerTurnToProtocol`.
        if (providerTurnId) getProviderTurnToProtocol(state).set(providerTurnId, turnId);
        startedSubagents.clear();
        activeSubagents.clear();
        providerSubagentToSessionSubagent.clear();
        return {
            currentTurnId: turnId,
            currentProviderTurnId: providerTurnId,
            startedSubagents,
            activeSubagents,
            providerSubagentToSessionSubagent,
            envelopes: [turnStart],
        };
    }

    if (type === 'task_complete' || type === 'turn_aborted') {
        if (state.currentProviderTurnId && providerTurnId && state.currentProviderTurnId !== providerTurnId) {
            return {
                currentTurnId: state.currentTurnId,
                currentProviderTurnId: state.currentProviderTurnId,
                startedSubagents,
                activeSubagents,
                providerSubagentToSessionSubagent,
                envelopes: [],
            };
        }
        if (!state.currentTurnId) {
            // A run that failed before `task_started` reaches its terminal with nothing open. A
            // channel request waiting on it must still get a correlated answer: without this the
            // id is stranded and the next unrelated turn inherits it.
            if (state.pendingRequestId) {
                const strandedRequestId = state.pendingRequestId;
                const strandedTurnId = createId();
                state.pendingRequestId = null;
                state.currentRequestId = null;
                return {
                    currentTurnId: null,
                    currentProviderTurnId: null,
                    startedSubagents,
                    activeSubagents,
                    providerSubagentToSessionSubagent,
                    envelopes: [
                        createEnvelope('agent', { t: 'turn-start', requestId: strandedRequestId }, { turn: strandedTurnId }),
                        createEnvelope('agent', {
                            t: 'turn-end',
                            status: pickTurnEndStatus(message, type),
                            requestId: strandedRequestId,
                            ...turnEndFailure(message, pickTurnEndStatus(message, type)),
                        }, { turn: strandedTurnId }),
                    ],
                };
            }
            return {
                currentTurnId: null,
                currentProviderTurnId: null,
                startedSubagents,
                activeSubagents,
                providerSubagentToSessionSubagent,
                envelopes: [],
            };
        }

        const lifecycleOpts = { turn: state.currentTurnId } satisfies CreateEnvelopeOptions;
        // Dropped with its turn. Kept, this provider turn id would answer for a later approval and
        // point a messenger at a request that is already finished.
        const closingProviderTurn = state.currentProviderTurnId ?? providerTurnId;
        if (closingProviderTurn) state.providerTurnToProtocol?.delete(closingProviderTurn);
        providerSubagentToSessionSubagent.clear();
        // Read before clearing: the envelope below is built inside the return expression, which
        // evaluates after any assignment placed ahead of it.
        const endRequestId = state.currentRequestId ?? null;
        state.currentRequestId = null;
        return {
            currentTurnId: null,
            currentProviderTurnId: null,
            startedSubagents,
            activeSubagents,
            providerSubagentToSessionSubagent,
            envelopes: [
                ...emitSubagentStops(lifecycleOpts, startedSubagents, activeSubagents),
                createEnvelope('agent', {
                    t: 'turn-end',
                    status: pickTurnEndStatus(message, type),
                    ...(endRequestId ? { requestId: endRequestId } : {}),
                    ...turnEndFailure(message, pickTurnEndStatus(message, type)),
                }, lifecycleOpts),
            ],
        };
    }

    if (type === 'token_count') {
        return {
            currentTurnId: state.currentTurnId,
            currentProviderTurnId: state.currentProviderTurnId ?? null,
            startedSubagents,
            activeSubagents,
            providerSubagentToSessionSubagent,
            envelopes: [],
        };
    }

    /*
     * A sub-agent the main thread spawned in this turn: one `CodexAgent` row whose call id is the child
     * thread, so a client shows it running while the runtime lists that thread (metadata
     * `codexSubagentTasks`). No `backgroundTaskId`: clients read that as a Claude background launch whose
     * completion answers a request again, which a Codex child never does. It belongs to the main
     * transcript, never to a session sub-agent, and it never opens or revives a turn: with none open there
     * is nothing to add.
     */
    if (type === 'collab_agent_spawned') {
        const envelopes: SessionEnvelope[] = [];
        if (state.currentTurnId) {
            const label = typeof message.label === 'string' && message.label.trim().length > 0 ? message.label : 'Agent';
            const childThreadId = typeof message.thread_id === 'string' && message.thread_id.length > 0 ? message.thread_id : null;
            const call = childThreadId ?? pickCallId(message);
            const spawnOpts = { turn: state.currentTurnId } satisfies CreateEnvelopeOptions;
            envelopes.push(
                createEnvelope('agent', {
                    t: 'tool-call-start',
                    call,
                    name: 'CodexAgent',
                    title: label,
                    description: label,
                    args: { agent: label },
                }, spawnOpts),
                createEnvelope('agent', { t: 'tool-call-end', call }, spawnOpts),
            );
        }
        return {
            currentTurnId: state.currentTurnId,
            currentProviderTurnId: state.currentProviderTurnId ?? null,
            startedSubagents,
            activeSubagents,
            providerSubagentToSessionSubagent,
            envelopes,
        };
    }

    const subagent = resolveSessionSubagent(message, providerSubagentToSessionSubagent);
    const opts = buildEnvelopeOptions(state.currentTurnId, subagent);

    if (type === 'agent_message') {
        if (typeof message.message !== 'string') {
            return {
                currentTurnId: state.currentTurnId,
                currentProviderTurnId: state.currentProviderTurnId ?? null,
                startedSubagents,
                activeSubagents,
                providerSubagentToSessionSubagent,
                envelopes: [],
            };
        }

        const envelopes: SessionEnvelope[] = [];
        maybeEmitSubagentStart(subagent, opts, startedSubagents, activeSubagents, envelopes);
        envelopes.push(createEnvelope('agent', { t: 'text', text: message.message }, opts));
        /*
         * Codex's own final-answer marker (Saycode specs/desktop-messenger-channels — R14). Only
         * a *candidate*: the client's own comment at codexAppServerClient.ts notes that a phase of
         * `final_answer` can legitimately be a clarifying question the model then continues past,
         * so what makes it deliverable is the matching `turn-end` with `status: 'completed'`.
         *
         * Opted-in REST input witnesses add the same candidate for mapped turns.
         * The channel predicate remains main's, independently of that opt-in.
         */
        if (message.phase === 'final_answer' && !subagent && (state.currentRequestId || ((inputEvidence || recordAutomationFinal) && state.currentTurnId))) {
            envelopes.push(createEnvelope(
                'agent',
                { t: 'final-answer', text: message.message, ...(state.currentRequestId ? { requestId: state.currentRequestId } : {}) },
                opts,
            ));
        }
        return {
            currentTurnId: state.currentTurnId,
            currentProviderTurnId: state.currentProviderTurnId ?? null,
            startedSubagents,
            activeSubagents,
            providerSubagentToSessionSubagent,
            envelopes,
        };
    }

    if (type === 'agent_reasoning' || type === 'agent_reasoning_delta') {
        const text = typeof message.text === 'string'
            ? message.text
            : (typeof message.delta === 'string' ? message.delta : null);

        if (!text) {
            return {
                currentTurnId: state.currentTurnId,
                currentProviderTurnId: state.currentProviderTurnId ?? null,
                startedSubagents,
                activeSubagents,
                providerSubagentToSessionSubagent,
                envelopes: [],
            };
        }

        const envelopes: SessionEnvelope[] = [];
        maybeEmitSubagentStart(subagent, opts, startedSubagents, activeSubagents, envelopes);
        envelopes.push(createEnvelope('agent', { t: 'text', text, thinking: true }, opts));
        return {
            currentTurnId: state.currentTurnId,
            currentProviderTurnId: state.currentProviderTurnId ?? null,
            startedSubagents,
            activeSubagents,
            providerSubagentToSessionSubagent,
            envelopes,
        };
    }

    const invocation = message.invocation as { tool?: unknown; arguments?: unknown; server?: unknown } | undefined;
    if ((type === 'mcp_tool_call_begin' || type === 'mcp_tool_call_end')
        && typeof invocation?.tool === 'string'
        && (invocation.tool.startsWith('browser_task_') || isSessionDigestMcpInvocation(invocation) || isSeiDiscoveryMcpInvocation(invocation))) {
        const call = pickCallId(message), envelopes: SessionEnvelope[] = [];
        const browser = invocation.tool.startsWith('browser_task_');
        if (type === 'mcp_tool_call_begin') envelopes.push(createEnvelope('agent', {
            t: 'tool-call-start', call, name: browser ? invocation.tool : 'McpTool',
            title: browser ? invocation.tool : `${invocation.server}.${invocation.tool}`, description: invocation.tool,
            args: browser
                ? (invocation.arguments && typeof invocation.arguments === 'object' && !Array.isArray(invocation.arguments) ? invocation.arguments as Record<string, unknown> : {})
                : { server: invocation.server, tool: invocation.tool, arguments: invocation.arguments },
        }, opts));
        else {
            const result = message.result as { Ok?: unknown } | undefined;
            envelopes.push(createEnvelope('agent', { t: 'tool-call-end', call,
                ...(browser ? { browserQuotaKind: browserQuotaFailure(result?.Ok ?? result) } : {}),
                ...(isSeiDiscoveryMcpInvocation(invocation) ? { result: seiDiscoveryMcpResult(message.result, message.error) } : {}),
            }, opts));
        }
        return { currentTurnId: state.currentTurnId, currentProviderTurnId: state.currentProviderTurnId ?? null,
            startedSubagents, activeSubagents, providerSubagentToSessionSubagent, envelopes };
    }

    // exec_approval_request is intentionally NOT mapped here — the permission
    // handler already renders the approval UI via agent state.  Mapping it to
    // tool-call-start too would create a duplicate tool call card.
    if (type === 'exec_command_begin') {
        const call = pickCallId(message);
        const { call_id: _callIdSnake, callId: _callIdCamel, type: _type, ...args } = message;

        const command = summarizeCommand((args as Record<string, unknown>).command);
        const description = typeof (args as Record<string, unknown>).description === 'string'
            ? ((args as Record<string, string>).description)
            : (command ?? 'Execute command');

        const envelopes: SessionEnvelope[] = [];
        maybeEmitSubagentStart(subagent, opts, startedSubagents, activeSubagents, envelopes);
        envelopes.push(
            createEnvelope('agent', {
                t: 'tool-call-start',
                call,
                name: 'CodexBash',
                title: commandToTitle(command),
                description,
                args: args as Record<string, unknown>,
            }, opts)
        );
        return {
            currentTurnId: state.currentTurnId,
            currentProviderTurnId: state.currentProviderTurnId ?? null,
            startedSubagents,
            activeSubagents,
            providerSubagentToSessionSubagent,
            envelopes,
        };
    }

    if (type === 'exec_command_end') {
        const call = pickCallId(message);
        const envelopes: SessionEnvelope[] = [];
        maybeEmitSubagentStart(subagent, opts, startedSubagents, activeSubagents, envelopes);
        envelopes.push(createEnvelope('agent', { t: 'tool-call-end', call }, opts));
        return {
            currentTurnId: state.currentTurnId,
            currentProviderTurnId: state.currentProviderTurnId ?? null,
            startedSubagents,
            activeSubagents,
            providerSubagentToSessionSubagent,
            envelopes,
        };
    }

    if (type === 'patch_apply_begin') {
        const call = pickCallId(message);
        const autoApproved = (message as { auto_approved?: unknown }).auto_approved;
        const changes = (message as { changes?: unknown }).changes;

        const envelopes: SessionEnvelope[] = [];
        maybeEmitSubagentStart(subagent, opts, startedSubagents, activeSubagents, envelopes);
        envelopes.push(
            createEnvelope('agent', {
                t: 'tool-call-start',
                call,
                name: 'CodexPatch',
                title: 'Apply patch',
                description: patchDescription(changes),
                args: {
                    auto_approved: autoApproved,
                    changes,
                },
            }, opts)
        );
        return {
            currentTurnId: state.currentTurnId,
            currentProviderTurnId: state.currentProviderTurnId ?? null,
            startedSubagents,
            activeSubagents,
            providerSubagentToSessionSubagent,
            envelopes,
        };
    }

    if (type === 'patch_apply_end') {
        const call = pickCallId(message);
        const envelopes: SessionEnvelope[] = [];
        maybeEmitSubagentStart(subagent, opts, startedSubagents, activeSubagents, envelopes);
        envelopes.push(createEnvelope('agent', { t: 'tool-call-end', call }, opts));
        return {
            currentTurnId: state.currentTurnId,
            currentProviderTurnId: state.currentProviderTurnId ?? null,
            startedSubagents,
            activeSubagents,
            providerSubagentToSessionSubagent,
            envelopes,
        };
    }

    return {
        currentTurnId: state.currentTurnId,
        currentProviderTurnId: state.currentProviderTurnId ?? null,
        startedSubagents,
        activeSubagents,
        providerSubagentToSessionSubagent,
        envelopes: [],
    };
}

export function mapCodexProcessorMessageToSessionEnvelopes(
    message: ReasoningOutput | DiffToolCall | DiffToolResult,
    state: CodexTurnState,
): SessionEnvelope[] {
    const toolLikeMessage = message as LegacyToolLikeMessage;
    const opts = buildEnvelopeOptions(state.currentTurnId);

    if (message.type === 'reasoning') {
        return [createEnvelope('agent', {
            t: 'text',
            text: message.message,
            thinking: true,
        }, opts)];
    }

    if (message.type === 'tool-call') {
        const title = typeof (toolLikeMessage.input as { title?: unknown } | undefined)?.title === 'string'
            ? (toolLikeMessage.input as { title: string }).title
            : `${toolLikeMessage.name || 'Tool'} call`;

        return [createEnvelope('agent', {
            t: 'tool-call-start',
            call: toolLikeMessage.callId,
            name: toolLikeMessage.name || 'unknown',
            title,
            description: title,
            args: (toolLikeMessage.input && typeof toolLikeMessage.input === 'object'
                ? toolLikeMessage.input
                : {}) as Record<string, unknown>,
        }, opts)];
    }

    if (message.type === 'tool-call-result') {
        const envelopes: SessionEnvelope[] = [];
        const content = toolLikeMessage.output?.content;
        if (typeof content === 'string' && content.trim().length > 0) {
            envelopes.push(createEnvelope('agent', {
                t: 'text',
                text: content,
                thinking: true,
            }, opts));
        }
        envelopes.push(createEnvelope('agent', {
            t: 'tool-call-end',
            call: toolLikeMessage.callId,
            browserQuotaKind: browserQuotaFailure(content),
        }, opts));
        return envelopes;
    }

    return [];
}

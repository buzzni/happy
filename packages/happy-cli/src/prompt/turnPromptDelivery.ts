/**
 * What a turn carries in front of its input so the model follows the client's current prompt
 * (Saycode specs/prompt-delivery-restructure R2–R4).
 *
 * Claude Code records a conversation's system prompt on its first request and reuses that record —
 * across resumes, so across our provider restarts — until the conversation is compacted. A prompt that
 * changes later therefore never reaches Claude through the system prompt; it has to travel with a turn.
 * Codex keeps client-turn blocks out of its developer instructions altogether, so they always travel
 * with a turn. Either way the same text must not be resent every turn: it stays in the conversation.
 *
 * A delivery keeps the instructions the context holds in force — first what the system prompt
 * recorded, then what turns added — and sends only the difference: an instruction the turn needs that
 * is not in force, and one note naming those in force the turn no longer has. Blocks marked for one
 * turn are sent while a turn carries them and the previous completed turn did not; they are never
 * withdrawn. Only a completed turn changes what is in force.
 */
import { stripClientTurnPromptBlocks } from '@slopus/happy-wire';

import { clientTurnBlockToken, clientTurnPromptBlocks } from './promptProvenance';

/** Paragraphs of the part of a prompt that is not a client-turn block. */
function standingParagraphs(prompt: string | undefined): string[] {
    return (stripClientTurnPromptBlocks(prompt) ?? '').split(/\n{2,}/).map((paragraph) => paragraph.trim()).filter(Boolean);
}

const ENVELOPE_LINE = /^<!-- saycode:client-turn-prompt:[a-z0-9]+-[a-z0-9]+:(start|end) -->$/;

/** The first line of a block or paragraph, without its envelope: enough to name what is withdrawn. */
function titleOf(item: string): string {
    const line = item.split('\n').map((value) => value.trim()).find((value) => value && !ENVELOPE_LINE.test(value)) ?? '';
    return line.length > 160 ? `${line.slice(0, 157)}...` : line;
}

export const WITHDRAWN_INSTRUCTIONS_HEADER = 'Saycode update: the following earlier instructions no longer apply in this conversation. Disregard them from now on:';

/** A factual note naming instructions the conversation still holds but the client no longer sends. */
export function withdrawnInstructionsNote(items: readonly string[]): string | undefined {
    const titles = items.map(titleOf).filter(Boolean);
    return titles.length > 0 ? [WITHDRAWN_INSTRUCTIONS_HEADER, ...titles.map((title) => `- ${title}`)].join('\n') : undefined;
}

export interface TurnPromptItems {
    /** In prompt order. */
    items: string[];
    /** Items that stay in force once delivered; the rest belong to their turn only. */
    lasting: string[];
}

function isTurnOnly(block: string, turnOnlyTokens: readonly string[] | undefined): boolean {
    return Boolean(turnOnlyTokens?.includes(clientTurnBlockToken(block)));
}

/**
 * The instructions a Claude system prompt (or a turn's would-be system prompt) consists of: its standing
 * paragraphs and its client-turn blocks. Blocks marked for one turn are not lasting.
 */
export function claudePromptItems(prompt: string | undefined, turnOnlyTokens?: readonly string[]): TurnPromptItems {
    const standing = standingParagraphs(prompt);
    const blocks = clientTurnPromptBlocks(prompt);
    return {
        items: [...standing, ...blocks],
        lasting: [...standing, ...blocks.filter((block) => !isTurnOnly(block, turnOnlyTokens))],
    };
}

/** The instructions a Codex turn carries: its client-turn blocks, which developer instructions never hold. */
export function codexPromptItems(prompt: string | undefined, turnOnlyTokens?: readonly string[]): TurnPromptItems {
    const blocks = clientTurnPromptBlocks(prompt);
    return { items: blocks, lasting: blocks.filter((block) => !isTurnOnly(block, turnOnlyTokens)) };
}

export interface DeliveredTurn {
    /** What this turn sends in front of its input, joined, or undefined for none. */
    send: string | undefined;
    /** The same, one item per entry (for logs and the delivery simulator). */
    sent: string[];
    /** The turn ended normally: what it sent is now in the provider context. */
    settle: () => void;
}

export interface PromptDelivery {
    prepare: (turn: TurnPromptItems) => DeliveredTurn;
    /** The context now holds only `base` (a new conversation, a compaction, or a failed or interrupted turn's unknown state). */
    reset: (base?: readonly string[]) => void;
}

/** `base`: the lasting instructions the context starts with — what the system prompt recorded. */
export function createPromptDelivery(base: readonly string[] = []): PromptDelivery {
    let inForce = new Set(base);
    let carriedLastTurn = new Set<string>();
    let generation = 0;
    return {
        prepare({ items, lasting }) {
            const lastingSet = new Set(lasting);
            const turnOnly = items.filter((item) => !lastingSet.has(item));
            // A one-turn block the last completed turn carried counts only while turns keep carrying it.
            carriedLastTurn = new Set(turnOnly.filter((item) => carriedLastTurn.has(item)));
            // Nothing the context holds in force is sent again, whether this turn asks for it as lasting or for itself.
            const send = items.filter((item) => !inForce.has(item) && (lastingSet.has(item) || !carriedLastTurn.has(item)));
            const withdrawn = [...inForce].filter((item) => !items.includes(item));
            const note = withdrawnInstructionsNote(withdrawn);
            const sent = note ? [...send, note] : send;
            const owning = ++generation;
            return {
                send: sent.length > 0 ? sent.join('\n\n') : undefined,
                sent,
                settle: () => {
                    if (owning !== generation) return;
                    inForce = new Set([...lasting, ...[...inForce].filter((item) => items.includes(item))]);
                    carriedLastTurn = new Set(turnOnly);
                },
            };
        },
        reset(nextBase = []) {
            inForce = new Set(nextBase);
            carriedLastTurn = new Set();
            generation += 1;
        },
    };
}

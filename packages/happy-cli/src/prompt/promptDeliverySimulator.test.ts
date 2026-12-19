/**
 * Prompt delivery simulator, runtime side (Saycode specs/prompt-delivery-restructure T5·T10).
 *
 * Replays what Desktop put on the wire for scripted conversations (`__fixtures__/desktop-wire.json`,
 * written by Desktop's tests/promptDelivery/desktopWire.test.ts) and works out, turn by turn, what the
 * model's context holds. Claude is modelled as it behaves: the conversation's system prompt is the one
 * recorded on its first request, kept across resumes until a compaction. Two pipelines run:
 * `legacy` — the glue before this change (restart on a prompt difference, resend every added block — Desktop never
 * marked blocks for the old per-block carry-over), reproduced from the functions it used; `current` — turnPromptDelivery as the runtime now uses it.
 *
 * The trace is written to `__fixtures__/delivery-trace.json` (`UPDATE_PROMPT_DELIVERY_FIXTURES=1`).
 * `current` must satisfy the equivalence rules of the spec on every turn; `legacy` is the baseline.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { stripClientTurnPromptBlocks } from '@slopus/happy-wire';
import { describe, expect, it } from 'vitest';

import { clientTurnPromptBlocks, clientTurnPromptChange, splitClientTurnPromptBlocks, splitTurnOnlyPromptBlocks } from './promptProvenance';
import { claudePromptItems, codexPromptItems, createPromptDelivery, WITHDRAWN_INSTRUCTIONS_HEADER } from './turnPromptDelivery';

type WireTurn = { label: string; parts: string[]; turnOnly: string[]; saycodeSystemPromptEnabled: boolean; saycodePromptBlocks: Record<string, boolean>; text: string };
type Fixture = { texts: Record<string, { intent: string; tier: string; text: string }>; scenarios: { id: string; turns: WireTurn[] }[] };

const fixtureUrl = new URL('./__fixtures__/desktop-wire.json', import.meta.url);
const traceUrl = new URL('./__fixtures__/delivery-trace.json', import.meta.url);
const fixture = JSON.parse(readFileSync(fixtureUrl, 'utf8')) as Fixture;

/** Runtime-side events the wire cannot show, by scenario and the index of the turn they precede. */
const EVENTS: Record<string, Record<number, 'compaction'>> = {
    'project-everyday': { 4: 'compaction' },
};

const paragraphsOf = (text: string) => text.split(/\n{2,}/).map((value) => value.trim()).filter(Boolean);
const ENVELOPE = /^<!-- saycode:client-turn-prompt:/;
const titleOf = (text: string) => text.split('\n').map((line) => line.trim()).find((line) => line && !ENVELOPE.test(line)) ?? '';

// Which intent a block, a standing paragraph or a withdrawn title belongs to.
const intentOfItem = new Map<string, string>();
const intentOfTitle = new Map<string, string>();
const tierOf = new Map<string, string>();
for (const { intent, tier, text } of Object.values(fixture.texts)) {
    tierOf.set(intent, tier);
    const items = ENVELOPE.test(text) ? [text] : paragraphsOf(text);
    for (const item of items) {
        intentOfItem.set(item, intent);
        intentOfTitle.set(titleOf(item).slice(0, 157), intent);
    }
}

const promptOf = (turn: WireTurn) => turn.parts.map((key) => fixture.texts[key]!.text).join('\n\n') || undefined;
const itemsOf = (prompt: string | undefined) => [...clientTurnPromptBlocks(prompt), ...paragraphsOf(stripClientTurnPromptBlocks(prompt) ?? '')];
const intentsOf = (items: readonly string[]) => new Set(items.map((item) => intentOfItem.get(item)).filter((intent): intent is string => Boolean(intent)));
const settingsOf = (turn: WireTurn) => JSON.stringify([turn.saycodeSystemPromptEnabled, turn.saycodePromptBlocks]);

type TraceTurn = { label: string; restart: boolean; sentChars: number; sent: string[]; duplicates: number; missing: string[]; stale: string[] };

/** What the context holds since the last reset: items delivered in turns, and intents withdrawn by a note. */
class Context {
    system: string[] = [];
    delivered: string[] = [];
    withdrawn = new Set<string>();
    take(sent: readonly string[]): number {
        let duplicates = 0;
        for (const item of sent) {
            if (item.startsWith(WITHDRAWN_INSTRUCTIONS_HEADER)) {
                for (const line of item.split('\n').slice(1)) {
                    const intent = intentOfTitle.get(line.replace(/^- /, ''));
                    if (intent) this.withdrawn.add(intent);
                }
                continue;
            }
            const intent = intentOfItem.get(item);
            // Resending an instruction a note withdrew is how it comes back, not a duplicate.
            if ((this.system.includes(item) || this.delivered.includes(item)) && !(intent && this.withdrawn.has(intent))) duplicates += 1;
            this.delivered.push(item);
            if (intent) this.withdrawn.delete(intent);
        }
        return duplicates;
    }
    judge(turn: WireTurn): { missing: string[]; stale: string[] } {
        const intended = intentsOf(itemsOf(promptOf(turn)));
        const known = new Set([...intentsOf(this.system), ...intentsOf(this.delivered)].filter((intent) => !this.withdrawn.has(intent)));
        return {
            missing: [...intended].filter((intent) => !known.has(intent)).sort(),
            // A block for one turn needs no withdrawal: it was reference for the turn it came with.
            stale: [...known].filter((intent) => !intended.has(intent) && tierOf.get(intent) !== 'turn').sort(),
        };
    }
}

function claudeLegacy(id: string, turns: WireTurn[]): TraceTurn[] {
    const context = new Context();
    let launched: string | undefined;
    let settings = '';
    return turns.map((turn, index) => {
        const prompt = promptOf(turn);
        const provider = splitTurnOnlyPromptBlocks(prompt, turn.turnOnly).provider;
        let restart = false;
        if (index === 0) {
            launched = provider; settings = settingsOf(turn);
            context.system = itemsOf(provider); // Claude records the first request's system prompt.
        } else {
            if (EVENTS[id]?.[index] === 'compaction') { context.system = itemsOf(launched); context.delivered = []; context.withdrawn.clear(); }
            const change = clientTurnPromptChange(launched, provider);
            if (change.restart || settingsOf(turn) !== settings) {
                // A restart resumes the conversation: the recorded system prompt stays.
                restart = true; launched = provider; settings = settingsOf(turn);
            }
        }
        const send = clientTurnPromptChange(launched, prompt).added;
        const sent = clientTurnPromptBlocks(send);
        const duplicates = context.take(sent);
        return { label: turn.label, restart, sentChars: send?.length ?? 0, sent: [...intentsOf(sent)].sort(), duplicates, ...context.judge(turn) };
    });
}

function claudeCurrent(id: string, turns: WireTurn[]): TraceTurn[] {
    const context = new Context();
    let delivery = createPromptDelivery();
    let launched: string | undefined;
    let settings = '';
    return turns.map((turn, index) => {
        const prompt = promptOf(turn);
        const provider = splitTurnOnlyPromptBlocks(prompt, turn.turnOnly).provider;
        let restart = false;
        if (index === 0) {
            launched = provider; settings = settingsOf(turn);
            context.system = itemsOf(provider);
            delivery = createPromptDelivery(claudePromptItems(provider).lasting);
        } else {
            if (EVENTS[id]?.[index] === 'compaction') { context.system = itemsOf(launched); context.delivered = []; context.withdrawn.clear(); delivery.reset(claudePromptItems(launched).lasting); }
            // A prompt difference alone no longer restarts; settings that reach Claude only at launch still do.
            if (settingsOf(turn) !== settings) { restart = true; launched = provider; settings = settingsOf(turn); }
        }
        const delivered = delivery.prepare(claudePromptItems(prompt, turn.turnOnly));
        delivered.settle();
        const duplicates = context.take(delivered.sent);
        return { label: turn.label, restart, sentChars: delivered.send?.length ?? 0, sent: [...intentsOf(delivered.sent)].sort(), duplicates, ...context.judge(turn) };
    });
}

/** Codex: the standing part goes to developer instructions (brought up to date by a thread resume). */
function codexLegacy(turns: WireTurn[]): TraceTurn[] {
    const context = new Context();
    return turns.map((turn) => {
        const prompt = promptOf(turn);
        context.system = paragraphsOf(stripClientTurnPromptBlocks(prompt) ?? '');
        const send = splitClientTurnPromptBlocks(prompt).turn;
        const sent = clientTurnPromptBlocks(send);
        const duplicates = context.take(sent);
        return { label: turn.label, restart: false, sentChars: send?.length ?? 0, sent: [...intentsOf(sent)].sort(), duplicates, ...context.judge(turn) };
    });
}

/** Current Codex: the blocks that stay in force go into the thread's developer instructions as it starts, and stay. */
function codexCurrent(turns: WireTurn[]): TraceTurn[] {
    const context = new Context();
    let delivery = createPromptDelivery();
    let threadBlocks: string[] = [];
    return turns.map((turn, index) => {
        const prompt = promptOf(turn);
        if (index === 0) { threadBlocks = codexPromptItems(prompt, turn.turnOnly).lasting; delivery = createPromptDelivery(threadBlocks); }
        context.system = [...paragraphsOf(stripClientTurnPromptBlocks(prompt) ?? ''), ...threadBlocks];
        const delivered = delivery.prepare(codexPromptItems(prompt, turn.turnOnly));
        delivered.settle();
        const duplicates = context.take(delivered.sent);
        return { label: turn.label, restart: false, sentChars: delivered.send?.length ?? 0, sent: [...intentsOf(delivered.sent)].sort(), duplicates, ...context.judge(turn) };
    });
}

function trace() {
    return fixture.scenarios.map(({ id, turns }) => ({
        id,
        claude: { legacy: claudeLegacy(id, turns), current: claudeCurrent(id, turns) },
        codex: { legacy: codexLegacy(turns), current: codexCurrent(turns) },
    }));
}

const total = (turns: TraceTurn[], key: 'sentChars' | 'duplicates') => turns.reduce((sum, turn) => sum + turn[key], 0);

describe('prompt delivery simulator (specs/prompt-delivery-restructure)', () => {
    const scenarios = trace();

    it.each(scenarios.map((scenario) => [scenario.id, scenario] as const))('%s: the current pipeline meets the equivalence rules', (_id, scenario) => {
        for (const agent of ['claude', 'codex'] as const) {
            for (const turn of scenario[agent].current) {
                expect({ agent, turn: turn.label, missing: turn.missing, stale: turn.stale, duplicates: turn.duplicates })
                    .toEqual({ agent, turn: turn.label, missing: [], stale: [], duplicates: 0 });
            }
            expect(total(scenario[agent].current, 'duplicates')).toBeLessThanOrEqual(total(scenario[agent].legacy, 'duplicates'));
        }
        // Codex resent every block every turn. Claude's legacy pipeline sent less only because it counted on restarts
        // that never changed the recorded system prompt — the missing instructions its trace shows.
        expect(total(scenario.codex.current, 'sentChars')).toBeLessThanOrEqual(total(scenario.codex.legacy, 'sentChars'));
        // Claude restarts only for settings that reach it at launch.
        expect(scenario.claude.current.filter((turn) => turn.restart).length).toBeLessThanOrEqual(scenario.claude.legacy.filter((turn) => turn.restart).length);
    });

    it('records the trace of both pipelines', () => {
        const summary = scenarios.map(({ id, claude, codex }) => ({
            id,
            claude: { legacy: { sentChars: total(claude.legacy, 'sentChars'), duplicates: total(claude.legacy, 'duplicates'), restarts: claude.legacy.filter((turn) => turn.restart).length }, current: { sentChars: total(claude.current, 'sentChars'), duplicates: total(claude.current, 'duplicates'), restarts: claude.current.filter((turn) => turn.restart).length } },
            codex: { legacy: { sentChars: total(codex.legacy, 'sentChars'), duplicates: total(codex.legacy, 'duplicates') }, current: { sentChars: total(codex.current, 'sentChars'), duplicates: total(codex.current, 'duplicates') } },
        }));
        const serialized = `${JSON.stringify({ summary, scenarios }, null, 2)}\n`;
        const path = fileURLToPath(traceUrl);
        if (process.env.UPDATE_PROMPT_DELIVERY_FIXTURES === '1' || !existsSync(path)) writeFileSync(path, serialized);
        expect(serialized).toBe(readFileSync(path, 'utf8'));
    });
});

import { describe, expect, it } from 'vitest';

import { wrapClientTurnPrompt } from '@slopus/happy-wire';

import { clientTurnBlockToken } from './promptProvenance';
import {
    claudePromptItems,
    codexPromptItems,
    createPromptDelivery,
    WITHDRAWN_INSTRUCTIONS_HEADER,
} from './turnPromptDelivery';

const block = (content: string) => wrapClientTurnPrompt(content)!;
const tokenOf = (content: string) => clientTurnBlockToken(block(content));

const language = block('Conversation language preference:\n- Respond in Korean.');
const preview = block('Preview rule:\n- End with ::preview.');
const guide = block('Saycode app guide (this turn only).');
const guideToken = tokenOf('Saycode app guide (this turn only).');
const persona = 'You are a careful reviewer.';
const join = (...parts: string[]) => parts.join('\n\n');

describe('claudePromptItems / codexPromptItems', () => {
    it('lists standing paragraphs and blocks; blocks marked for one turn are not lasting', () => {
        expect(claudePromptItems(join(persona, language, guide), [guideToken])).toEqual({ items: [persona, language, guide], lasting: [persona, language] });
    });

    it('lists only client-turn blocks for Codex, whose developer instructions hold the rest', () => {
        expect(codexPromptItems(join(persona, language, guide), [guideToken])).toEqual({ items: [language, guide], lasting: [language] });
    });
});

describe('createPromptDelivery', () => {
    it('sends nothing the recorded system prompt already holds, and a one-turn block with its turn', () => {
        const delivery = createPromptDelivery(claudePromptItems(join(persona, language)).lasting);
        const turn = delivery.prepare(claudePromptItems(join(persona, language, guide), [guideToken]));
        expect(turn.sent).toEqual([guide]);
    });

    it('sends what the recorded prompt lacks once, across completed turns (R2·R3)', () => {
        const delivery = createPromptDelivery(claudePromptItems(language).lasting);
        const first = delivery.prepare(claudePromptItems(join(persona, language, preview)));
        expect(first.sent).toEqual([persona, preview]);
        first.settle();
        expect(delivery.prepare(claudePromptItems(join(persona, language, preview))).send).toBeUndefined();
    });

    it('withdraws what is in force but no longer sent with one note, then resends it if it comes back', () => {
        const delivery = createPromptDelivery(claudePromptItems(join(persona, language, preview)).lasting);
        const dropped = delivery.prepare(claudePromptItems(join(persona, language)));
        expect(dropped.sent).toHaveLength(1);
        expect(dropped.send).toContain(WITHDRAWN_INSTRUCTIONS_HEADER);
        expect(dropped.send).toContain('- Preview rule:');
        expect(dropped.send).not.toContain('saycode:client-turn-prompt');
        dropped.settle();
        expect(delivery.prepare(claudePromptItems(join(persona, language))).send).toBeUndefined();
        expect(delivery.prepare(claudePromptItems(join(persona, language, preview))).sent).toEqual([preview]);
    });

    it('resends a one-turn block only after a turn went without it, and never withdraws it', () => {
        const delivery = createPromptDelivery();
        delivery.prepare(codexPromptItems(guide, [guideToken])).settle();
        expect(delivery.prepare(codexPromptItems(guide, [guideToken])).send).toBeUndefined();
        const without = delivery.prepare(codexPromptItems(undefined));
        expect(without.send).toBeUndefined();
        without.settle();
        expect(delivery.prepare(codexPromptItems(guide, [guideToken])).sent).toEqual([guide]);
    });

    it('changes nothing for a turn that did not complete, and starts over from the base on reset', () => {
        const delivery = createPromptDelivery();
        delivery.prepare(codexPromptItems(language)); // never settled
        const retry = delivery.prepare(codexPromptItems(language));
        expect(retry.sent).toEqual([language]);
        retry.settle();
        delivery.reset();
        retry.settle(); // a settle from before the reset changes nothing
        expect(delivery.prepare(codexPromptItems(language)).sent).toEqual([language]);
        delivery.reset([language]);
        expect(delivery.prepare(codexPromptItems(language)).send).toBeUndefined();
    });
});

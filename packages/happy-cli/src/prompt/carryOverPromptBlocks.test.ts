import { describe, expect, it } from 'vitest';
import { wrapClientTurnPrompt } from '@slopus/happy-wire';
import { createCarryOverPromptBlocks } from './carryOverPromptBlocks';
import { clientTurnBlockToken } from './promptProvenance';

/*
 * Saycode specs/personal-memory-next-stages R16–R18: a client-turn block the client marked as carrying over
 * (its personal memory in a private project) goes into the turn input once per provider context, again only
 * when it changed, was missing from a turn, or the context was reset.
 */
describe('carry-over client-turn blocks', () => {
  const memoryA = wrapClientTurnPrompt('MEMORY A')!;
  const memoryB = wrapClientTurnPrompt('MEMORY B')!;
  const guide = wrapClientTurnPrompt('APP GUIDE')!;
  const tokens = (...blocks: string[]) => blocks.map(clientTurnBlockToken);
  const join = (...blocks: string[]) => blocks.join('\n\n');

  /** Sends each turn and settles it as a normal completion. */
  function run(turns: Array<{ blocks: string[]; carry: string[] }>) {
    const carry = createCarryOverPromptBlocks();
    return turns.map(({ blocks, carry: marked }) => {
      const turn = carry.prepare(blocks.length ? join(...blocks) : undefined, tokens(...marked));
      turn.settle();
      return turn.send;
    });
  }

  it('sends a carried block with the first turn only while it stays the same', () => {
    const turn = { blocks: [memoryA], carry: [memoryA] };
    expect(run([turn, turn, turn, turn, turn])).toEqual([memoryA, undefined, undefined, undefined, undefined]);
  });

  it('keeps sending a block the client did not mark', () => {
    const turn = { blocks: [guide, memoryA], carry: [memoryA] };
    expect(run([turn, turn, turn])).toEqual([join(guide, memoryA), guide, guide]);
  });

  it('sends only the carried block that changed', () => {
    expect(run([
      { blocks: [memoryA, guide], carry: [memoryA, guide] },
      { blocks: [memoryA, memoryB], carry: [memoryA, memoryB] },
      { blocks: [memoryA, memoryB], carry: [memoryA, memoryB] },
    ])).toEqual([join(memoryA, guide), memoryB, undefined]);
  });

  it('sends the block again after a turn that did not carry it', () => {
    const withMemory = { blocks: [memoryA], carry: [memoryA] };
    expect(run([withMemory, { blocks: [], carry: [] }, withMemory])).toEqual([memoryA, undefined, memoryA]);
  });

  it('sends the block again after a reset (new provider context, compaction, failed turn)', () => {
    const carry = createCarryOverPromptBlocks();
    carry.prepare(memoryA, tokens(memoryA)).settle();
    carry.reset();
    expect(carry.prepare(memoryA, tokens(memoryA)).send).toBe(memoryA);
  });

  it('does not count a turn that never completed', () => {
    const carry = createCarryOverPromptBlocks();
    carry.prepare(memoryA, tokens(memoryA));
    expect(carry.prepare(memoryA, tokens(memoryA)).send).toBe(memoryA);
  });

  it('ignores a completion that arrives after the context was reset', () => {
    const carry = createCarryOverPromptBlocks();
    const late = carry.prepare(memoryA, tokens(memoryA));
    carry.reset();
    late.settle();
    expect(carry.prepare(memoryA, tokens(memoryA)).send).toBe(memoryA);
  });

  it('ignores a completion of a turn a later one replaced', () => {
    const carry = createCarryOverPromptBlocks();
    const earlier = carry.prepare(memoryA, tokens(memoryA));
    carry.prepare(memoryB, tokens(memoryB));
    earlier.settle();
    expect(carry.prepare(memoryA, tokens(memoryA)).send).toBe(memoryA);
  });

  it('passes the input through when nothing is marked', () => {
    const carry = createCarryOverPromptBlocks();
    expect(carry.prepare(join(guide, memoryA), undefined).send).toBe(join(guide, memoryA));
    expect(carry.prepare(undefined, tokens(memoryA)).send).toBeUndefined();
  });
});

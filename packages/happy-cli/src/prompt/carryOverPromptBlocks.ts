/**
 * Carry-over client-turn blocks (Saycode specs/personal-memory-next-stages R15–R19).
 *
 * A client-turn block that a provider's system prompt does not hold goes in front of the turn input,
 * and the same block used to go in front of every later turn too: the comparison is with the prompt
 * the provider started with, never with what earlier turns already sent. The client marks the blocks
 * that stay valid for its following turns while unchanged (`carryOverPromptTokens` — Desktop marks its
 * personal memory, only in a conversation nobody else writes into). Such a block is sent again only when
 * it changed, when a turn in between did not carry it, or after the provider context was reset.
 *
 * Only a completed turn counts as delivered: `settle` is called on its normal end, and a reset (new
 * provider, compaction, failed or interrupted turn) or a later `prepare` makes an older `settle` a no-op.
 * Block identity is the whole validated block, as in `clientTurnPromptChange`.
 */

import { clientTurnBlockToken, clientTurnPromptBlocks } from './promptProvenance';

export interface CarryOverTurn {
  /** The blocks this turn sends with its input, or undefined for none. */
  send: string | undefined;
  /** The turn ended normally: its carried blocks are now in the provider context. */
  settle: () => void;
}

export function createCarryOverPromptBlocks(): {
  prepare: (blocks: string | undefined, carryTokens: readonly string[] | undefined) => CarryOverTurn;
  reset: () => void;
} {
  let delivered = new Set<string>();
  let generation = 0;
  return {
    prepare(blocks, carryTokens) {
      const all = clientTurnPromptBlocks(blocks);
      const carried = all.filter((block) => carryTokens?.includes(clientTurnBlockToken(block)));
      // A delivered block this turn does not carry stops counting now, whether or not the turn completes.
      delivered = new Set(carried.filter((block) => delivered.has(block)));
      const send = all.filter((block) => !delivered.has(block));
      const owning = ++generation;
      return {
        // Unchanged input when nothing is left out, byte for byte.
        send: send.length === all.length ? blocks : send.length > 0 ? send.join('\n\n') : undefined,
        settle: () => {
          if (owning === generation) delivered = new Set(carried);
        },
      };
    },
    reset() {
      delivered = new Set();
      generation += 1;
    },
  };
}

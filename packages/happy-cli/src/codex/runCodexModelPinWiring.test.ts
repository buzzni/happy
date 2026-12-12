import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// runCodex's message loop cannot be unit tested, so the pin wiring is pinned at the
// source level like runClaudeModelPinWiring.test.ts.
const source = readFileSync(new URL('./runCodex.ts', import.meta.url), 'utf8');

describe('runCodex session model pin wiring', () => {
    // Stop is not the user going back to Auto: the pin the other devices follow survives it.
    it('keeps the advertised pin when a turn is aborted', () => {
        const reset = source.match(/const resetTurnScopedOptions = \(\) => \{([\s\S]*?)\n    \};/);
        expect(reset).not.toBeNull();
        expect(reset![1]).not.toContain('sessionModelPinPublisher');
    });

    // The model and effort the pin advertises keep running after a stop, so a turn
    // that names no model (happy-app omits the key) runs the advertised model.
    it('keeps the running model and effort when a turn is aborted', () => {
        const reset = source.match(/const resetTurnScopedOptions = \(\) => \{([\s\S]*?)\n    \};/);
        expect(reset![1]).not.toMatch(/\bcurrent(Model|OrgModel|ModelOrigin|Effort) =/);
    });
});

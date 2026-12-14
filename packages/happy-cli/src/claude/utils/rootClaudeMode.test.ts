import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseRootClaudeMode, readRootClaudeMode } from './rootClaudeMode';

// aplus-dev-studio specs/root-daemon-claude-mode R3·R4.
describe('root Claude mode setting', () => {
    let dir: string;
    beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'happy-root-mode-')); });
    afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

    it('accepts only the two known modes', () => {
        expect(parseRootClaudeMode('ask')).toBe('ask');
        expect(parseRootClaudeMode('sandbox')).toBe('sandbox');
        for (const value of ['off', 'SANDBOX', '', null, 1, {}, undefined]) {
            expect(parseRootClaudeMode(value), String(value)).toBeUndefined();
        }
    });

    it('reads the saved mode from the settings file each time', () => {
        const file = join(dir, 'settings.json');
        writeFileSync(file, JSON.stringify({ schemaVersion: 2, rootClaudeMode: 'ask' }));
        expect(readRootClaudeMode(file)).toBe('ask');
        writeFileSync(file, JSON.stringify({ schemaVersion: 2, rootClaudeMode: 'sandbox' }));
        expect(readRootClaudeMode(file)).toBe('sandbox');
    });

    it('treats a missing file, a malformed file and an unknown value as unset', () => {
        const file = join(dir, 'settings.json');
        expect(readRootClaudeMode(file)).toBeUndefined();
        writeFileSync(file, '{not json');
        expect(readRootClaudeMode(file)).toBeUndefined();
        writeFileSync(file, JSON.stringify({ rootClaudeMode: 'yolo' }));
        expect(readRootClaudeMode(file)).toBeUndefined();
        writeFileSync(file, 'null');
        expect(readRootClaudeMode(file)).toBeUndefined();
    });
});

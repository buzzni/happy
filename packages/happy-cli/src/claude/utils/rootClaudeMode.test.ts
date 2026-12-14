import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { currentRootClaudeMode, parseRootClaudeMode, readRootClaudeMode, resolveRootClaudeLaunch, rootClaudeGateMode } from './rootClaudeMode';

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

    it('treats an inherited IS_SANDBOX=1 as the sandbox choice only while nothing is saved', () => {
        const file = join(dir, 'settings.json');
        expect(currentRootClaudeMode({ IS_SANDBOX: '1' }, file)).toBe('sandbox');
        expect(currentRootClaudeMode({}, file)).toBeUndefined();
        expect(currentRootClaudeMode({ IS_SANDBOX: 'true' }, file)).toBeUndefined();
        writeFileSync(file, JSON.stringify({ schemaVersion: 2, rootClaudeMode: 'ask' }));
        expect(currentRootClaudeMode({ IS_SANDBOX: '1' }, file)).toBe('ask');
    });
});

// R4: what a Claude launch and a running provider's permission gate do on a root process.
describe('resolveRootClaudeLaunch', () => {
    const bypass = ['bypassPermissions', 'yolo'] as const;

    it('runs ask as acceptEdits', () => {
        for (const requestedMode of bypass) {
            expect(resolveRootClaudeLaunch({ uid: 0, requestedMode, rootClaudeMode: 'ask' })).toEqual({ kind: 'ask', permissionMode: 'acceptEdits' });
        }
    });

    it('keeps bypass for sandbox and tells Claude Code it runs in a sandbox', () => {
        for (const requestedMode of bypass) {
            expect(resolveRootClaudeLaunch({ uid: 0, requestedMode, rootClaudeMode: 'sandbox' })).toEqual({ kind: 'sandbox', env: { IS_SANDBOX: '1' } });
        }
    });

    it('refuses bypass when nobody chose a root mode', () => {
        for (const requestedMode of bypass) {
            expect(resolveRootClaudeLaunch({ uid: 0, requestedMode, rootClaudeMode: undefined })).toEqual({ kind: 'refuse' });
        }
    });

    it('leaves every other mode on root unchanged', () => {
        for (const requestedMode of ['default', 'acceptEdits', 'plan', 'safe-yolo', 'read-only', undefined]) {
            for (const rootClaudeMode of ['ask', 'sandbox', undefined] as const) {
                expect(resolveRootClaudeLaunch({ uid: 0, requestedMode, rootClaudeMode }), `${requestedMode}/${rootClaudeMode}`).toEqual({ kind: 'as-requested' });
            }
        }
    });

    it('leaves a non-root process and a platform without uids unchanged', () => {
        for (const uid of [1000, 501, undefined]) {
            for (const rootClaudeMode of ['ask', 'sandbox', undefined] as const) {
                expect(resolveRootClaudeLaunch({ uid, requestedMode: 'bypassPermissions', rootClaudeMode })).toEqual({ kind: 'as-requested' });
            }
        }
    });
});

describe('rootClaudeGateMode', () => {
    it('makes a root ask gate approve edits only', () => {
        expect(rootClaudeGateMode('bypassPermissions', { uid: 0, rootClaudeMode: 'ask' })).toBe('acceptEdits');
        expect(rootClaudeGateMode('yolo', { uid: 0, rootClaudeMode: 'ask' })).toBe('acceptEdits');
    });

    it('keeps bypass for a root sandbox gate', () => {
        expect(rootClaudeGateMode('bypassPermissions', { uid: 0, rootClaudeMode: 'sandbox' })).toBe('bypassPermissions');
    });

    it('asks for every tool when a root provider is switched to bypass without a choice', () => {
        expect(rootClaudeGateMode('bypassPermissions', { uid: 0, rootClaudeMode: undefined })).toBe('default');
    });

    it('leaves non-root processes and other modes unchanged', () => {
        expect(rootClaudeGateMode('bypassPermissions', { uid: 1000, rootClaudeMode: undefined })).toBe('bypassPermissions');
        expect(rootClaudeGateMode('bypassPermissions', { uid: undefined, rootClaudeMode: 'ask' })).toBe('bypassPermissions');
        expect(rootClaudeGateMode('plan', { uid: 0, rootClaudeMode: 'ask' })).toBe('plan');
        expect(rootClaudeGateMode('default', { uid: 0, rootClaudeMode: undefined })).toBe('default');
    });
});

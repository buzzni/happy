import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { adoptInheritedRootSandbox, parseRootClaudeMode, readRootClaudeMode, resolveRootClaudeLaunch, rootClaudeGateMode } from './rootClaudeMode';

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

    // Review 2026-12-14 — a sandbox provider launched in plan/default can be switched to bypass by a plan approval.
    it('tells Claude Code it runs in a sandbox on every root sandbox launch, whatever the mode', () => {
        for (const requestedMode of ['default', 'acceptEdits', 'plan', undefined]) {
            expect(resolveRootClaudeLaunch({ uid: 0, requestedMode, rootClaudeMode: 'sandbox' }), `${requestedMode}`).toEqual({ kind: 'sandbox', env: { IS_SANDBOX: '1' } });
        }
    });

    it('leaves every other mode on root unchanged', () => {
        for (const requestedMode of ['default', 'acceptEdits', 'plan', 'safe-yolo', 'read-only', undefined]) {
            for (const rootClaudeMode of ['ask', undefined] as const) {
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

// PR #1474 review bot — a root daemon some already start with IS_SANDBOX=1 ran Claude that way before root modes existed.
describe('adoptInheritedRootSandbox', () => {
    it('keeps a root daemon started with IS_SANDBOX=1 and no saved mode as the sandbox choice', () => {
        expect(adoptInheritedRootSandbox({ uid: 0, env: { IS_SANDBOX: '1' }, saved: undefined })).toBe(true)
    })
    it('never overrides a saved choice, a non-root daemon, or another value', () => {
        expect(adoptInheritedRootSandbox({ uid: 0, env: { IS_SANDBOX: '1' }, saved: 'ask' })).toBe(false)
        expect(adoptInheritedRootSandbox({ uid: 1000, env: { IS_SANDBOX: '1' }, saved: undefined })).toBe(false)
        expect(adoptInheritedRootSandbox({ uid: 0, env: { IS_SANDBOX: 'true' }, saved: undefined })).toBe(false)
        expect(adoptInheritedRootSandbox({ uid: undefined, env: {}, saved: undefined })).toBe(false)
    })
})

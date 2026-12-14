/**
 * The permission gate on a root process (aplus-dev-studio specs/root-daemon-claude-mode R4). In bypass the gate
 * approves every tool itself, whatever mode Claude Code launched in, so `ask` has to reach it too.
 */
import { rmSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { configuration } from '@/configuration';
import type { EnhancedMode } from '../loop';
import type { Session } from '../session';
import { PermissionHandler } from './permissionHandler';
import { ROOT_CLAUDE_ASK_NOTICE, ROOT_CLAUDE_UNSET_NOTICE } from './rootClaudeMode';

type State = { requests?: Record<string, unknown> };

let uid: number;
let getuid: { mockRestore(): void };
beforeEach(() => {
    uid = 0;
    // Windows has no process.getuid: give the spy something to wrap there.
    if (typeof process.getuid !== 'function') Object.defineProperty(process, 'getuid', { value: () => 0, configurable: true, writable: true });
    getuid = vi.spyOn(process as { getuid(): number }, 'getuid').mockImplementation(() => uid);
});
afterEach(() => {
    getuid.mockRestore();
    rmSync(configuration.settingsFile, { force: true });
});

function saveRootMode(rootClaudeMode: string | undefined) {
    writeFileSync(configuration.settingsFile, JSON.stringify({ schemaVersion: 2, rootClaudeMode }));
}

function setup() {
    let agentState: State = {};
    const events: string[] = [];
    const handlers = new Map<string, (message: any) => Promise<any>>();
    const session = {
        client: {
            sessionId: 's1',
            rpcHandlerManager: { registerHandler: (name: string, fn: (message: any) => Promise<any>) => { handlers.set(name, fn); } },
            updateAgentState: (updater: (state: any) => any) => { agentState = updater(agentState); },
            sendSessionEvent: (event: { type: string; message: string }) => { events.push(event.message); },
            getMetadata: () => ({}),
        },
        api: { push: () => ({ sendSessionNotification: () => {} }) },
    } as unknown as Session;
    const handler = new PermissionHandler(session);
    const modes: string[] = [];
    handler.setPermissionModeUpdater(async (mode) => { modes.push(mode); });
    const call = (id: string, tool: string, input: unknown) =>
        handler.handleToolCall(tool, input, { permissionMode: 'default' } as EnhancedMode, { signal: new AbortController().signal, toolUseID: id });
    /** Settled without a prompt, or still waiting on the app (a prompt was raised). */
    const outcome = async (id: string, tool: string, input: unknown) => {
        const decided = call(id, tool, input);
        const settled = await Promise.race([decided, new Promise<'prompted'>(resolve => setTimeout(() => resolve('prompted'), 50))]);
        return settled === 'prompted' ? (agentState.requests?.[id] ? 'prompted' : 'neither') : (settled as { behavior: string }).behavior;
    };
    return { handler, modes, events, call, outcome, answer: (message: unknown) => handlers.get('permission')!(message) };
}

describe('the permission gate on a root process', () => {
    it('approves edits but asks for other tools when a turn switches to bypass under ask', async () => {
        saveRootMode('ask');
        const t = setup();
        t.handler.handleModeChange('bypassPermissions');
        await expect(t.outcome('toolu_edit', 'Write', { file_path: 'a.txt', content: 'x' })).resolves.toBe('allow');
        await expect(t.outcome('toolu_bash', 'Bash', { command: 'ls' })).resolves.toBe('prompted');
    });

    it('keeps bypass under sandbox', async () => {
        saveRootMode('sandbox');
        const t = setup();
        t.handler.handleModeChange('yolo');
        await expect(t.outcome('toolu_bash', 'Bash', { command: 'ls' })).resolves.toBe('allow');
    });

    it('asks for every tool when a provider is switched to bypass without a choice', async () => {
        saveRootMode(undefined);
        const t = setup();
        t.handler.handleModeChange('bypassPermissions');
        await expect(t.outcome('toolu_edit', 'Write', { file_path: 'a.txt', content: 'x' })).resolves.toBe('prompted');
    });

    it('tells a running provider acceptEdits when a plan is approved into bypass under ask', async () => {
        saveRootMode('ask');
        const t = setup();
        t.handler.handleModeChange('plan');
        const plan = t.call('toolu_plan', 'ExitPlanMode', { plan: 'p' });
        await new Promise(resolve => setTimeout(resolve, 0));
        await t.answer({ id: 'toolu_plan', approved: true, mode: 'bypassPermissions' });
        await expect(plan).resolves.toMatchObject({ behavior: 'allow' });
        expect(t.modes).toEqual(['acceptEdits']);
        await expect(t.outcome('toolu_bash', 'Bash', { command: 'ls' })).resolves.toBe('prompted');
    });

    it('keeps asking after an answer that switches the gate to bypass under ask', async () => {
        saveRootMode('ask');
        const t = setup();
        t.handler.handleModeChange('default');
        const first = t.call('toolu_first', 'Bash', { command: 'ls' });
        await new Promise(resolve => setTimeout(resolve, 0));
        await t.answer({ id: 'toolu_first', approved: true, mode: 'bypassPermissions' });
        await expect(first).resolves.toMatchObject({ behavior: 'allow' });
        await expect(t.outcome('toolu_next', 'Bash', { command: 'pwd' })).resolves.toBe('prompted');
    });

    it('tells a running provider acceptEdits for a mode applied to it under ask', () => {
        saveRootMode('ask');
        const t = setup();
        t.handler.applyModeToRunningQuery('bypassPermissions');
        expect(t.modes).toEqual(['acceptEdits']);
    });

    // Review 2026-12-14 — the app shows the mode it sent; the conversation says once what the root gate made of it.
    it.each([
        ['ask', ROOT_CLAUDE_ASK_NOTICE],
        [undefined, ROOT_CLAUDE_UNSET_NOTICE],
    ] as const)('says once in the conversation how a root %s gate runs bypass', (mode, notice) => {
        saveRootMode(mode);
        const t = setup();
        t.handler.handleModeChange('bypassPermissions');
        t.handler.handleModeChange('bypassPermissions');
        expect(t.events).toEqual([notice]);
    });

    it('says nothing when the gate keeps the mode', () => {
        saveRootMode('sandbox');
        const t = setup();
        t.handler.handleModeChange('bypassPermissions');
        uid = 1000; saveRootMode('ask');
        t.handler.handleModeChange('bypassPermissions');
        expect(t.events).toEqual([]);
    });

    it('leaves a non-root gate in bypass', async () => {
        uid = 1000;
        saveRootMode(undefined);
        const t = setup();
        t.handler.handleModeChange('bypassPermissions');
        await expect(t.outcome('toolu_bash', 'Bash', { command: 'ls' })).resolves.toBe('allow');
    });
});

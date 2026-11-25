import { ApiMachineClient } from '../api/apiMachine';
import { startDaemonControlServer } from './controlServer';
import { createPortRegistry } from './portRegistry';
import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PiiLaunchFence } from './piiLaunchFence';
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function setup() { const root = await mkdtemp(join(tmpdir(), 'pii-launch-')); roots.push(root); const directory = join(root, 'work'); await mkdir(directory); return { root, directory, fence: new PiiLaunchFence(join(root, 'state')) }; }
it('keeps ordinary launches unchanged but never drops a protection claim before launch', async () => {
    const { fence, directory } = await setup(); const start = vi.fn(async () => 'started');
    expect(await fence.run({ directory }, start)).toBe('started');
    for (const piiProtection of [true, false, null, {}, { version: 1, projectId: 'p' }]) {
        await expect(fence.run({ directory, piiProtection }, start)).rejects.toThrow('pii-protection-not-ready');
    }
    expect(start).toHaveBeenCalledTimes(1);
});
it('persists positive local evidence and refuses resume and unmarked folder starts after restart', async () => {
    const { fence, directory, root } = await setup();
    await fence.record({ projectId: 'p', changeId: 'change-1', directory, sessionIds: ['session-1'] });
    const restarted = new PiiLaunchFence(join(root, 'state')); const start = vi.fn();
    await expect(restarted.run({ directory, sessionId: 'session-1' }, start)).rejects.toThrow('pii-protection-not-ready');
    await expect(restarted.run({ directory: join(directory, 'new', 'nested') }, start)).rejects.toThrow('pii-protection-not-ready');
    expect(start).not.toHaveBeenCalled();
});
it('holds unknown folders before authoritative sync and never replaces corrupt evidence', async () => {
    const { fence, directory, root } = await setup(); const start = vi.fn();
    await fence.record({ projectId: 'p', changeId: 'change-1', directory, sessionIds: [] });
    await expect(fence.run({ directory: root }, start)).rejects.toThrow('pii-protection-not-ready');
    await writeFile(join(root, 'state', 'launch-fence.json'), 'invalid', { mode: 0o600 });
    await expect(fence.run({ directory }, start)).rejects.toThrow('pii-protection-unavailable');
    await expect(fence.record({ projectId: 'p', changeId: 'change-2', directory, sessionIds: [] })).rejects.toThrow('pii-protection-unavailable');
    expect(start).not.toHaveBeenCalled();
});
it.skipIf(process.platform === 'win32')('resolves symlink aliases and serializes recording against admitted launch callbacks', async () => {
    const { fence, directory, root } = await setup(); const alias = join(root, 'alias'); await symlink(directory, alias);
    let finish!: () => void; let signalReady!: () => void; const ready = new Promise<void>(resolve => { signalReady = resolve; });
    const launch = fence.run({ directory }, async () => { signalReady(); await new Promise<void>(resolve => { finish = resolve; }); });
    await ready;
    let saved = false; const record = fence.record({ projectId: 'p', changeId: 'change-1', directory, sessionIds: [] }).then(() => { saved = true; });
    await new Promise(resolve => setTimeout(resolve, 10)); expect(saved).toBe(false); finish(); await launch; await record;
    await expect(fence.run({ directory: join(alias, 'missing') }, vi.fn())).rejects.toThrow('pii-protection-not-ready');
});
it('keeps both RPC ingresses and the real daemon launch boundary connected to the fence', async () => {
    const { readFile } = await import('node:fs/promises');
    const daemon = await readFile(new URL('./run.ts', import.meta.url), 'utf8');
    expect(daemon).toContain('piiLaunchFence.run(options, () => spawnSessionUnchecked(options, trustedMcpContext, workspaceLaunch))');
    const resume = daemon.slice(daemon.indexOf('const spawnResumedSession = async ('), daemon.indexOf('// Concurrent resume RPCs'));
    expect(resume).toContain('piiLaunchFence.run(');
    expect(resume).toContain('spawnResumedSessionUnchecked(happySessionId, options)');
    const joining = daemon.slice(daemon.indexOf('const resumeSession = ('), daemon.indexOf('const queueCheckpointRestart'));
    expect(joining).toMatch(/options\?\.piiProtection !== undefined\s*\? spawnResumedSession/);
    const recoverJoining = daemon.slice(daemon.indexOf('const recoverSession = ('), daemon.indexOf('const resumeAutomationSession:'));
    expect(recoverJoining).toMatch(/options\.piiProtection !== undefined\s*\? spawnRecoveredSession/);
    const recovery = daemon.slice(daemon.indexOf('const spawnRecoveredSession = async ('));
    expect(recovery.indexOf('piiLaunchFence.run(')).toBeLessThan(recovery.indexOf('resolveReconnectableSession(previousSessionId)'));
    const machine = await readFile(new URL('../api/apiMachine.ts', import.meta.url), 'utf8');
    const spawn = machine.slice(machine.indexOf("registerHandler('spawn-happy-session'"));
    expect(spawn.slice(0, spawn.indexOf('const result = await spawnSession({'))).toContain('piiProtection,');
    expect(spawn.slice(spawn.indexOf('const result = await spawnSession({')).split('});')[0]).toContain('piiProtection,');
    const control = await readFile(new URL('./controlServer.ts', import.meta.url), 'utf8');
    const route = control.slice(control.indexOf("typed.post('/spawn-session'"), control.indexOf('switch (result.type)', control.indexOf("typed.post('/spawn-session'")));
    expect(route).toContain('piiProtection: z.unknown().optional()');
    expect(route.split('const result = await spawnSession({')[1]).toContain('piiProtection,');
});
it('preserves protection at the authenticated loopback HTTP boundary and prevents the launch callback', async () => {
    const { fence, directory, root } = await setup(); const launch = vi.fn(async () => ({ type: 'success' as const, sessionId: 'should-not-start' }));
    const server = await startDaemonControlServer({ portRegistry: createPortRegistry({ filePath: join(root, 'ports.json'), portMin: 30000, portMax: 30010, isPortBindable: async () => true }), getChildren: () => [], stopSession: () => ({ stopped: false, reason: 'not-found' }),
        requestShutdown: () => {}, onHappySessionWebhook: () => {},
        spawnSession: async options => { try { return await fence.run(options, launch); } catch (error) { return { type: 'error', errorMessage: (error as Error).message }; } },
    });
    try {
        const response = await fetch(`http://127.0.0.1:${server.port}/spawn-session`, { method: 'POST',
            headers: { authorization: `Bearer ${server.controlSecret}`, 'content-type': 'application/json' },
            body: JSON.stringify({ directory, piiProtection: { version: 1, projectId: 'synthetic' } }) });
        expect(response.status).toBe(500);
        expect(await response.json()).toMatchObject({ success: false, error: 'pii-protection-not-ready' });
        expect(launch).not.toHaveBeenCalled();
    } finally { await server.stop(); }
});
it('preserves the protection claim through the machine RPC dispatcher', async () => {
    const { fence, directory } = await setup(); const launch = vi.fn(async () => ({ type: 'success' as const, sessionId: 'should-not-start' }));
    const client = new ApiMachineClient('synthetic-token', { id: 'machine-1', encryptionKey: new Uint8Array(32), encryptionVariant: 'legacy' } as any);
    client.setRPCHandlers({
        spawnSession: async (options: { directory: string; piiProtection?: unknown }) => { try { return await fence.run(options, launch); } catch (error) { return { type: 'error', errorMessage: (error as Error).message }; } },
        stopSession: async () => {}, requestShutdown: async () => {},
        portRegistry: { allocate() {}, get() {}, release() {}, list: () => [], sweep() {} },
    } as any);
    const handler = (client as any).rpcHandlerManager.handlers.get('machine-1:spawn-happy-session');
    await expect(handler({ directory, piiProtection: { version: 1, projectId: 'synthetic' } })).rejects.toThrow('pii-protection-not-ready');
    expect(launch).not.toHaveBeenCalled();
});
it('admits ordinary launches concurrently while records retain their writer barrier', async () => {
    const { fence, directory } = await setup(); let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; }); let started = 0;
    const start = async () => { started++; await hold; };
    const first = fence.run({ directory }, start); const second = fence.run({ directory }, start);
    try { await vi.waitFor(() => expect(started).toBe(2)); }
    finally { release(); await Promise.all([first, second]); }
});
it('refuses cached session-only resumes without requiring a caller-supplied directory', async () => {
    const { fence, directory } = await setup(); const start = vi.fn();
    await fence.record({ projectId: 'p', changeId: '1', directory, sessionIds: ['protected-session'] });
    await expect(fence.run({ sessionId: 'protected-session' }, start)).rejects.toThrow('pii-protection-not-ready');
    await expect(fence.run({ sessionId: 'unknown-session' }, start)).rejects.toThrow('pii-protection-sync-required');
    expect(start).not.toHaveBeenCalled();
});
it('preserves protection through both resume and recovery machine RPCs', async () => {
    const resume = vi.fn(async () => ({ type: 'error', code: 'SESSION_RESUME_FAILED', errorMessage: 'fixture' }));
    const recover = vi.fn(async () => ({ type: 'error', code: 'SESSION_RESUME_FAILED', errorMessage: 'fixture' }));
    const client = new ApiMachineClient('synthetic-token', { id: 'machine-1', encryptionKey: new Uint8Array(32), encryptionVariant: 'legacy' } as any);
    client.setRPCHandlers({ spawnSession: vi.fn(), resumeSession: resume, recoverSession: recover,
        stopSession: vi.fn(), requestShutdown: vi.fn(), portRegistry: { allocate() {}, get() {}, release() {}, list: () => [], sweep() {} } } as any);
    const claim = { version: 1, projectId: 'synthetic' };
    const receipt = { type: 'saycode-session-ownership-receipt', signature: 'synthetic-signature' };
    const handlers = (client as any).rpcHandlerManager.handlers;
    await handlers.get('machine-1:resume-happy-session')({ sessionId: 's', piiProtection: claim, piiResumeReceipt: receipt });
    await handlers.get('machine-1:recover-happy-session')({ sessionId: 's', initialPrompt: 'synthetic', piiProtection: claim });
    expect(resume).toHaveBeenCalledWith('s', expect.objectContaining({ piiProtection: claim, piiResumeReceipt: receipt }));
    expect(recover).toHaveBeenCalledWith('s', expect.objectContaining({ piiProtection: claim }));
});

it('refuses a known protected project even when its requested directory is outside the cached root', async () => {
    const { fence, directory, root } = await setup();
    await fence.record({ projectId: 'protected', changeId: 'c', directory, sessionIds: [] });
    const start = vi.fn();
    await expect(fence.run({ projectId: 'protected', directory: root }, start)).rejects.toThrow('pii-protection-not-ready');
    expect(start).not.toHaveBeenCalled();
});
it('keeps the authoritative producer and managed provider boundary wired', async () => {
    const { readFile } = await import('node:fs/promises');
    const source = await readFile(new URL('./run.ts', import.meta.url), 'utf8');
    expect(source).toContain('piiLaunchFence.setSynchronizer(() => synchronizePiiProtection(');
    expect(source).toContain('piiLaunchFence.run({ projectId: context.projectId, directory: request.directory, piiProtection: request.piiProtection }, () => launchManagedSpawn(');
});
it('does not interpret a missing recorded evidence directory as a fresh standalone daemon', async () => {
    const { fence, directory, root } = await setup();
    await fence.record({ projectId: 'p', changeId: '1', directory, sessionIds: [] });
    await rm(join(root, 'state'), { recursive: true });
    await expect(new PiiLaunchFence(join(root, 'state')).run({ directory }, async () => 'unsafe')).rejects.toThrow('pii-protection-unavailable');
});

it('repairs an interrupted presence marker atomically without losing the launch fence', async () => {
    const { fence, directory, root } = await setup();
    const record = { projectId: 'p', changeId: '1', directory, sessionIds: [] };
    await fence.record(record);
    await writeFile(join(root, 'state-presence', 'recorded'), '');
    await expect(fence.record(record)).resolves.toBeUndefined();
    await expect(fence.run({ directory }, vi.fn())).rejects.toThrow('pii-protection-not-ready');
});

it.skipIf(process.platform === 'win32')('does not acknowledge a dangling symlink as an uncreated folder', async () => {
    const { fence, root } = await setup();
    const alias = join(root, 'dangling');
    await symlink(join(root, 'not-created'), alias);
    await expect(fence.record({ projectId: 'p', changeId: '1', directory: join(alias, 'child'), sessionIds: [] })).rejects.toThrow('pii-protection-unavailable');
});
it('refuses a regular file as a protected folder', async () => {
    const { fence, root } = await setup();
    const file = join(root, 'file'); await writeFile(file, 'synthetic');
    await expect(fence.record({ projectId: 'p', changeId: '1', directory: file, sessionIds: [] })).rejects.toThrow('pii-protection-unavailable');
});
it('classifies both ancestor and descendant overlap but not a sibling with the same prefix', async () => {
    const { fence, directory } = await setup();
    await fence.record({ projectId: 'p', changeId: '1', directory: join(directory, 'child'), sessionIds: [] });
    const start = vi.fn();
    await expect(fence.run({ directory }, start)).rejects.toThrow('pii-protection-not-ready');
    await expect(fence.run({ directory: join(directory, 'child', 'nested') }, start)).rejects.toThrow('pii-protection-not-ready');
    await expect(fence.run({ directory: join(directory, 'child-other') }, start)).rejects.toThrow('pii-protection-sync-required');
    expect(start).not.toHaveBeenCalled();
});

it.skipIf(process.platform === 'win32')('resolves parent traversal after a symlink against its target', async () => {
    const { fence, directory, root } = await setup();
    await mkdir(join(directory, 'target'));
    const alias = join(root, 'alias-parent'); await symlink(join(directory, 'target'), alias);
    const records = await fence.recordBatch([{ projectId: 'p', changeId: '1', directory: alias + '/../new', sessionIds: [] }]);
    expect(records[0].directory).toBe(join(directory, 'new'));
});
it('rechecks a previously missing suffix when it appears as a regular file', async () => {
    const { fence, directory } = await setup();
    const missing = join(directory, 'later');
    await fence.record({ projectId: 'p', changeId: '1', directory: missing, sessionIds: [] });
    await writeFile(missing, 'synthetic');
    await expect(fence.record({ projectId: 'p', changeId: '1', directory: missing, sessionIds: [] })).rejects.toThrow('pii-protection-unavailable');
});

it('admits verified host launches only against the exact synchronized host-mode project path', async () => {
    const { fence, directory } = await setup(), start = vi.fn(async () => 'started');
    const binding = { projectId: 'p', sessionId: 's', directory, mode: 'host-masking' as const };
    await expect(fence.runOwnedHost(binding, start)).rejects.toThrow('pii-protection-unavailable');
    await fence.record({ projectId: 'p', piiMode: 'host-masking', changeId: '1', directory, sessionIds: [] });
    expect(await fence.runOwnedHost(binding, start)).toBe('started');
    await expect(fence.runOwnedHost({ ...binding, projectId: 'other' }, start)).rejects.toThrow();
    await expect(fence.runOwnedHost({ ...binding, directory: join(directory, 'child') }, start)).rejects.toThrow();
    await expect(fence.run({ projectId: 'p', directory }, start)).rejects.toThrow();
    expect(start).toHaveBeenCalledOnce();
});

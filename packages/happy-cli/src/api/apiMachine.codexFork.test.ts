import { beforeEach, describe, expect, it, vi } from 'vitest';

const { codexClientMethods } = vi.hoisted(() => ({
    codexClientMethods: {
        connect: vi.fn(),
        disconnect: vi.fn(),
        forkThread: vi.fn(),
        readThread: vi.fn(),
        rollbackThread: vi.fn(),
        injectItems: vi.fn(),
    },
}));

vi.mock('@/codex/codexAppServerClient', () => ({
    CodexAppServerClient: vi.fn().mockImplementation(() => codexClientMethods),
}));

function machineClient() {
    return {
        id: 'machine-1',
        encryptionKey: new Uint8Array(32),
        encryptionVariant: 'legacy',
    } as any;
}

function handlersFrom(client: any): Map<string, (params: any) => Promise<any>> {
    return client.rpcHandlerManager.handlers;
}

function rpcHandlers(overrides: Record<string, unknown> = {}) {
    return {
        spawnSession: vi.fn(),
        stopSession: vi.fn(),
        requestShutdown: vi.fn(),
        portRegistry: {
            allocate: vi.fn(),
            get: vi.fn(),
            release: vi.fn(),
            list: vi.fn(),
            sweep: vi.fn(),
        },
        ...overrides,
    } as any;
}

describe('ApiMachineClient Codex fork RPCs', () => {
    beforeEach(() => {
        for (const method of Object.values(codexClientMethods)) {
            method.mockReset();
        }
        codexClientMethods.connect.mockResolvedValue(undefined);
        codexClientMethods.disconnect.mockResolvedValue(undefined);
    });

    it('registers a full Codex thread fork RPC', async () => {
        codexClientMethods.forkThread.mockResolvedValue({
            threadId: 'thread-forked',
            thread: { id: 'thread-forked', turns: [] },
        });

        const { ApiMachineClient } = await import('./apiMachine');
        const client = new ApiMachineClient('token', machineClient());
        client.setRPCHandlers(rpcHandlers());

        const result = await handlersFrom(client).get('machine-1:codex-fork-thread')?.({
            directory: '/tmp/project',
            codexThreadId: 'thread-source',
        });

        expect(result).toEqual({ type: 'success', newCodexThreadId: 'thread-forked' });
        expect(codexClientMethods.connect).toHaveBeenCalledOnce();
        expect(codexClientMethods.forkThread).toHaveBeenCalledWith({
            threadId: 'thread-source',
            cwd: '/tmp/project',
        });
        expect(codexClientMethods.disconnect).toHaveBeenCalledOnce();
    });

    it('forwards resumeCodexThreadId through the spawn RPC', async () => {
        const spawnSession = vi.fn().mockResolvedValue({ type: 'success', sessionId: 'happy-forked' });

        const { ApiMachineClient } = await import('./apiMachine');
        const client = new ApiMachineClient('token', machineClient());
        client.setRPCHandlers(rpcHandlers({ spawnSession }));

        const result = await handlersFrom(client).get('machine-1:spawn-happy-session')?.({
            directory: '/tmp/project',
            agent: 'codex',
            resumeCodexThreadId: 'thread-forked',
            parentSessionId: 'happy-source',
        });

        expect(result).toEqual({ type: 'success', sessionId: 'happy-forked' });
        expect(spawnSession).toHaveBeenCalledWith(expect.objectContaining({
            directory: '/tmp/project',
            agent: 'codex',
            resumeCodexThreadId: 'thread-forked',
            parentSessionId: 'happy-source',
        }));
    });

    it.each([
        ['claude', 'resumeClaudeSessionId', '--plugin-dir=/tmp/elsewhere'],
        ['claude', 'resumeClaudeSessionId', '-p'],
        ['claude', 'resumeClaudeSessionId', 'bad\0id'],
        ['claude', 'resumeClaudeSessionId', 42],
        ['codex', 'resumeCodexThreadId', '--config=x'],
    ])('refuses a %s resume id the CLI would read as an option or cannot pass: %s=%j (specs/cli-plugin-dir-and-env-scrub R5-a)', async (agent, field, value) => {
        // It is placed right after `--resume` in the child's argv; an option there reaches Claude as its own flag.
        const spawnSession = vi.fn().mockResolvedValue({ type: 'success', sessionId: 'never' });
        const { ApiMachineClient } = await import('./apiMachine');
        const client = new ApiMachineClient('token', machineClient());
        client.setRPCHandlers(rpcHandlers({ spawnSession }));

        await expect(handlersFrom(client).get('machine-1:spawn-happy-session')?.({
            directory: '/tmp/project', agent, [field]: value,
        })).rejects.toThrow('Resume id');
        expect(spawnSession).not.toHaveBeenCalled();
    });

    it('accepts a Claude session id to resume', async () => {
        const spawnSession = vi.fn().mockResolvedValue({ type: 'success', sessionId: 'happy-forked' });
        const { ApiMachineClient } = await import('./apiMachine');
        const client = new ApiMachineClient('token', machineClient());
        client.setRPCHandlers(rpcHandlers({ spawnSession }));

        await handlersFrom(client).get('machine-1:spawn-happy-session')?.({
            directory: '/tmp/project', agent: 'claude', resumeClaudeSessionId: '11111111-2222-4333-8444-555555555555',
        });
        expect(spawnSession).toHaveBeenCalledWith(expect.objectContaining({ resumeClaudeSessionId: '11111111-2222-4333-8444-555555555555' }));
    });

    it('lists Codex rewind points from thread/read', async () => {
        codexClientMethods.readThread.mockResolvedValue({
            thread: {
                id: 'thread-source',
                turns: [{
                    id: 'turn-1',
                    startedAt: 10,
                    items: [
                        { id: 'user-1', type: 'userMessage', content: [{ type: 'text', text: 'hello' }] },
                    ],
                }],
            },
        });

        const { ApiMachineClient } = await import('./apiMachine');
        const client = new ApiMachineClient('token', machineClient());
        client.setRPCHandlers(rpcHandlers());

        const result = await handlersFrom(client).get('machine-1:codex-list-rewind-points')?.({
            directory: '/tmp/project',
            codexThreadId: 'thread-source',
        });

        expect(result).toEqual({
            type: 'success',
            points: [{ itemId: 'user-1', text: 'hello', timestamp: 10_000 }],
        });
        expect(codexClientMethods.readThread).toHaveBeenCalledWith({
            threadId: 'thread-source',
            includeTurns: true,
        });
    });

    it('duplicates a Codex thread by rolling back turns after the selected item', async () => {
        codexClientMethods.forkThread.mockResolvedValue({
            threadId: 'thread-forked',
            thread: {
                id: 'thread-forked',
                turns: [
                    { id: 'turn-1', items: [{ id: 'user-1', type: 'userMessage', content: [{ type: 'text', text: 'one' }] }] },
                    { id: 'turn-2', items: [{ id: 'user-2', type: 'userMessage', content: [{ type: 'text', text: 'two' }] }] },
                ],
            },
        });
        codexClientMethods.rollbackThread.mockResolvedValue({ thread: { id: 'thread-forked', turns: [] } });
        codexClientMethods.injectItems.mockResolvedValue({});

        const { ApiMachineClient } = await import('./apiMachine');
        const client = new ApiMachineClient('token', machineClient());
        client.setRPCHandlers(rpcHandlers());

        const result = await handlersFrom(client).get('machine-1:codex-duplicate-thread')?.({
            directory: '/tmp/project',
            codexThreadId: 'thread-source',
            cutAfterItemId: 'user-1',
        });

        expect(result).toEqual({ type: 'success', newCodexThreadId: 'thread-forked' });
        expect(codexClientMethods.rollbackThread).toHaveBeenCalledWith({
            threadId: 'thread-forked',
            numTurns: 2,
        });
        expect(codexClientMethods.injectItems).toHaveBeenCalledWith({
            threadId: 'thread-forked',
            items: [{
                type: 'message',
                role: 'user',
                content: [{ type: 'input_text', text: 'one' }],
            }],
        });
    });
});

it('binds protected one-shot generation to the encrypted customer method/scope/nonce and strips private output', async () => {
    const { ApiMachineClient } = await import('./apiMachine');
    const { createPiiOneShotRpc } = await import('@/daemon/piiOneShotRpc');
    const { bindRpcRequest, readBoundRpcResponse } = await import('@slopus/happy-wire');
    const { encodeBase64, decodeBase64, encrypt, decrypt } = await import('./encryption');
    const execute = vi.fn(async () => ({ ok: true as const, text: 'restored fixture', snapshot: 'private-only' }));
    const rpc = createPiiOneShotRpc({ admit: async (_scope, work) => work(), execute });
    const machine = machineClient(), client = new ApiMachineClient('token', machine);
    client.setRPCHandlers(rpcHandlers({ piiOneShot: rpc }));
    const manager = (client as any).rpcHandlerManager, method = 'pii:generate-text';
    const params = { projectId: 'protected', cwd: '/fixture', prompt: 'synthetic-only', runId: 'run1' };
    const invoke = async (value: unknown) => {
        const encrypted = await manager.handleRequest({ method: `machine-1:${method}`, params: encodeBase64(encrypt(machine.encryptionKey, 'legacy', value)) });
        return decrypt(machine.encryptionKey, 'legacy', decodeBase64(encrypted));
    };
    expect(await invoke(params)).toMatchObject({ code: 'RPC_UNBOUND_REQUEST' });
    expect(execute).not.toHaveBeenCalled();
    const nonce = Buffer.alloc(16, 47).toString('base64');
    const bound = bindRpcRequest({ method, scope: 'machine-1', params, issuedAt: Date.now(), nonce });
    const answer = await invoke(bound);
    expect(readBoundRpcResponse(answer, nonce)).toEqual({ ok: true, result: { ok: true, text: 'restored fixture' } });
    expect(JSON.stringify(answer)).not.toContain('private-only');
    expect(execute).toHaveBeenCalledOnce();
    await invoke(bound);
    expect(execute).toHaveBeenCalledOnce();
});

describe('standalone Windows machine admission', () => {
    it.each(['bash', 'start-server', 'browser-setup:launch', 'browser-viewer:start-bound', 'gui-display:ensure',
        'difficulty-routing:classify', 'ai-credential:rotation', 'autonomous-quality-gate:start',
        'codex-fork-thread', 'codex-thread-transfer', 'lesson-host-v1', 'ripgrep', 'difftastic', 'unreviewed-late-method'])
    ('refuses %s before its handler can spawn outside a session Job', async method => {
        const { ApiMachineClient } = await import('./apiMachine');
        const { encodeBase64, decodeBase64, encrypt, decrypt } = await import('./encryption');
        const machine = machineClient(); const client = new ApiMachineClient('token', machine);
        client.setWindowsStandaloneTrial(); client.setRPCHandlers(rpcHandlers());
        const manager = (client as any).rpcHandlerManager;
        const handler = vi.fn(async () => ({ unsafe: true })); manager.registerHandler(method, handler);
        const encrypted = await manager.handleRequest({ method: `machine-1:${method}`, params: encodeBase64(encrypt(machine.encryptionKey, 'legacy', {})) });
        expect(decrypt(machine.encryptionKey, 'legacy', decodeBase64(encrypted))).toMatchObject({ code: 'STANDALONE_WINDOWS_TRIAL_UNSUPPORTED' });
        expect(handler).not.toHaveBeenCalled();
    });
    // A protected folder receipt is accepted only under an organization-approved device key, so the trial must take
    // part in device enrollment. Those methods only read or store keys; capabilities must not launch cswap here.
    it('admits device enrollment and answers device-key capabilities without launching the credential runtime', async () => {
        const { ApiMachineClient } = await import('./apiMachine');
        const { encodeBase64, decodeBase64, encrypt, decrypt } = await import('./encryption');
        const keys = { signing: { publicKey: new Uint8Array(32).fill(1) }, recipient: { publicKey: new Uint8Array(32).fill(2), secretKey: new Uint8Array(32).fill(3) } } as any;
        const enrollment = { begin: vi.fn(async () => ({ transcript: 'fixture' })), approve: vi.fn(async () => {}), getStatus: vi.fn(async () => ({ state: 'none' })) } as any;
        const machine = machineClient(), client = new ApiMachineClient('token', machine, keys, enrollment);
        const capabilities = vi.fn(async () => ({ version: 1 }));
        client.setWindowsStandaloneTrial(); client.setRPCHandlers(rpcHandlers({ aiCredentialRuntime: { capabilities } }));
        const manager = (client as any).rpcHandlerManager;
        const call = async (method: string, params: unknown) => decrypt(machine.encryptionKey, 'legacy', decodeBase64(
            await manager.handleRequest({ method: `machine-1:${method}`, params: encodeBase64(encrypt(machine.encryptionKey, 'legacy', params)) })));
        expect(await call('ai-credential:capabilities', {})).toEqual({ version: 1, deviceKeyVersion: 1,
            deviceSigningPublicKey: Buffer.from(keys.signing.publicKey).toString('base64url'), recipientPublicKey: Buffer.from(keys.recipient.publicKey).toString('base64url') });
        expect(capabilities).not.toHaveBeenCalled();
        expect(await call('device:status', { companyId: 'company-1' })).toEqual({ state: 'none' });
        expect(await call('device:enroll', { companyId: 'company-1' })).toEqual({ transcript: 'fixture' });
        expect(enrollment.begin).toHaveBeenCalledOnce();
        expect(await call('device:use-as-shared', {})).toMatchObject({ code: 'STANDALONE_WINDOWS_TRIAL_UNSUPPORTED' });
    });
    it('answers protected one-shot capability false through encrypted RPC without admitting execution', async () => {
        const { ApiMachineClient } = await import('./apiMachine');
        const { encodeBase64, decodeBase64, encrypt, decrypt } = await import('./encryption');
        const machine = machineClient(), client = new ApiMachineClient('token', machine);
        client.setWindowsStandaloneTrial(); client.setRPCHandlers(rpcHandlers());
        const manager = (client as any).rpcHandlerManager;
        const encrypted = await manager.handleRequest({ method: 'machine-1:pii:one-shot-capabilities',
            params: encodeBase64(encrypt(machine.encryptionKey, 'legacy', { projectId: 'protected', cwd: '/fixture' })) });
        expect(decrypt(machine.encryptionKey, 'legacy', decodeBase64(encrypted))).toEqual({ piiOneShotV1: false });
    });
    it.each(['pii:generate-text', 'pii:cancel-text'])('admits %s to the runtime, which launches only through the native Job owner', async method => {
        const { ApiMachineClient } = await import('./apiMachine');
        const { encodeBase64, encrypt } = await import('./encryption');
        const machine = machineClient(), client = new ApiMachineClient('token', machine);
        client.setWindowsStandaloneTrial(); client.setRPCHandlers(rpcHandlers());
        const manager = (client as any).rpcHandlerManager;
        const handler = vi.fn(async () => ({ ok: false, code: 'unavailable' })); manager.registerHandler(method, handler);
        await manager.handleRequest({ method: `machine-1:${method}`, params: encodeBase64(encrypt(machine.encryptionKey, 'legacy', {})) });
        expect(handler).toHaveBeenCalledOnce();
    });
    // aplus-dev-studio#5176: the link-safe digest write must not be refused where writeFile is admitted.
    it('admits the link-safe workspace write, which spawns nothing', async () => {
        const { ApiMachineClient } = await import('./apiMachine');
        const { encodeBase64, decodeBase64, encrypt, decrypt } = await import('./encryption');
        const machine = machineClient(); const client = new ApiMachineClient('token', machine);
        client.setWindowsStandaloneTrial(); client.setRPCHandlers(rpcHandlers());
        const manager = (client as any).rpcHandlerManager;
        const handler = vi.fn(async () => ({ success: true })); manager.registerHandler('writeWorkspaceFile', handler);
        const encrypted = await manager.handleRequest({ method: 'machine-1:writeWorkspaceFile', params: encodeBase64(encrypt(machine.encryptionKey, 'legacy', {})) });
        expect(decrypt(machine.encryptionKey, 'legacy', decodeBase64(encrypted))).toEqual({ success: true });
        expect(handler).toHaveBeenCalledOnce();
    });
    it('keeps normal Codex session launch admitted through the native-owning spawn boundary', async () => {
        const { ApiMachineClient } = await import('./apiMachine');
        const { encodeBase64, decodeBase64, encrypt, decrypt } = await import('./encryption');
        const machine = machineClient(); const client = new ApiMachineClient('token', machine);
        const spawnSession = vi.fn(async () => ({ type: 'success', sessionId: 'owned-session' }));
        client.setWindowsStandaloneTrial(); client.setRPCHandlers(rpcHandlers({ spawnSession }));
        const encrypted = await (client as any).rpcHandlerManager.handleRequest({ method: 'machine-1:spawn-happy-session',
            params: encodeBase64(encrypt(machine.encryptionKey, 'legacy', { directory: '/tmp/project', agent: 'codex' })) });
        expect(decrypt(machine.encryptionKey, 'legacy', decodeBase64(encrypted))).toMatchObject({ type: 'success', sessionId: 'owned-session' });
        expect(spawnSession).toHaveBeenCalledOnce();
    });
});

it('connects ownership RPC and protection synchronization on the native-owned Windows runtime', async () => {
    const { ApiMachineClient } = await import('./apiMachine');
    const { encodeBase64, decodeBase64, encrypt, decrypt } = await import('./encryption');
    const machine = machineClient(), client = new ApiMachineClient('token', machine);
    const owned = { capabilities: vi.fn(async () => ({ ownedSpawnPrepareV1: false })),
        prepare: vi.fn(async () => ({ preparationId: 'signed-only' })), commit: vi.fn(), start: vi.fn(), status: vi.fn(), callerBinding: vi.fn() };
    const refresh = vi.fn(async () => ({ synced: true }));
    client.setWindowsStandaloneTrial();
    client.setRPCHandlers(rpcHandlers({ ownedSpawn: owned, refreshPiiProject: refresh }));
    const call = async (method: string) => decrypt(machine.encryptionKey, 'legacy', decodeBase64(await (client as any).rpcHandlerManager.handleRequest({
        method: `machine-1:${method}`, params: encodeBase64(encrypt(machine.encryptionKey, 'legacy', {})),
    })));
    expect(await call('owned-spawn-capabilities')).toEqual({ ownedSpawnPrepareV1: false });
    expect(await call('prepare-owned-spawn')).toEqual({ preparationId: 'signed-only' });
    expect(await call('pii:refresh-project')).toEqual({ synced: true });
    expect(owned.prepare).toHaveBeenCalledOnce();
    expect(refresh).toHaveBeenCalledOnce();
});

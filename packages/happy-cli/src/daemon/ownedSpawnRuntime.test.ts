import { chmod, mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import nacl from 'tweetnacl';
import { signOwnership, ownershipDigest, sessionCreateBodyHash, rotationSha256, sharedMachineRotationFixture, bindRpcRequest, readBoundRpcResponse } from '@slopus/happy-wire';
import type { Metadata, Machine } from '@/api/types';
import { PiiLaunchFence } from './piiLaunchFence';
import { createDaemonPiiOneShotRuntime } from './piiOneShotRuntime';
import { runPiiHostOneShot } from '../piiGateway/oneShot';
import { ApiMachineClient } from '../api/apiMachine';
import { encodeBase64, decodeBase64, encrypt, decrypt } from '../api/encryption';
import { createPortRegistry } from './portRegistry';
import { createAiCredentialRuntime, type AiCredentialRuntime } from './aiCredentialRuntime';
import * as fsPromises from 'node:fs/promises';
import { applyAppliedAiAuthSourceEnv, buildManagedSessionSpawnEnvironment, buildSpawnRequestEnvironment, pinProvenPersonal, protectedDefaultPersonalEligible, verifyAiAuthSelection } from './sessionEnv';
import type { TrackedSession } from './types';
import { createOwnedSpawnRuntime, createOwnedStartGuard, type OwnedSpawnRuntimeDependencies } from './ownedSpawnRuntime';
import { registerOwnedSpawnRpc } from './ownedSpawnRpc';
import { createOwnedSpawnJournal } from './ownedSpawnJournal';
const homes: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(homes.splice(0).map(home => rm(home, { recursive: true, force: true }))); });
async function fixture(piiMode?: 'host-masking', extras: Record<string, unknown> = {}) {
    const home = await mkdtemp(join(tmpdir(), 'owned-runtime-')); homes.push(home);
    const keys = nacl.sign.keyPair(), now = Date.now();
    const signed = { version: 1, issuer: 'https://studio.test', audience: 'https://happy.test', keyId: await rotationSha256(keys.publicKey), issuedAt: now, expiresAt: now + 60_000 };
    const spawn = { directory: '/project', agent: 'codex', ...extras };
    const scope = { intentId: 'intent', operationId: 'operation', creationRequestId: 'creation', ownershipPolicy: 'prefer-owned', subject: { issuer: signed.issuer, userId: 'person' },
        ...(piiMode ? { piiMode } : {}), companyId: null, projectId: piiMode ? 'project' : null, machineId: 'machine', machineAccountId: 'account', sessionAccountId: 'account', parentHubSessionId: null, spawnDigest: await ownershipDigest(spawn) };
    const intent = signOwnership({ ...signed, ...scope, type: 'saycode-session-ownership-intent' }, keys.secretKey);
    let raw: Record<string, unknown> | null = null, tracked: TrackedSession | undefined;
    let posts = 0, starts = 0, lose = false, current = true;
    const fetcher = vi.fn(async (url: string | URL | Request, options?: RequestInit) => {
        if (String(url).endsWith('/v1/account/profile')) return Response.json({ id: 'account' });
        if (String(url).includes('/v2/sessions')) {
            if (piiMode) expect(new Headers(options?.headers).get('X-Happy-Pii-Protection')).toBe('1');
            return Response.json({ sessions: raw ? [raw] : [], hasNext: false, nextCursor: null }); }
        expect(String(url)).toBe('https://happy.test/v1/sessions'); posts++;
        const body = JSON.parse(String(options?.body));
        raw = { ...(body.piiMode ? { piiMode: body.piiMode, piiProtection: body.piiMode !== 'none' } : {}), id: 'session', seq: 0, metadataVersion: 0, agentStateVersion: 0, metadata: body.metadata,
            agentState: body.executionProof || body.ownershipProof ? body.agentState ?? null : null, dataEncryptionKey: body.dataEncryptionKey ?? null };
        if (lose) throw new Error('lost ACK');
        const { ownershipProof, executionProof: _executionProof, ...create } = body;
        return Response.json({ session: raw, ...(ownershipProof ? { ownership: { sessionId: 'session', ownershipBindingId: 'binding', registrationState: 'pending', createDigest: await sessionCreateBodyHash(create) } } : {}) });
    }) as typeof fetch;
    const persist = vi.fn(async () => ({ status: 'committed' as const }));
    const build = (overrides: Partial<OwnedSpawnRuntimeDependencies> = {}) => createOwnedSpawnRuntime({ home, happyOrigin: signed.audience, env: { HAPPY_SESSION_OWNERSHIP_ENABLED: '1', HAPPY_SESSION_OWNERSHIP_ISSUER: signed.issuer,
        HAPPY_SESSION_OWNERSHIP_AUDIENCE: signed.audience, HAPPY_SESSION_OWNERSHIP_PUBLIC_KEYS: JSON.stringify({ [signed.keyId]: Buffer.from(keys.publicKey).toString('base64url') }) },
        registration: async () => { if (!current) throw new Error('identity-changed'); return { machineId: 'machine', epoch: 'registration', credentials: { token: 'synthetic-machine-bearer', encryption: { type: 'legacy', secret: new Uint8Array(32) } } }; },
        metadata: () => ({ path: spawn.directory, host: 'box', machineId: 'machine', flavor: spawn.agent }) as Metadata,
        rotation: async () => null, fetch: fetcher, persist,
        tracked: () => tracked, live: s => s.pid > 0,
        start: async (options, _launch, pii) => {
            if (piiMode) expect(pii).toEqual({ version: 1, mode: 'host-masking', projectId: 'project', sessionId: 'session', providerId: `${spawn.agent}:session`, agent: spawn.agent, directory: spawn.directory, stateRoot: join(home, 'pii-protection'), state: 'create' });
            else expect(pii).toBeUndefined();
            starts++; expect(options.reconnectEnvironment?.HAPPY_RECONNECT_SESSION_ID).toBe('session');
            expect(JSON.stringify(options)).not.toContain('signature'); expect(JSON.stringify(options)).not.toContain('synthetic-machine-bearer');
            tracked = { pid: 123, happySessionId: 'session', startedBy: 'daemon', directory: spawn.directory };
            return { type: 'success', sessionId: 'session' };
        }, ...overrides,
    });
    return { home, spawn, intent, build, persist, fetcher, sign: <T extends { type: string }>(body: T) => signOwnership(body, keys.secretKey),
        receipt: (p: {preparationId: string; sessionCreateBodyHash: string}, changes: Record<string, unknown> = {}) => signOwnership({ ...signed,
            type: 'saycode-session-ownership-receipt', requestId: 'creation', operationId: 'operation', creationRequestId: 'creation', ownershipPolicy: 'prefer-owned',
            preparationId: p.preparationId, sessionId: 'session', bindingId: 'binding', subject: scope.subject, createDigest: p.sessionCreateBodyHash,
            parentHubSessionId: null, spawnDigest: scope.spawnDigest, state: 'confirmed', ...changes }, keys.secretKey), setMode: (mode:string) => { raw!.piiMode=mode;raw!.piiProtection=mode!=='none' }, journal: createOwnedSpawnJournal(home), clearAgentState: () => { raw!.agentState = null }, counts: () => ({ posts, starts }), lose: () => { lose = true }, logout: () => { current = false },
        proof: (p: { sessionCreateBodyHash: string; sessionTagHash: string }) => signOwnership({ ...signed, ...scope, type: 'saycode-session-ownership',
            nonce: Buffer.alloc(32, 1).toString('base64url'), createBodyHash: p.sessionCreateBodyHash, tagHash: p.sessionTagHash }, keys.secretKey) };
}
it.skipIf(process.platform !== 'win32')('creates a private ownership journal on first use and refuses an existing inherited ACL', async () => {
    const first = await mkdtemp(join(tmpdir(), 'owned-first-'));
    const existing = await mkdtemp(join(tmpdir(), 'owned-existing-'));
    homes.push(first, existing);

    await expect(createOwnedSpawnJournal(first).list()).resolves.toEqual([]);
    await expect(createOwnedSpawnJournal(first).list()).resolves.toEqual([]);

    const inherited = join(existing, 'owned-spawns');
    await mkdir(inherited);
    await expect(createOwnedSpawnJournal(existing).list()).rejects.toThrow('ACL protection failed');
    await expect(readdir(inherited)).resolves.toEqual([]);
}, 30_000);

it('removes an incomplete machine journal write after a sync failure', async () => {
    const f = await fixture();
    await f.build().prepare({ spawn: f.spawn, intent: f.intent });
    const record = await f.journal.read('creation');
    if (!record) throw new Error('missing prepared ownership record');
    const directory = join(f.home, 'owned-spawns'), originalNames = await readdir(directory);
    const handle = await fsPromises.open(join(directory, originalNames[0]), 'r');
    await handle.close();
    const failingSync = vi.spyOn(Object.getPrototypeOf(handle), 'sync').mockRejectedValueOnce(new Error('test sync failure'));
    try {
        await expect(f.journal.write(record)).rejects.toThrow('test sync failure');
    } finally { failingSync.mockRestore(); }
    expect(await readdir(directory)).toEqual(originalNames);
    expect(await createOwnedSpawnJournal(f.home).read('creation')).toEqual(record);
});

it('derives resume state only from the confirmed journal and a fresh matching receipt after restart', async () => {
    const f = await fixture('host-masking'), first = f.build();
    const prepared = await first.prepare({ spawn: f.spawn, intent: f.intent });
    await first.commit({ creationRequestId: 'creation', preparationId: prepared.preparationId, ownershipProof: f.proof(prepared) });
    await first.start({ creationRequestId: 'creation', preparationId: prepared.preparationId, sessionId: 'session', confirmedReceipt: f.receipt(prepared) });
    const resumed = await f.build().preparePiiResume('session', f.receipt(prepared));
    expect(resumed).toMatchObject({ personalSelected: false, launch: { state: 'resume', providerId: 'codex:session', sessionId: 'session', projectId: 'project', directory: '/project' } });
    expect(JSON.stringify(resumed)).not.toContain('signature');
    expect(f.counts()).toEqual({ posts: 1, starts: 1 });
});
it.skipIf(!process.env.HAPPY_PII_CLAUDE_BINARY)('runs an ephemeral native one-shot only after the actual signed journal, fresh receipt and folder fence agree', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'owned-one-shot-')); homes.push(directory);
    const f = await fixture('host-masking', { directory, agent: 'claude' }), owned = f.build();
    const prepared = await owned.prepare({ spawn: f.spawn, intent: f.intent });
    await owned.commit({ creationRequestId: 'creation', preparationId: prepared.preparationId, ownershipProof: f.proof(prepared) });
    await owned.start({ creationRequestId: 'creation', preparationId: prepared.preparationId, sessionId: 'session', confirmedReceipt: f.receipt(prepared) });
    const fence = new PiiLaunchFence(join(directory, 'fence'));
    await fence.record({ projectId: 'project', directory, piiMode: 'host-masking', changeId: '1', sessionIds: ['session'] });
    const synchronize = vi.fn(async () => {}); fence.setSynchronizer(synchronize);
    const seen: string[] = [];
    const upstream = createServer(async (req, res) => {
        let raw = ''; for await (const chunk of req) raw += chunk; seen.push(raw);
        const body = JSON.parse(raw), alias = JSON.stringify(body.messages).match(/⟦EMAIL_\d+⟧/)?.[0];
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const event of [
            { type: 'message_start', message: { id: 'msg_fixture', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } },
            { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
            { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: alias ?? 'fixture-no-alias' } },
            { type: 'content_block_stop', index: 0 },
            { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
            { type: 'message_stop' },
        ]) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
        res.end();
    });
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
    const home = join(directory, 'home'), config = join(directory, 'config'); await mkdir(home); await mkdir(config);
    const selected = { ANTHROPIC_API_KEY: 'synthetic-fixture-only' };
    const runtime = createDaemonPiiOneShotRuntime({ platform: 'linux', ready: () => true,
        environment: { HOME: home, CLAUDE_CONFIG_DIR: config, PATH: process.env.PATH }, fence, resolve: owned.preparePiiResume,
        credentials: { sessionEnvironment: async () => selected, launchSession: async (_selected, work) => work() },
        execute: input => runPiiHostOneShot({ ...input, timeoutMs: 15_000,
            executablePath: process.env.HAPPY_PII_CLAUDE_BINARY,
            upstream: `http://127.0.0.1:${(upstream.address() as { port: number }).port}` }),
    });
    try {
        const scope = { projectId: 'project', cwd: directory, sessionId: 'session', confirmedReceipt: f.receipt(prepared) };
        const request = { ...scope, runId: 'native1', prompt: 'Repeat owned-pii@example.com', model: 'claude-sonnet-4-6', timeoutSeconds: 20 };
        expect(await runtime.capabilities(scope)).toEqual({ piiOneShotV1: true });
        expect(await runtime.generate({ ...request, confirmedReceipt: { ...scope.confirmedReceipt, signature: 'invalid' } })).toEqual({ ok: false, code: 'unavailable' });
        expect(seen).toEqual([]);
        const machine = { id: 'machine', encryptionKey: new Uint8Array(32), encryptionVariant: 'legacy' as const };
        const client = new ApiMachineClient('synthetic-machine-token', machine as Machine);
        client.setRPCHandlers({ piiOneShot: runtime, spawnSession: vi.fn(), stopSession: vi.fn(), requestShutdown: vi.fn(),
            portRegistry: createPortRegistry({ filePath: join(directory, 'ports.json') }), aiCredentialRuntime: {} as AiCredentialRuntime });
        const manager = (client as unknown as { rpcHandlerManager: { handleRequest(raw: unknown): Promise<string> } }).rpcHandlerManager;
        const nonce = Buffer.alloc(16, 91).toString('base64');
        const bound = bindRpcRequest({ method: 'pii:generate-text', scope: 'machine', issuedAt: Date.now(), nonce, params: request });
        const sealed = { method: 'machine:pii:generate-text', params: encodeBase64(encrypt(machine.encryptionKey, 'legacy', bound)) };
        const response = decrypt(machine.encryptionKey, 'legacy', decodeBase64(await manager.handleRequest(sealed)));
        expect(readBoundRpcResponse(response, nonce)).toEqual({ ok: true, result: { ok: true, text: 'owned-pii@example.com' } });
        expect(seen.length).toBeGreaterThan(0);
        expect(seen.join('')).not.toContain('owned-pii@example.com');
        expect(seen.join('')).toMatch(/⟦EMAIL_\d+⟧/);
        expect(runtime.activeCount()).toBe(0);
        const forwarded = seen.length;
        await manager.handleRequest(sealed); expect(seen).toHaveLength(forwarded);
        expect((await readdir(config, { recursive: true })).filter(name => name.endsWith('.jsonl'))).toEqual([]);
        expect(f.counts()).toEqual({ posts: 1, starts: 1 });
        expect(synchronize).toHaveBeenCalled();
    } finally {
        await runtime.close();
        await new Promise<void>(resolve => { upstream.close(() => resolve()); upstream.closeAllConnections(); });
    }
}, 30_000);
it('rejects a receipt that expires while reading the current protected session', async () => {
    const f = await fixture('host-masking'), runtime = f.build();
    const prepared = await runtime.prepare({ spawn: f.spawn, intent: f.intent });
    await runtime.commit({ creationRequestId: 'creation', preparationId: prepared.preparationId, ownershipProof: f.proof(prepared) });
    const receipt = f.receipt(prepared);
    await runtime.start({ creationRequestId: 'creation', preparationId: prepared.preparationId, sessionId: 'session', confirmedReceipt: receipt });
    const fetcher = vi.mocked(f.fetcher), implementation = fetcher.getMockImplementation()!;
    fetcher.mockImplementation(async (...args) => {
        const response = await implementation(...args);
        if (String(args[0]).includes('/v2/sessions')) vi.spyOn(Date, 'now').mockReturnValue(receipt.expiresAt);
        return response;
    });
    await expect(f.build().preparePiiResume('session', receipt)).rejects.toThrow('pii-resume-unavailable');
    expect(f.counts()).toEqual({ posts: 1, starts: 1 });
});
it.each(['missing', 'expired', 'binding', 'subject', 'mode', 'journal', 'identity'])('refuses protected resume %s without creating or starting a provider', async reason => {
    const f = await fixture('host-masking'), runtime = f.build();
    const prepared = await runtime.prepare({ spawn: f.spawn, intent: f.intent });
    await runtime.commit({ creationRequestId: 'creation', preparationId: prepared.preparationId, ownershipProof: f.proof(prepared) });
    await runtime.start({ creationRequestId: 'creation', preparationId: prepared.preparationId, sessionId: 'session', confirmedReceipt: f.receipt(prepared) });
    if (reason === 'mode') f.setMode('none');
    if (reason === 'identity') f.logout();
    if (reason === 'journal') { const record = (await f.journal.read('creation'))!; record.spawn.directory = '/another'; await f.journal.write(record); }
    const changes = reason === 'expired' ? { issuedAt: Date.now() - 120000, expiresAt: Date.now() - 60000 }
        : reason === 'binding' ? { bindingId: 'another-binding' } : reason === 'subject' ? { subject: { issuer: 'https://studio.test', userId: 'another' } } : {};
    await expect(f.build().preparePiiResume('session', reason === 'missing' ? undefined : f.receipt(prepared, changes))).rejects.toThrow();
    expect(f.counts()).toEqual({ posts: 1, starts: 1 });
});
it('does not turn a receipt for an unknown session into authority or advertise the private resolver', async () => {
    const f = await fixture(), runtime = f.build(), methods: string[] = [];
    expect(await runtime.preparePiiResume('unknown')).toBeUndefined();
    await expect(runtime.preparePiiResume('unknown', {})).rejects.toThrow();
    registerOwnedSpawnRpc(name => { methods.push(name); }, runtime);
    expect(methods).not.toContain('preparePiiResume');
});
it('transports the signed snapshot through encrypted machine RPC and answers a mock main nonce verifier from live launch state', async () => {
    const f = await fixture(), runtime = f.build(), handlers = new Map<string, (raw: unknown) => Promise<any>>();
    registerOwnedSpawnRpc((name, handler) => handlers.set(name, handler), runtime);
    const rpc = (name: string, body: unknown) => handlers.get(name)!(body);
    expect(await rpc('owned-spawn-capabilities', { spawn: f.spawn })).toEqual({ ownedSpawnPrepareV1: true });
    const p = await rpc('prepare-owned-spawn', { intent: f.intent, spawn: f.spawn });
    const c = await rpc('commit-owned-spawn', { creationRequestId: 'creation', preparationId: p.preparationId, ownershipProof: f.proof(p) });
    expect(c).toMatchObject({ sessionId: 'session', ownershipOutcome: 'pending' });
    const s = await rpc('start-owned-spawn', { creationRequestId: 'creation', preparationId: p.preparationId, sessionId: 'session' });
    expect(s.state).toBe('started'); expect(f.persist).toHaveBeenCalledOnce();
    const nonce = 'main-verifier-nonce';
    const reply = await rpc('agent-caller-binding', { sessionId: 'session', nonce });
    expect(reply.nonce).toBe(nonce); expect(reply.caller).toMatchObject({ sessionId: 'session', machineId: 'machine', happyAccountId: 'account', scope: '/project', depth: 0 });
    const restarted = f.build();
    const fresh = await restarted.callerBinding({ sessionId: 'session', nonce }) as typeof reply;
    expect(fresh.caller.callerBindingId).not.toBe(reply.caller.callerBindingId);
    expect(f.counts()).toEqual({ posts: 1, starts: 1 });
});
it('rejects forged signatures and local registration changes without a POST', async () => {
    const f = await fixture(), runtime = f.build();
    await expect(runtime.prepare({ spawn: f.spawn, intent: { ...f.intent, signature: Buffer.alloc(64).toString('base64url') } })).rejects.toThrow();
    const p = await runtime.prepare({ spawn: f.spawn, intent: f.intent }); f.logout();
    await expect(runtime.commit({ creationRequestId: 'creation', preparationId: p.preparationId, ownershipProof: f.proof(p) })).rejects.toThrow();
    expect(f.counts().posts).toBe(0);
});
it('recovers exact encrypted create after lost response and restart, starts pending without a second POST', async () => {
    const f = await fixture(), runtime = f.build();
    const p = await runtime.prepare({ spawn: f.spawn, intent: f.intent }); f.lose();
    await runtime.commit({ creationRequestId: 'creation', preparationId: p.preparationId, ownershipProof: f.proof(p) });
    const next = f.build();
    expect(await next.status({ creationRequestId: 'creation' })).toMatchObject({ state: 'created', sessionId: 'session', ownershipOutcome: 'pending' });
    await next.start({ creationRequestId: 'creation', preparationId: p.preparationId, sessionId: 'session' });
    expect(f.counts()).toEqual({ posts: 1, starts: 1 });
});

it('recovers an unsigned creation with null server agentState after a lost response and daemon restart without duplicating it', async () => {
    const f = await fixture(), runtime = f.build();
    const p = await runtime.prepare({ spawn: f.spawn, intent: f.intent }); f.lose();
    const request = { creationRequestId: 'creation', preparationId: p.preparationId, unprovenReason: 'ownership-timeout' };
    expect(await runtime.commit(request)).toMatchObject({ state: 'committing' });
    const next = f.build();
    expect(await next.status({ creationRequestId: 'creation' })).toMatchObject({ state: 'created', sessionId: 'session', ownershipOutcome: 'unproven' });
    expect(await next.commit(request)).toMatchObject({ sessionId: 'session' });
    const start = { creationRequestId: 'creation', preparationId: p.preparationId, sessionId: 'session' };
    expect(await next.start(start)).toMatchObject({ state: 'started', sessionId: 'session' });
    await next.start(start);
    expect(f.persist).toHaveBeenCalledWith(expect.objectContaining({ id: 'session', agentState: null }));
    expect(f.counts()).toEqual({ posts: 1, starts: 1 });
});

it.each(['execution', 'ownership'])('keeps agentState bound during %s proof recovery', async kind => {
    if (kind === 'execution') vi.spyOn(Date, 'now').mockReturnValue(sharedMachineRotationFixture.executionProof.ticket.body.issuedAt);
    const f = await fixture(), runtime = f.build();
    const p = await runtime.prepare({ spawn: f.spawn, intent: f.intent });
    if (kind === 'execution') {
        // Seed the durable execution-proof snapshot normally supplied by the rotation port.
        const record = (await f.journal.read('creation'))!;
        record.snapshot!.executionProof = sharedMachineRotationFixture.executionProof as NonNullable<typeof record.snapshot>['executionProof'];
        await f.journal.write(record);
    }
    f.lose();
    await runtime.commit({ creationRequestId: 'creation', preparationId: p.preparationId,
        ...(kind === 'execution' ? { unprovenReason: 'ownership-timeout' } : { ownershipProof: f.proof(p) }) });
    f.clearAgentState();
    const next = f.build();
    expect(await next.status({ creationRequestId: 'creation' })).toMatchObject({ state: 'committing' });
    expect(f.counts()).toEqual({ posts: 1, starts: 0 });
});

it.each([
    { type: 'error', code: 'daemon-restarting', errorMessage: 'retry later' },
    { type: 'requestToApproveDirectoryCreation', directory: '/project' },
    { type: 'error', errorMessage: 'validation failed' },
] as const)('classifies only pre-dispatch refusals ($type)', async result => {
    const guard = createOwnedStartGuard(), options = { directory: '/project', agent: 'codex' as const };
    await expect(guard.start(options, async () => result)).rejects.toThrow('owned-start-refused');
    expect(await guard.start(options, async () => { guard.submitted(options); expect(guard.wasSubmitted(options)).toBe(true); return result; })).toBe(result);
    expect(guard.wasSubmitted(options)).toBe(false);
    await expect(guard.start(options, async () => { throw new Error('uncertain'); })).rejects.toThrow('uncertain');
});

it('includes the verified intent mode in the durable creation body and digest', async () => {
 const f=await fixture('host-masking'),runtime=f.build();
 const prepared=await runtime.prepare({intent:f.intent,spawn:f.spawn});
 const stored=await f.journal.read('creation');
 expect(stored?.snapshot?.body.piiMode).toBe('host-masking');
 expect(prepared.sessionCreateBodyHash).toBe(await sessionCreateBodyHash(stored!.snapshot!.body));
 expect(f.counts().posts).toBe(0);
});

it('refuses a stored protected mode that differs from the signed creation during recovery', async () => {
 const f=await fixture(),runtime=f.build();
 const p=await runtime.prepare({intent:f.intent,spawn:f.spawn});f.lose();
 await runtime.commit({creationRequestId:'creation',preparationId:p.preparationId,ownershipProof:f.proof(p)});
 f.setMode('host-masking');
 await runtime.status({creationRequestId:'creation'}).catch(()=>undefined);
 await expect(runtime.start({creationRequestId:'creation',preparationId:p.preparationId,sessionId:'session'})).rejects.toThrow();
 expect(f.counts().starts).toBe(0);expect(f.persist).not.toHaveBeenCalled();
});

it('recovers the signed host-masking mode with protected visibility and waits for confirmation', async () => {
 const f=await fixture('host-masking'),runtime=f.build();
 const p=await runtime.prepare({intent:f.intent,spawn:f.spawn});
 expect(await runtime.commit({creationRequestId:'creation',preparationId:p.preparationId,ownershipProof:f.proof(p)})).toMatchObject({state:'created'});
 const next=f.build();
 expect(await next.status({creationRequestId:'creation'})).toMatchObject({state:'created',sessionId:'session'});
 await expect(next.start({creationRequestId:'creation',preparationId:p.preparationId,sessionId:'session'})).rejects.toThrow('ownership-required');
 expect(f.counts()).toEqual({posts:1,starts:0});
});

it('hands a protected descriptor only to the confirmed authoritative start callback', async () => {
    const f = await fixture('host-masking'), runtime = f.build();
    const prepared = await runtime.prepare({ intent: f.intent, spawn: f.spawn });
    await runtime.commit({ creationRequestId: 'creation', preparationId: prepared.preparationId, ownershipProof: f.proof(prepared) });
    await runtime.start({ creationRequestId: 'creation', preparationId: prepared.preparationId, sessionId: 'session', confirmedReceipt: f.receipt(prepared) });
    expect(f.counts()).toEqual({ posts: 1, starts: 1 });
});

it('preserves requester metadata and explicit personal auth in the signed journal and resumed launch', async () => {
    const f = await fixture('host-masking', { createdByAccountId: 'person', createdByDisplayName: 'Person', sessionSource: 'user', aiAuthSelection: { kind: 'machine-personal' } }), runtime = f.build();
    const prepared = await runtime.prepare({ spawn: f.spawn, intent: f.intent });
    await runtime.commit({ creationRequestId: 'creation', preparationId: prepared.preparationId, ownershipProof: f.proof(prepared) });
    await runtime.start({ creationRequestId: 'creation', preparationId: prepared.preparationId, sessionId: 'session', confirmedReceipt: f.receipt(prepared) });
    expect((await f.journal.read('creation'))?.spawn).toEqual(f.spawn);
    expect(await f.build().preparePiiResume('session', f.receipt(prepared))).toMatchObject({ personalSelected: true, authSelection: 'machine-personal' });
});
it('does not advertise grant-bearing or unknown credential selections for durable owned preparation', async () => {
    for (const aiAuthSelection of [{ kind: 'claude-setup-token', bindingGrant: 'opaque.not-persistable' }, { kind: 'machine-personal', accessToken: 'must-not-be-journaled' }]) {
        const f = await fixture(undefined, { aiAuthSelection }), runtime = f.build();
        expect(await runtime.capabilities({ spawn: f.spawn })).toEqual({ ownedSpawnPrepareV1: false });
        await expect(runtime.prepare({ spawn: f.spawn, intent: f.intent })).rejects.toThrow();
        expect(await f.journal.list()).toEqual([]);
    }
});

it('derives a protected full fork from the parent journal rather than caller native ids', async () => {
    const f=await fixture('host-masking'), native='11111111-1111-4111-8111-111111111111';
    const parent=f.build({metadata:()=>({path:'/project',host:'box',machineId:'machine',flavor:'codex',codexThreadId:native}) as Metadata});
    const p=await parent.prepare({spawn:f.spawn,intent:f.intent});
    await parent.commit({creationRequestId:'creation',preparationId:p.preparationId,ownershipProof:f.proof(p)});
    await parent.start({creationRequestId:'creation',preparationId:p.preparationId,sessionId:'session',confirmedReceipt:f.receipt(p)});
    const parentRaw=((await (await f.fetcher('https://happy.test/v2/sessions',{headers:{'X-Happy-Pii-Protection':'1'}})).json()) as {sessions:Record<string,unknown>[]}).sessions[0];
    const spawn={...f.spawn,fork:{kind:'copy'}}, {signature:_sig,...parentIntent}=f.intent;
    const intent=f.sign({...parentIntent,intentId:'fork-intent',operationId:'fork-operation',creationRequestId:'fork-creation',parentHubSessionId:'session',spawnDigest:await ownershipDigest(spawn)});
    let childRaw: Record<string,unknown>|undefined, childTracked:TrackedSession|undefined;
    const start=vi.fn<OwnedSpawnRuntimeDependencies['start']>(async()=>{childTracked={pid:124,happySessionId:'child',startedBy:'daemon',directory:'/project'};return {type:'success',sessionId:'child'}});
    const runtime=f.build({start,tracked:id=>id==='child'?childTracked:undefined,fetch:async(url,options)=>{
        if(String(url).endsWith('/v1/account/profile'))return Response.json({id:'account'});
        if(String(url).includes('/v2/sessions'))return Response.json({sessions:[parentRaw,...(childRaw?[childRaw]:[])],hasNext:false,nextCursor:null});
        const {ownershipProof,...body}=JSON.parse(String(options?.body));
        childRaw={...parentRaw,...body,id:'child'};
        return Response.json({session:childRaw,ownership:{sessionId:'child',ownershipBindingId:'child-binding',registrationState:'pending',createDigest:await sessionCreateBodyHash(body)}});
    }});
    await expect(runtime.prepare({spawn:{...spawn,fork:{kind:'copy',sourceNativeId:native}},intent})).rejects.toThrow();
    const prepared=await runtime.prepare({spawn,intent});
    const {signature:_is,...intentBody}=intent;
    const proof=f.sign({...intentBody,type:'saycode-session-ownership',nonce:Buffer.alloc(32,2).toString('base64url'),createBodyHash:prepared.sessionCreateBodyHash,tagHash:prepared.sessionTagHash});
    await runtime.commit({creationRequestId:'fork-creation',preparationId:prepared.preparationId,ownershipProof:proof});
    const {signature:_rs,...receipt}=f.receipt(prepared,{requestId:'fork-creation',operationId:'fork-operation',creationRequestId:'fork-creation',sessionId:'child',bindingId:'child-binding',parentHubSessionId:'session',spawnDigest:intent.spawnDigest});
    await runtime.start({creationRequestId:'fork-creation',preparationId:prepared.preparationId,sessionId:'child',confirmedReceipt:f.sign(receipt)});
    expect(start).toHaveBeenCalledOnce();
    expect(start.mock.calls[0][2]).toMatchObject({sessionId:'child',providerId:'codex:child',state:'fork',fork:{sourceSessionId:'session',sourceProviderId:'codex:session',sourceNativeId:native}});
    expect(start.mock.calls[0][0]).not.toHaveProperty('resumeCodexThreadId');
});

/** Signed owned creation → the regular spawn's credential steps → confirmed journal → personal one-shot, all real except the provider. */
/** Real runtime on real files of a synthetic home; any external command (cswap) fails the test instead of touching real accounts. */
function syntheticCredentialRuntime(home: string) {
    return createAiCredentialRuntime({ homeDir: home, now: Date.now, env: { HOME: home }, platform: 'linux',
        execFile: async command => { throw new Error(`unexpected external command in synthetic test: ${command}`); },
        readFile: path => fsPromises.readFile(path, 'utf8'), readdir: path => fsPromises.readdir(path),
        writeFile: async (path, content, options) => { await fsPromises.writeFile(path, content, options); },
        mkdir: fsPromises.mkdir, rename: fsPromises.rename, chmod: fsPromises.chmod, rm: fsPromises.rm,
        makeTempDir: () => fsPromises.mkdtemp(join(home, 'tmp-')), lockCredentialFile: (_path, work) => work(),
        supervisor: { enable: async () => {}, stop: async () => {}, status: () => ({ state: 'stopped', lastErrorKind: null }) } as never });
}
async function personalReachability(native: boolean, variant: 'explicit' | 'default' = 'explicit') {
    const directory = await mkdtemp(join(tmpdir(), 'owned-personal-')); homes.push(directory);
    const home = join(directory, 'home'); await mkdir(join(home, '.claude'), { recursive: true });
    const token = 'sk-ant-oat01-synthetic-personal-login';
    await writeFile(join(home, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: token, refreshToken: 'never-read',
        expiresAt: Date.now() + 3_600_000, scopes: ['user:inference', 'user:profile'] } }), { mode: 0o600 });
    await chmod(join(home, '.claude', '.credentials.json'), 0o600);
    await writeFile(join(home, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'person@example.com', organizationUuid: 'personal-org' } }), { mode: 0o600 });
    const credentials = syntheticCredentialRuntime(home);
    const spawned: Record<string, string>[] = [];
    const f = await fixture('host-masking', { directory, agent: 'claude', ...(variant === 'explicit' ? { aiAuthSelection: { kind: 'machine-personal' } } : {}) });
    const owned = f.build({ start: async (options, _launch, pii) => {
        // The same steps run.ts takes for a new spawn: runtime resolution, request env stripping, final verification, launch lock.
        const managed = await credentials.sessionEnvironment('claude', options.aiAuthSelection);
        // Producer shapes: an explicit selection with request/inherited credentials, or the app's unselected default without any.
        const env = applyAppliedAiAuthSourceEnv(buildManagedSessionSpawnEnvironment(variant === 'explicit' ? { ANTHROPIC_API_KEY: 'inherited-daemon-key', PATH: '/bin' } : { PATH: '/bin' },
            buildSpawnRequestEnvironment({}, variant === 'explicit' ? { ANTHROPIC_API_KEY: 'project-key', ANTHROPIC_CUSTOM_HEADERS: 'x-canary: 1' } : {}), managed));
        if (protectedDefaultPersonalEligible({ protectedLaunch: !!pii, selection: options.aiAuthSelection, agent: options.agent, managed, env })) {
            const proof = await credentials.proveDefaultPersonal(managed);
            if (proof) Object.assign(env, pinProvenPersonal({}, proof));
        }
        // The producer's request env is not part of the signed spawn here; the one-shot never sees it.
        if (verifyAiAuthSelection(options.aiAuthSelection, env).rejection) return { type: 'error', errorMessage: 'selection refused' };
        await credentials.launchSession(managed, async () => { spawned.push(env); });
        return { type: 'success', sessionId: 'session' };
    }, tracked: () => spawned.length ? { pid: 123, happySessionId: 'session', startedBy: 'daemon', directory } as TrackedSession : undefined });
    const prepared = await owned.prepare({ spawn: f.spawn, intent: f.intent });
    await owned.commit({ creationRequestId: 'creation', preparationId: prepared.preparationId, ownershipProof: f.proof(prepared) });
    await owned.start({ creationRequestId: 'creation', preparationId: prepared.preparationId, sessionId: 'session', confirmedReceipt: f.receipt(prepared) });
    expect(spawned).toHaveLength(1);
    if (variant === 'explicit') {
        expect(spawned[0]).toMatchObject({ CLAUDE_CODE_OAUTH_TOKEN: token, HAPPY_AI_AUTH_SOURCE: 'personal-subscription' });
        expect(spawned[0].ANTHROPIC_API_KEY).toBeUndefined(); expect(spawned[0].ANTHROPIC_CUSTOM_HEADERS).toBeUndefined();
    } else {
        // The protected default launch pins the private proof for the trusted wrapper (gateway custody in runClaude).
        expect(spawned[0]).toMatchObject({ CLAUDE_CODE_OAUTH_TOKEN: token, HAPPY_AI_AUTH_SOURCE: 'personal-subscription' });
    }
    expect((await f.journal.read('creation'))?.state).toBe('started');
    const fence = new PiiLaunchFence(join(directory, 'fence'));
    await fence.record({ projectId: 'project', directory, piiMode: 'host-masking', changeId: '1', sessionIds: ['session'] });
    fence.setSynchronizer(async () => {});
    const seen: Array<{ authorization?: string; body: string }> = [];
    const upstream = createServer(async (req, res) => {
        let raw = ''; for await (const chunk of req) raw += chunk; seen.push({ authorization: req.headers.authorization, body: raw });
        // The native CLI also sends the OAuth account's email (masked too); echo the alias of the prompt's address.
        const body = JSON.parse(raw), alias = JSON.stringify(body.messages).match(/Repeat (⟦EMAIL_\d+⟧)/)?.[1];
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const event of [
            { type: 'message_start', message: { id: 'msg_fixture', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } },
            { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
            { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: alias ?? 'fixture-no-alias' } },
            { type: 'content_block_stop', index: 0 },
            { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
            { type: 'message_stop' },
        ]) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
        res.end();
    });
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
    const route = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
    let executed: { selectedOAuth?: unknown; environment: NodeJS.ProcessEnv } | undefined;
    const oneShotCredentials = { sessionEnvironment: (agent: 'claude', selection?: { kind: 'org-bundle' | 'machine-personal' }) => credentials.sessionEnvironment(agent, selection),
        launchSession: credentials.launchSession, personalCredential: (environment: Record<string, string>) => credentials.personalCredential(environment),
        recheckPersonal: (environment: Record<string, string>) => credentials.recheckPersonal(environment),
        proveDefaultPersonal: (environment: Record<string, string>) => credentials.proveDefaultPersonal(environment) };
    // An unselected default session spends the daemon's own credential when the daemon carries one; then it is not personal.
    const daemonEnvironment = variant === 'explicit' ? { HOME: home, PATH: process.env.PATH, ANTHROPIC_API_KEY: 'inherited-daemon-key' } : { HOME: home, PATH: process.env.PATH };
    const runtime = createDaemonPiiOneShotRuntime({ platform: 'linux', ready: () => true, policyMode: () => 'owner-choice',
        environment: daemonEnvironment, fence, resolve: owned.preparePiiResume, credentials: oneShotCredentials,
        execute: async input => {
            executed = { selectedOAuth: input.selectedOAuth, environment: input.environment };
            if (!native) { await input.beforeModelRequest!(); return { ok: true, text: 'owned-pii@example.com' }; }
            return runPiiHostOneShot({ ...input, timeoutMs: 15_000, executablePath: process.env.HAPPY_PII_CLAUDE_BINARY, upstream: route });
        },
    });
    try {
        const scope = { projectId: 'project', cwd: directory, sessionId: 'session', confirmedReceipt: f.receipt(prepared) };
        expect(await runtime.capabilities(scope)).toEqual({ piiOneShotV1: true });
        expect(await runtime.generate({ ...scope, runId: 'personal1', prompt: 'Repeat owned-pii@example.com', model: 'claude-sonnet-4-6', timeoutSeconds: 20 }))
            .toEqual({ ok: true, text: 'owned-pii@example.com' });
        expect(executed?.selectedOAuth).toMatchObject({ accessToken: token });
        expect(JSON.stringify(executed?.environment)).not.toContain(token);
        expect(JSON.stringify(executed?.environment)).not.toContain('inherited-daemon-key');
        if (native) {
            expect(seen.length).toBeGreaterThan(0);
            expect(seen.every(request => request.authorization === 'Bearer ' + token)).toBe(true); // placeholder replaced in gateway custody
            expect(seen.map(request => request.body).join('')).not.toContain('owned-pii@example.com');
            expect(seen.map(request => request.body).join('')).not.toContain('person@example.com');
        }
        // A login swapped on disk after launch is refused before the next model request.
        await writeFile(join(home, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'sk-ant-oat01-other-account',
            expiresAt: Date.now() + 3_600_000, scopes: ['user:inference', 'user:profile'] } }), { mode: 0o600 });
        const swapped = createDaemonPiiOneShotRuntime({ platform: 'linux', ready: () => true, policyMode: () => 'owner-choice', environment: { HOME: home }, fence, resolve: owned.preparePiiResume,
            credentials: oneShotCredentials,
            execute: async input => { await writeFile(join(home, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'sk-ant-oat01-third',
                expiresAt: Date.now() + 3_600_000, scopes: ['user:inference', 'user:profile'] } }), { mode: 0o600 }); await input.beforeModelRequest!(); return { ok: true, text: 'must-not-return' }; } });
        expect((await swapped.generate({ ...scope, runId: 'personal2', prompt: 'x', model: 'claude-sonnet-4-6', timeoutSeconds: 20 })).ok).toBe(false);
        await swapped.close();
    } finally {
        await runtime.close();
        await new Promise<void>(resolve => { upstream.close(() => resolve()); upstream.closeAllConnections(); });
    }
}
it('reaches a personal one-shot only through the regular spawn proof, a confirmed journal and the runtime custody', () => personalReachability(false), 30_000);
it.skipIf(!process.env.HAPPY_PII_CLAUDE_BINARY)('runs the personal one-shot on the official native CLI with the token only in gateway custody', () => personalReachability(true), 30_000);
it('reaches a default (unselected) personal one-shot through a protected launch pinned by the private proof', () => personalReachability(false, 'default'), 30_000);
it.skipIf(!process.env.HAPPY_PII_CLAUDE_BINARY)('runs the default personal one-shot on the official native CLI with the token only in gateway custody', () => personalReachability(true, 'default'), 30_000);
it('refuses a default one-shot whose signed spawn carried project credentials, since the session spends those', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'owned-default-env-')); homes.push(directory);
    const f = await fixture('host-masking', { directory, agent: 'claude', environmentVariables: { ANTHROPIC_API_KEY: 'project-key', ANTHROPIC_BASE_URL: 'https://proxy.invalid' } }), owned = f.build();
    const prepared = await owned.prepare({ spawn: f.spawn, intent: f.intent });
    await owned.commit({ creationRequestId: 'creation', preparationId: prepared.preparationId, ownershipProof: f.proof(prepared) });
    await owned.start({ creationRequestId: 'creation', preparationId: prepared.preparationId, sessionId: 'session', confirmedReceipt: f.receipt(prepared) });
    expect(await owned.preparePiiResume('session', f.receipt(prepared))).toMatchObject({ oneShotPolicyCompatible: false });
});

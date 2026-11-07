import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import nacl from 'tweetnacl';
import { signOwnership, ownershipDigest, sessionCreateBodyHash, rotationSha256, sharedMachineRotationFixture } from '@slopus/happy-wire';
import type { Metadata } from '@/api/types';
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
        metadata: () => ({ path: '/project', host: 'box', machineId: 'machine', flavor: 'codex' }) as Metadata,
        rotation: async () => null, fetch: fetcher, persist,
        tracked: () => tracked, live: s => s.pid > 0,
        start: async (options, _launch, pii) => {
            if (piiMode) expect(pii).toEqual({ version: 1, mode: 'host-masking', projectId: 'project', sessionId: 'session', providerId: 'codex:session', agent: 'codex', directory: '/project', stateRoot: join(home, 'pii-protection'), state: 'create' });
            else expect(pii).toBeUndefined();
            starts++; expect(options.reconnectEnvironment?.HAPPY_RECONNECT_SESSION_ID).toBe('session');
            expect(JSON.stringify(options)).not.toContain('signature'); expect(JSON.stringify(options)).not.toContain('synthetic-machine-bearer');
            tracked = { pid: 123, happySessionId: 'session', startedBy: 'daemon', directory: '/project' };
            return { type: 'success', sessionId: 'session' };
        }, ...overrides,
    });
    return { spawn, intent, build, persist, fetcher, sign: <T extends { type: string }>(body: T) => signOwnership(body, keys.secretKey),
        receipt: (p: {preparationId: string; sessionCreateBodyHash: string}, changes: Record<string, unknown> = {}) => signOwnership({ ...signed,
            type: 'saycode-session-ownership-receipt', requestId: 'creation', operationId: 'operation', creationRequestId: 'creation', ownershipPolicy: 'prefer-owned',
            preparationId: p.preparationId, sessionId: 'session', bindingId: 'binding', subject: scope.subject, createDigest: p.sessionCreateBodyHash,
            parentHubSessionId: null, spawnDigest: scope.spawnDigest, state: 'confirmed', ...changes }, keys.secretKey), setMode: (mode:string) => { raw!.piiMode=mode;raw!.piiProtection=mode!=='none' }, journal: createOwnedSpawnJournal(home), clearAgentState: () => { raw!.agentState = null }, counts: () => ({ posts, starts }), lose: () => { lose = true }, logout: () => { current = false },
        proof: (p: { sessionCreateBodyHash: string; sessionTagHash: string }) => signOwnership({ ...signed, ...scope, type: 'saycode-session-ownership',
            nonce: Buffer.alloc(32, 1).toString('base64url'), createBodyHash: p.sessionCreateBodyHash, tagHash: p.sessionTagHash }, keys.secretKey) };
}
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
    expect(await f.build().preparePiiResume('session', f.receipt(prepared))).toMatchObject({ personalSelected: true });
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

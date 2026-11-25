/** T4rt durable operation boundaries, including daemon restart and uncertain side effects. */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { ownershipDigest, sessionCreateBodyHash, sessionTagHash } from '@slopus/happy-wire';
import { createOwnedSpawnJournal } from './ownedSpawnJournal';
import { createOwnedSpawn, OwnedSpawnRejected, OwnedStartRefused, type OwnedSpawnDependencies } from './ownedSpawn';

const homes: string[] = [];
afterEach(async () => { await Promise.all(homes.splice(0).map(home => rm(home, { recursive: true, force: true }))); });
const now = Date.now();
const signed = { version: 1, issuer: 'https://studio.test', audience: 'https://happy.test', keyId: 'a'.repeat(64),
    issuedAt: now, expiresAt: now + 60_000, signature: Buffer.alloc(64).toString('base64url') };
const daemonCaller = { callerBindingId: 'caller', sessionId: 'session', runtimeId: 'runtime', machineId: 'machine', happyAccountId: 'account',
    scope: '/project', depth: 0, hostEpoch: 'host', callerPublicKey: Buffer.alloc(32).toString('base64url') };
async function fixture(policy: 'prefer-owned' | 'require-owned' = 'prefer-owned') {
    const home = await mkdtemp(join(tmpdir(), 'owned-spawn-')); homes.push(home);
    const journal = createOwnedSpawnJournal(home);
    const spawn = { directory: '/project', agent: 'codex' as const };
    const intent = { ...signed, type: 'saycode-session-ownership-intent', intentId: 'intent', operationId: 'operation',
        creationRequestId: 'creation', ownershipPolicy: policy, subject: { issuer: signed.issuer, userId: 'person' },
        companyId: 'company', projectId: 'project', machineId: 'machine', machineAccountId: 'account', sessionAccountId: 'account',
        parentHubSessionId: null, spawnDigest: await ownershipDigest(spawn) };
    const body = { tag: 'tag', metadata: 'ciphertext', agentState: null, dataEncryptionKey: null };
    let prepares = 0, commits = 0, starts = 0, created = false, running = false, loseCommit = false, loseStart = false;
    const deps: OwnedSpawnDependencies = { journal, now: () => now,
        verify: async () => true, scope: async () => ({ machineId: 'machine', machineAccountId: 'account', sessionAccountId: 'account' }),
        prepare: async () => { prepares++; return { body, encryptionKey: Buffer.alloc(32).toString('base64'), encryptionVariant: 'legacy' }; },
        commit: async () => { commits++; created = true; if (loseCommit) throw new Error('lost ack'); return { sessionId: 'session', ownershipBindingId: 'binding', registrationState: 'pending', createDigest: await sessionCreateBodyHash(body) }; },
        discover: async record => created ? { sessionId: 'session', ...(record.creationMode === 'signed' ? { ownershipBindingId: 'binding', registrationState: 'pending' as const } : {}), createDigest: await sessionCreateBodyHash(body) } : null,
        start: async () => { starts++; running = true; if (loseStart) throw new Error('lost start ack'); return { providerRuntimeId: 'runtime', caller: daemonCaller }; },
        observeStart: async () => running ? { providerRuntimeId: 'runtime', caller: daemonCaller } : null,
        caller: async () => daemonCaller,
    };
    const proof = { ...intent, type: 'saycode-session-ownership', nonce: Buffer.alloc(32, 1).toString('base64url'),
        tagHash: await sessionTagHash(body.tag), createBodyHash: await sessionCreateBodyHash(body) };
    const runtime = () => createOwnedSpawn(deps);
    return { runtime, deps, intent, spawn, proof, journal, body,
        counts: () => ({ prepares, commits, starts }), loseCommit: () => { loseCommit = true }, loseStart: () => { loseStart = true },
        async prepare(r = runtime()) { return r.prepare({ intent, spawn }); },
    };
}
it('prepares once, rejects changed options, and recovers the same snapshot after restart', async () => {
    const f = await fixture(); const first = await f.prepare();
    expect(await f.prepare(f.runtime())).toEqual(first);
    expect(f.counts().prepares).toBe(1);
    await expect(f.runtime().prepare({ intent: f.intent, spawn: { ...f.spawn, directory: '/other' } })).rejects.toThrow();
});
it('serializes duplicate commit/start and returns the same durable receipt on restart', async () => {
    const f = await fixture(); const r = f.runtime(); const prepared = await f.prepare(r);
    const command = { creationRequestId: 'creation', preparationId: prepared.preparationId, ownershipProof: f.proof };
    const [a, b] = await Promise.all([r.commit(command), r.commit(command)]);
    expect(a).toEqual(b); expect(f.counts().commits).toBe(1);
    const start = { creationRequestId: 'creation', preparationId: prepared.preparationId, sessionId: 'session' };
    const result = await r.start(start);
    expect(result).toMatchObject({ state: 'started', ownershipOutcome: 'pending', sessionId: 'session' });
    expect(await f.runtime().start(start)).toEqual(result); expect(f.counts().starts).toBe(1);
});
it('recovers a lost create ACK through status without another POST', async () => {
    const f = await fixture(); const r = f.runtime(); const p = await f.prepare(r); f.loseCommit();
    await r.commit({ creationRequestId: 'creation', preparationId: p.preparationId, ownershipProof: f.proof });
    expect(await f.runtime().status({ creationRequestId: 'creation' })).toMatchObject({ state: 'created', sessionId: 'session' });
    expect(f.counts().commits).toBe(1);
});
it('recovers a lost start ACK without launching the provider again', async () => {
    const f = await fixture(); const r = f.runtime(); const p = await f.prepare(r);
    await r.commit({ creationRequestId: 'creation', preparationId: p.preparationId, ownershipProof: f.proof }); f.loseStart();
    await r.start({ creationRequestId: 'creation', preparationId: p.preparationId, sessionId: 'session' });
    expect(await f.runtime().status({ creationRequestId: 'creation' })).toMatchObject({ state: 'started', providerRuntimeId: 'runtime' });
    expect(f.counts().starts).toBe(1);
});
it('allows explicit prefer-owned downgrade before POST and rejects late seal or policy mutation', async () => {
    const f = await fixture(); const r = f.runtime(); const p = await f.prepare(r);
    await r.commit({ creationRequestId: 'creation', preparationId: p.preparationId, unprovenReason: 'ownership-timeout' });
    await expect(r.commit({ creationRequestId: 'creation', preparationId: p.preparationId, ownershipProof: f.proof })).rejects.toThrow();
    await expect(r.prepare({ intent: { ...f.intent, ownershipPolicy: 'require-owned' }, spawn: f.spawn })).rejects.toThrow();
    expect(f.counts().commits).toBe(1);
});
it('require-owned never starts pending or downgrades unsigned', async () => {
    const f = await fixture('require-owned'); const r = f.runtime(); const p = await f.prepare(r);
    await expect(r.commit({ creationRequestId: 'creation', preparationId: p.preparationId, unprovenReason: 'ownership-timeout' })).rejects.toThrow();
    await r.commit({ creationRequestId: 'creation', preparationId: p.preparationId, ownershipProof: f.proof });
    await expect(r.start({ creationRequestId: 'creation', preparationId: p.preparationId, sessionId: 'session' })).rejects.toThrow();
    expect(f.counts().starts).toBe(0);
});
it('rejects wrong subject/body, expired authority, and wrong session before side effects', async () => {
    const f = await fixture(); const r = f.runtime(); const p = await f.prepare(r);
    for (const change of [{ subject: { ...f.intent.subject, userId: 'other' } }, { createBodyHash: 'c'.repeat(64) }, { expiresAt: now - 1 }]) {
        await expect(r.commit({ creationRequestId: 'creation', preparationId: p.preparationId, ownershipProof: { ...f.proof, ...change } })).rejects.toThrow();
    }
    expect(f.counts().commits).toBe(0);
});
it('confirms the same pending session after provider start without another launch', async () => {
    const f = await fixture(), r = f.runtime(), p = await f.prepare(r);
    await r.commit({ creationRequestId: 'creation', preparationId: p.preparationId, ownershipProof: f.proof });
    const start = { creationRequestId: 'creation', preparationId: p.preparationId, sessionId: 'session' };
    await r.start(start);
    const confirmedReceipt = { ...signed, type: 'saycode-session-ownership-receipt', requestId: 'creation', operationId: 'operation', creationRequestId: 'creation',
        ownershipPolicy: 'prefer-owned', preparationId: p.preparationId, sessionId: 'session', bindingId: 'binding', subject: f.intent.subject,
        createDigest: await sessionCreateBodyHash(f.body), parentHubSessionId: null, spawnDigest: f.intent.spawnDigest, state: 'confirmed' };
    expect(await f.runtime().start({ ...start, confirmedReceipt })).toMatchObject({ state: 'started', ownershipOutcome: 'confirmed', registrationState: 'confirmed' });
    expect(f.counts()).toEqual({ prepares: 1, commits: 1, starts: 1 });
});
it('journal publication failures cannot issue create or provider start', async () => {
    const f = await fixture(), r = f.runtime(), p = await f.prepare(r);
    f.deps.journal.write = async () => { throw new Error('disk unavailable') };
    await expect(r.commit({ creationRequestId: 'creation', preparationId: p.preparationId, ownershipProof: f.proof })).rejects.toThrow();
    expect(f.counts()).toEqual({ prepares: 1, commits: 0, starts: 0 });
});

it.each(['daemon-restarting', 'directory-approval-required', 'validation-error'] as const)('allows resubmission after definite pre-spawn refusal: %s', async reason => {
    const f = await fixture(), r = f.runtime(), p = await f.prepare(r);
    await r.commit({ creationRequestId: 'creation', preparationId: p.preparationId, ownershipProof: f.proof });
    const start = f.deps.start;
    f.deps.start = async () => { throw new OwnedStartRefused(reason); };
    const command = { creationRequestId: 'creation', preparationId: p.preparationId, sessionId: 'session' };
    expect(await r.start(command)).toMatchObject({ state: 'created', sessionId: 'session' });
    const saved = await f.journal.read('creation');
    expect(saved?.caller).toBeUndefined(); expect(saved?.providerRuntimeId).toBeUndefined(); expect(saved?.callerCustody).toBeUndefined();
    f.deps.start = start;
    expect(await f.runtime().start(command)).toMatchObject({ state: 'started' });
    expect(f.counts()).toEqual({ prepares: 1, commits: 1, starts: 1 });
});
it('observes an uncertain start even when no process has been found yet', async () => {
    const f = await fixture(), r = f.runtime(), p = await f.prepare(r);
    await r.commit({ creationRequestId: 'creation', preparationId: p.preparationId, ownershipProof: f.proof });
    let attempts = 0;
    f.deps.start = async () => { attempts++; throw new Error('unknown dispatch outcome'); };
    const command = { creationRequestId: 'creation', preparationId: p.preparationId, sessionId: 'session' };
    expect(await r.start(command)).toMatchObject({ state: 'starting' });
    expect(await f.runtime().start(command)).toMatchObject({ state: 'starting' });
    expect(attempts).toBe(1);
});

it.each(['prepare', 'commit'])('settles failed launch resources even when the %s failure record cannot be saved', async phase => {
    const f = await fixture(), r = f.runtime();
    let settled = 0;
    f.deps.failed = async () => { settled++; };
    const write = f.deps.journal.write;
    if (phase === 'prepare') {
        f.deps.journal.write = async record => {
            if (record.state === 'prepared' || record.state === 'failed') throw new Error('disk failure');
            await write(record);
        };
        await expect(f.prepare(r)).rejects.toThrow('disk failure');
    } else {
        const prepared = await f.prepare(r);
        f.deps.commit = async () => { throw new OwnedSpawnRejected(); };
        f.deps.journal.write = async record => { if (record.state === 'failed') throw new Error('disk failure'); await write(record); };
        await expect(r.commit({ creationRequestId: 'creation', preparationId: prepared.preparationId, ownershipProof: f.proof })).rejects.toThrow('disk failure');
    }
    expect(settled).toBe(1);
});

it('rejects a proof that adds masking absent from its signed intent before POST', async () => {
    const f = await fixture(); const r = f.runtime(); const p = await f.prepare(r);
    await expect(r.commit({ creationRequestId: 'creation', preparationId: p.preparationId,
        ownershipProof: { ...f.proof, piiMode: 'host-masking' } })).rejects.toThrow();
    expect(f.counts().commits).toBe(0);
});
it('never falls back to unsigned creation for a protected intent', async () => {
    const f = await fixture(); const r = f.runtime();
    const p = await r.prepare({ intent: { ...f.intent, piiMode: 'host-masking' }, spawn: f.spawn });
    await expect(r.commit({ creationRequestId: 'creation', preparationId: p.preparationId,
        unprovenReason: 'ownership-timeout' })).rejects.toThrow();
    expect(f.counts().commits).toBe(0);
});

it('requires a confirmation receipt for host masking even under prefer-owned', async () => {
 const f=await fixture(),r=f.runtime();
 Object.assign(f.intent,{piiMode:'host-masking'});Object.assign(f.body,{piiMode:'host-masking'});
 Object.assign(f.proof,{piiMode:'host-masking',createBodyHash:await sessionCreateBodyHash(f.body)});
 const p=await f.prepare(r);
 await r.commit({creationRequestId:'creation',preparationId:p.preparationId,ownershipProof:f.proof});
 await expect(r.start({creationRequestId:'creation',preparationId:p.preparationId,sessionId:'session'})).rejects.toThrow('ownership-required');
 expect(f.counts().starts).toBe(0);
});

it.each([
    ['no caller', { providerRuntimeId: 'runtime' }],
    ['a caller of another runtime', { providerRuntimeId: 'runtime', caller: { ...daemonCaller, runtimeId: 'other-runtime' } }],
    ['a caller of another session', { providerRuntimeId: 'runtime', caller: { ...daemonCaller, sessionId: 'other' } }],
])('never records started from a start result with %s (H3-R1-01)', async (_name, result) => {
    const f = await fixture(), r = f.runtime(), p = await f.prepare(r);
    await r.commit({ creationRequestId: 'creation', preparationId: p.preparationId, ownershipProof: f.proof });
    f.deps.start = async () => result as never;
    f.deps.observeStart = async () => result as never;
    const command = { creationRequestId: 'creation', preparationId: p.preparationId, sessionId: 'session' };
    expect(await r.start(command)).toMatchObject({ state: 'starting' });
    expect(await f.runtime().status({ creationRequestId: 'creation' })).toMatchObject({ state: 'starting' });
    expect((await f.journal.read('creation'))?.providerRuntimeId).toBeUndefined();
});
it('fixes the caller custody in the journal when the start is submitted (H3-R1-01)', async () => {
    const f = await fixture(), r = f.runtime(), p = await f.prepare(r);
    await r.commit({ creationRequestId: 'creation', preparationId: p.preparationId, ownershipProof: f.proof });
    await r.start({ creationRequestId: 'creation', preparationId: p.preparationId, sessionId: 'session' });
    // Daemon custody stays the pre-H3 record: no field, so a daemon from before H3 still reads it (H3-R2-01).
    expect(Object.keys((await f.journal.read('creation'))!)).not.toContain('callerCustody');
    const g = await fixture(), q = g.runtime(), pg = await g.prepare(q);
    await q.commit({ creationRequestId: 'creation', preparationId: pg.preparationId, ownershipProof: g.proof });
    g.deps.caller = async () => null;
    g.deps.start = async () => { throw new Error('lost start ack'); };
    await q.start({ creationRequestId: 'creation', preparationId: pg.preparationId, sessionId: 'session' });
    expect(await g.journal.read('creation')).toMatchObject({ state: 'starting', callerCustody: 'host' });
});

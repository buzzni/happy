import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PiiProtectionStore } from '../pii/protectionStore';
import { PiiKeyCustody } from '../pii/keyCustody';
import { startPiiSession } from './session';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
async function fixture() {
    const root = await mkdtemp(join(tmpdir(), 'pii-session-'));
    cleanup.push(() => rm(root, { recursive: true, force: true }));
    const store = new PiiProtectionStore(join(root, 'records'), new PiiKeyCustody(join(root, 'keys'), { platform: 'linux', headlessServiceAbsent: () => true }));
    const requests: unknown[] = [];
    const server = createServer(async (req, res) => {
        let text = ''; for await (const chunk of req) text += chunk;
        requests.push(JSON.parse(text));
        // At the network boundary the complete mapping must already survive a fresh load.
        const saved = await store.load('provider');
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ content: [{ type: 'text', text: saved.table.mask('syntheticPassword') }] }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    cleanup.push(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
    const upstream = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    return { store, requests, upstream };
}
describe('durable session gateway lifetime', () => {
    it('persists before HTTP, resumes after close and retains references for continuation/fork', async () => {
        const { store, upstream, requests } = await fixture();
        const first = await startPiiSession({ store, providerId: 'provider', sessionId: 'old', state: { kind: 'create' }, gateway: { upstream } }); cleanup.push(first.close);
        const body = { model: 'fixture', max_tokens: 32, messages: [{ role: 'user', content: 'password=syntheticPassword' }] };
        const send = (url: string) => fetch(url + '/v1/messages', { method: 'POST', body: JSON.stringify(body) });
        expect(await (await send(first.baseUrl)).json()).toEqual({ content: [{ type: 'text', text: 'syntheticPassword' }] });
        await first.close();
        const resumed = await startPiiSession({ store, providerId: 'provider', sessionId: 'continued', state: { kind: 'resume' }, gateway: { upstream } }); cleanup.push(resumed.close);
        await store.release('provider', 'old');
        expect((await send(resumed.baseUrl)).status).toBe(200);
        expect(requests).toHaveLength(2);
        expect(requests[0]).toEqual(requests[1]);
        const fork = await startPiiSession({ store, providerId: 'fork', sessionId: 'fork-session', state: { kind: 'fork', sourceProviderId: 'provider' }, gateway: { upstream } }); cleanup.push(fork.close);
        await store.release('provider', 'continued');
        await expect(store.load('provider')).rejects.toThrow('pii-protection-unavailable');
        expect((await store.load('fork')).table.restore('⟦SECRET_1⟧')).toBe('syntheticPassword');
    });
    it('rejects a stale concurrent session owner before any upstream transmission', async () => {
        const { store, upstream, requests } = await fixture();
        const first = await startPiiSession({ store, providerId: 'provider', sessionId: 'one', state: { kind: 'create' }, gateway: { upstream } }); cleanup.push(first.close);
        const stale = await startPiiSession({ store, providerId: 'provider', sessionId: 'two', state: { kind: 'resume' }, gateway: { upstream } }); cleanup.push(stale.close);
        const send = (url: string) => fetch(url + '/v1/messages', { method: 'POST', body: JSON.stringify({ model: 'fixture', max_tokens: 32, messages: [{ role: 'user', content: 'password=syntheticPassword' }] }) });
        expect((await send(first.baseUrl)).status).toBe(200);
        expect((await send(stale.baseUrl)).status).toBe(400);
        expect((await send(stale.baseUrl)).status).toBe(400);
        expect(requests).toHaveLength(1);
    });
    it('refuses missing resume state instead of silently creating an empty mapping', async () => {
        const { store, upstream, requests } = await fixture();
        await expect(startPiiSession({ store, providerId: 'missing', sessionId: 's', state: { kind: 'resume' }, gateway: { upstream } })).rejects.toThrow('pii-protection-unavailable');
        expect(requests).toHaveLength(0);
    });
});

it('refuses model transmission during native-only fork preparation before persistence or HTTP', async () => {
 const {store,upstream,requests}=await fixture();
 await store.create('provider','source-session');
 const beforeModelRequest=vi.fn(async()=>{throw new Error('native-copy-only')});
 const execution=await startPiiSession({store,providerId:'provider',sessionId:'source-session',state:{kind:'resume'},beforeModelRequest,gateway:{upstream}});cleanup.push(execution.close);
 const response=await fetch(execution.baseUrl+'/v1/messages',{method:'POST',body:JSON.stringify({model:'fixture',max_tokens:32,messages:[{role:'user',content:'password=syntheticNeverForward'}]})});
 expect(response.status).toBe(400);expect(beforeModelRequest).toHaveBeenCalledOnce();expect(requests).toHaveLength(0);
 expect((await store.load('provider')).table.size).toBe(0);
});

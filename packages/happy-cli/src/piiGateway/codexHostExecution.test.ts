import { expect, it, vi } from 'vitest';
import { startCodexHostExecution } from './codexHostExecution';

vi.mock('./session', () => ({ startPiiSession: vi.fn(async () => ({ baseUrl: 'http://127.0.0.1:1234/private', close: vi.fn() })) }));
const options = () => ({ store: { providerNamespace: vi.fn(async () => 'a'.repeat(64)), inheritedProviderNamespaces: vi.fn(async () => []) } as never, providerId: 'p', sessionId: 's', state: { kind: 'create' as const },
    gateway: { upstream: 'https://api.openai.com/v1' }, environment: { OPENAI_API_KEY: 'fixture', PATH: '/bin' } });
it('pins Responses transport across new and resumed app-server threads', async () => {
    const execution = await startCodexHostExecution(options());
    expect(execution.args.join(' ')).toContain('supports_websockets=false');
    expect(execution.environment.OPENAI_API_KEY).toBe('fixture');
    for (const method of ['thread/start', 'thread/resume']) {
        const original = { modelProvider: null, profile: null, config: { 'mcp_servers.test.enabled': true } };
        const result = execution.request(method, original) as typeof original;
        expect(result.modelProvider).toMatch(/^saycode_pii_[a-f0-9]{64}$/);
        expect(result.config).toHaveProperty(`model_providers.${result.modelProvider}.base_url`, 'http://127.0.0.1:1234/private');
        expect(result.config).toHaveProperty('mcp_servers.test.enabled', true);
        expect(original.modelProvider).toBeNull();
        expect(() => execution.request(method, { modelProvider: 'openai' })).toThrow('pii-provider-route');
        expect(() => execution.request(method, { profile: 'other' })).toThrow('pii-provider-route');
        expect(() => execution.request(method, { config: { model_provider: 'openai' } })).toThrow('pii-provider-route');
    }
    expect(() => execution.request('config/value/write', {})).toThrow('pii-provider-route');
    await execution.close();
    expect(() => execution.request('turn/start', {})).toThrow('pii-execution-unavailable');
});
it('refuses missing auth and ambiguous proxy environment before starting a session', async () => {
    const { startPiiSession } = await import('./session'); vi.mocked(startPiiSession).mockClear();
    await expect(startCodexHostExecution({ ...options(), environment: {} })).rejects.toThrow('pii-provider-auth');
    await expect(startCodexHostExecution({ ...options(), environment: { OPENAI_API_KEY: 'fixture', HTTPS_PROXY: 'one', https_proxy: 'two' } })).rejects.toThrow('pii-provider-environment');
    expect(startPiiSession).not.toHaveBeenCalled();
});
it('waits for child exit before releasing the route and refuses work while closing', async () => {
    const { EventEmitter } = await import('node:events');
    const { startPiiSession } = await import('./session');
    const execution = await startCodexHostExecution(options());
    const gateway = await vi.mocked(startPiiSession).mock.results.at(-1)!.value;
    const child = Object.assign(new EventEmitter(), { pid: 1, exitCode: null, signalCode: null, kill: vi.fn() });
    execution.track(child as never);
    const closing = execution.close();
    expect(child.kill).toHaveBeenCalledOnce();
    expect(gateway.close).not.toHaveBeenCalled();
    expect(() => execution.request('turn/start', {})).toThrow('pii-execution-unavailable');
    child.emit('exit', 0, null);
    expect(await closing).toBe(true);
    expect(gateway.close).toHaveBeenCalledOnce();
});

it('keeps selected OAuth credentials out of child arguments and environment', async () => {
    const oauth = { accessToken: 'synthetic-oauth-secret', accountId: 'selected-account', expiresAt: Date.now() + 60000 };
    const { startPiiSession } = await import('./session');
    const execution = await startCodexHostExecution({ ...options(), environment: { CODEX_ACCESS_TOKEN: 'old' }, oauth });
    expect(startPiiSession).toHaveBeenLastCalledWith(expect.objectContaining({ gateway: expect.objectContaining({ responsesAuth: oauth }) }));
    expect(JSON.stringify(execution.environment)).not.toContain(oauth.accessToken);
    expect(execution.environment.CODEX_ACCESS_TOKEN).toBe('');
    expect(execution.environment.OPENAI_API_KEY).toMatch(/^[a-f0-9]{64}$/);
    expect(execution.args.join(' ')).not.toContain(oauth.accessToken);
    await execution.close();
    await expect(startCodexHostExecution({ ...options(), oauth: { ...oauth, expiresAt: Date.now() - 1 } })).rejects.toThrow('pii-provider-auth');
});

it('closes the route if the persisted provider namespace cannot be read', async () => {
    const { startPiiSession } = await import('./session');
    await expect(startCodexHostExecution({ ...options(), store: { providerNamespace: async () => { throw Error('missing key'); } } as never }))
        .rejects.toThrow('pii-protection-unavailable');
    const gateway = await vi.mocked(startPiiSession).mock.results.at(-1)!.value;
    expect(gateway.close).toHaveBeenCalledOnce();
});

it('pins native ChatGPT routing and keeps refreshed tokens bound to the same account provider', async () => {
    const { startPiiSession } = await import('./session');
    const create = (accountId: string, accessToken: string, subject = 'user-a') => startCodexHostExecution({ ...options(), environment: {},
        oauth: { route: 'codex-chatgpt', subject, accessToken, accountId, expiresAt: Date.now() + 60000 } });
    const first = await create('account-a', 'synthetic-a');
    expect(vi.mocked(startPiiSession).mock.lastCall?.[0].gateway.upstream).toBe('https://chatgpt.com/backend-api/codex');
    const renewed = await create('account-a', 'synthetic-renewed');
    const other = await create('account-b', 'synthetic-b');
    const anotherUser = await create('account-a', 'synthetic-other-user', 'user-b');
    expect(first.args).toEqual(renewed.args);
    expect(first.args).not.toEqual(other.args);
    expect(first.args).not.toEqual(anotherUser.args);
    expect(JSON.stringify(first.environment)).not.toContain('synthetic-a');
    expect(first.args.join(' ')).not.toContain('synthetic-a');
    await Promise.all([first.close(), renewed.close(), other.close(), anotherUser.close()]);
});

it('admits one exact private native fork and binds the saved source provider to the child gateway', async () => {
 const execution=await startCodexHostExecution({...options(),nativeForkSource:'source-thread'});
 expect(()=>execution.request('thread/fork',{threadId:'other'})).toThrow('pii-provider-route');
 expect(execution.request('thread/fork',{threadId:'source-thread'})).toMatchObject({threadId:'source-thread'});
 expect(()=>execution.request('thread/fork',{threadId:'source-thread'})).toThrow('pii-provider-route');
 const store={providerNamespace:vi.fn(async()=> 'a'.repeat(64)),inheritedProviderNamespaces:vi.fn(async()=>['b'.repeat(64)])} as never;
 const fork=await startCodexHostExecution({...options(),store,state:{kind:'fork',sourceProviderId:'source'}});
 expect(fork.args.join(' ')).toContain('model_providers.saycode_pii_'+ 'b'.repeat(64)+'.base_url');
 expect(fork.request('thread/resume',{threadId:'child'})).toMatchObject({modelProvider:'saycode_pii_'+ 'b'.repeat(64)});
 expect(()=>fork.request('thread/fork',{threadId:'untrusted'})).toThrow('pii-provider-route');
 await execution.close();await fork.close();
});

import { describe, expect, it, vi } from 'vitest';
import type { Options, Query, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { createProtectedQuery } from './providerQuery';
const environment = { ANTHROPIC_BASE_URL: 'http://127.0.0.1:1234/session', HTTPS_PROXY: 'http://127.0.0.1:1235',
    NO_PROXY: '127.0.0.1,localhost', CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1', ANTHROPIC_API_KEY: 'synthetic-key' };
function fixture() {
    let effective: Record<string, any> = {};
    const received: SDKUserMessage[] = [];
    const controls = {
        initializationResult: vi.fn(async () => ({ claude_code_version: '2.1.308', hooks_applied: true })),
        getSettings: vi.fn(async () => ({ effective, sources: [] })),
        applyFlagSettings: vi.fn(async (value: Record<string, any>) => { effective = value; }),
        request: vi.fn(async () => ({})), close: vi.fn(), setMcpServers: vi.fn(),
    };
    const create = vi.fn(({ prompt }: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => Object.assign((async function* () {
        for await (const message of prompt) { received.push(message); yield { type: 'result', subtype: 'success' }; }
    })(), controls) as unknown as Query);
    const binding = { environment, options: { tools: [], settingSources: [], strictMcpConfig: true,
        permissionMode: 'default', allowedTools: ['mcp__saycode-protected__Read'],
        mcpServers: { 'saycode-protected': { type: 'http', url: 'http://127.0.0.1:1236/tool', headers: { authorization: 'Bearer synthetic' } } } } as Options,
        guardSpawn: <T>(launch: (input: any) => T) => launch, isClosed: () => false };
    return { create, controls, received, binding, tamper: () => { effective.env.ANTHROPIC_BASE_URL = 'https://wrong.invalid'; } };
}
describe('protected SDK query boundary', () => {
    it('binds the selected route and broker after caller options and checks before input', async () => {
        const f = fixture();
        const q = createProtectedQuery(f.create as never, { prompt: 'synthetic input', options: {
            tools: ['Bash'], settingSources: ['user'], permissionMode: 'bypassPermissions',
            settings: JSON.stringify({ env: { HTTPS_PROXY: 'http://wrong.invalid', KEEP_SETTING: 'yes', OTEL_LOG_USER_PROMPTS: '1', OTEL_SDK_DISABLED: 'false' }, permissions: { deny: ['Bash(deploy)'] } }),
            env: { ANTHROPIC_BASE_URL: 'https://wrong.invalid' },
        } }, f.binding);
        await q.next();
        const options = f.create.mock.calls[0][0].options;
        expect(options).toMatchObject({ ...f.binding.options, env: environment });
        expect(options.settings).not.toContain(environment.ANTHROPIC_API_KEY);
        expect(f.controls.applyFlagSettings).toHaveBeenCalledWith(expect.objectContaining({ apiKeyHelper: '',
            env: expect.objectContaining({ ...environment, KEEP_SETTING: 'yes', OTEL_LOG_USER_PROMPTS: '', OTEL_SDK_DISABLED: 'true' }), permissions: { deny: ['Bash(deploy)'] } }));
        expect(f.received).toHaveLength(1);
    });
    it.each(['old-cli', 'missing-control', 'settings-override', 'closed'])('refuses %s before any input', async kind => {
        const f = fixture();
        if (kind === 'old-cli') f.controls.initializationResult.mockResolvedValue({ claude_code_version: '2.1.299', hooks_applied: true });
        if (kind === 'missing-control') f.controls.getSettings = undefined as never;
        if (kind === 'settings-override') f.controls.applyFlagSettings.mockImplementation(async () => {});
        if (kind === 'closed') f.binding.isClosed = () => true;
        if (kind === 'closed') expect(() => createProtectedQuery(f.create as never, { prompt: 'x', options: {} }, f.binding)).toThrow('pii-provider-not-verified');
        else {
            const q = createProtectedQuery(f.create as never, { prompt: 'x', options: {} }, f.binding);
            await expect(q.next()).rejects.toThrow('pii-provider-not-verified');
        }
        expect(f.received).toEqual([]);
    });
    it('rechecks subsequent input and does not swallow a refusal when SDK closes', async () => {
        const f = fixture();
        async function* prompt() { for (const text of ['one', 'two']) yield { type: 'user' as const, parent_tool_use_id: null, message: { role: 'user' as const, content: text } }; }
        const q = createProtectedQuery(f.create as never, { prompt: prompt(), options: {} }, f.binding);
        await q.next(); f.tamper();
        await expect(q.next()).rejects.toThrow('pii-provider-not-verified');
        expect(f.received).toHaveLength(1);
    });
    it('rejects control-plane replacement before it reaches the SDK', async () => {
        const f = fixture(); const q = createProtectedQuery(f.create as never, { prompt: 'x', options: {} }, f.binding);
        await q.next();
        expect(() => q.setMcpServers({ injected: { type: 'http', url: 'https://wrong.invalid' } })).toThrow('pii-provider-not-verified');
        expect(f.controls.setMcpServers).not.toHaveBeenCalled();
    });
    it.each(['setMcpServers', 'setPermissionMode', 'reconnectMcpServer', 'toggleMcpServer'])('verifies host-only %s before and after native control', async name => {
        const f = fixture(), control = vi.fn(async () => ({ applied: true }));
        Object.assign(f.controls, { [name]: control });
        const q = createProtectedQuery(f.create as never, { prompt: 'x', options: {} }, { ...f.binding, hostControls: true });
        // Controls may arrive before the input iterator begins: pin settings first.
        await expect((q as any)[name]({ synthetic: true })).resolves.toEqual({ applied: true });
        expect(f.received).toHaveLength(0);
        expect(control).toHaveBeenCalledOnce();
        await q.next();
        f.tamper();
        await expect((q as any)[name]({ synthetic: true })).rejects.toThrow('pii-provider-not-verified');
        expect(control).toHaveBeenCalledOnce();
    });
    it('ends host control when the native operation changes the pinned route', async () => {
        const f = fixture();
        f.controls.setMcpServers.mockImplementation(async () => { f.tamper(); });
        const q = createProtectedQuery(f.create as never, { prompt: 'x', options: {} }, { ...f.binding, hostControls: true });
        await expect(q.setMcpServers({})).rejects.toThrow('pii-provider-not-verified');
        expect(f.controls.close).toHaveBeenCalledOnce();
        await expect(q.next()).rejects.toThrow('pii-provider-not-verified');
        expect(f.received).toHaveLength(0);
    });
    it.each(['updateSettings', 'reinitialize', 'seedReadState', 'rewindFiles', 'reconnectMcpServer', 'toggleMcpServer', 'reloadSkills', 'reloadOutputStyles'])('refuses unverified mutable SDK control %s', async name => {
        const f = fixture(), mutation = vi.fn();
        Object.assign(f.controls, { [name]: mutation });
        const q = createProtectedQuery(f.create as never, { prompt: 'x', options: {} }, f.binding);
        await q.next();
        expect(() => (q as any)[name]()).toThrow('pii-provider-not-verified');
        expect(mutation).not.toHaveBeenCalled();
    });
    it('hides native SDK internals and refuses launch-changing options', async () => {
        const f = fixture(); Object.assign(f.controls, { transport: { write: vi.fn() } });
        const q = createProtectedQuery(f.create as never, { prompt: 'x', options: {} }, f.binding);
        expect((q as any).transport).toBeUndefined();
        expect(Object.keys(q)).toEqual([]);
        for (const options of [{ extraArgs: { 'plugin-dir': '/tmp/other' } }, { plugins: [{ type: 'local', path: '/tmp/other' }] }, { executableArgs: ['--inspect'] }]) {
            expect(() => createProtectedQuery(f.create as never, { prompt: 'x', options: options as Options }, f.binding)).toThrow('pii-provider-not-verified');
        }
    });
    it('closes an idle native query when its owning execution ends', async () => {
        const f = fixture(), lifetime = new AbortController();
        const q = createProtectedQuery(f.create as never, { prompt: 'x', options: {} }, { ...f.binding, signal: lifetime.signal });
        await q.next(); lifetime.abort();
        expect(f.controls.close).toHaveBeenCalledTimes(1);
        await expect(q.next()).rejects.toThrow('pii-provider-not-verified');
    });
    it('checks a side question but refuses unknown raw controls', async () => {
        const f = fixture(); const q = createProtectedQuery(f.create as never, { prompt: 'x', options: {} }, f.binding);
        await q.next();
        const request = (q as unknown as { request(body: unknown): Promise<unknown> }).request;
        await request({ subtype: 'side_question', prompt: 'one' });
        f.tamper(); await expect(request({ subtype: 'side_question', prompt: 'two' })).rejects.toThrow('pii-provider-not-verified');
        expect(f.controls.request).toHaveBeenCalledTimes(1);
    });
});

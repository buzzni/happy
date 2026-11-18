import { PassThrough } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ prepare: vi.fn(), relay: vi.fn() }));
vi.mock('../sandbox/claudeProcessSandbox', () => ({ prepareClaudeProcessSandbox: mocks.prepare }));
vi.mock('./sandboxRelaySocket', () => ({ startSandboxRelaySocket: mocks.relay }));
import { createPiiProviderIsolation, preparePiiSandboxProcess } from './sandboxProcess';
const config = { enabled: true, networkMode: 'allowed', deniedDomains: [] } as any;
beforeEach(() => { vi.resetAllMocks(); });
it('uses the existing isolated launcher and puts secrets only on stdin', async () => {
    const stdin = new PassThrough(), spawn = vi.fn(() => ({ stdin }));
    const close = vi.fn(async () => {}), relayClose = vi.fn(async () => {});
    mocks.prepare.mockResolvedValue({ spawn, close });
    mocks.relay.mockResolvedValue({ path: '/run/abp-mcp/private/relay.sock', token: Buffer.alloc(32, 7), close: relayClose });
    const sandbox = await preparePiiSandboxProcess({ sandboxConfig: config, sessionPath: '/work', ports: [1234] });
    sandbox.spawn({ command: '/usr/bin/claude', args: ['--print'], env: { ANTHROPIC_API_KEY: 'synthetic', HOME: '/host/private' }, signal: new AbortController().signal });
    expect(mocks.prepare.mock.calls[0][0].sandboxConfig.networkMode).toBe('blocked');
    expect(JSON.stringify(spawn.mock.calls)).not.toContain('synthetic');
    const metadata = JSON.parse(stdin.read().toString());
    expect(metadata.env.ANTHROPIC_API_KEY).toBe('synthetic'); expect(metadata.env.HOME).toBeUndefined();
    await sandbox.close(); expect(close).toHaveBeenCalled(); expect(relayClose).toHaveBeenCalled();
    expect(() => sandbox.spawn({} as any)).toThrow();
});
it('does not turn a blocked policy into host network access', async () => {
    await expect(preparePiiSandboxProcess({ sandboxConfig: { ...config, networkMode: 'blocked' }, sessionPath: '/work', ports: [1234] })).rejects.toThrow();
    expect(mocks.relay).not.toHaveBeenCalled();
});

it('closes the owned relay when sandbox preflight fails', async () => {
    const close = vi.fn(async () => {});
    mocks.relay.mockResolvedValue({ path: '/run/abp-mcp/private/relay.sock', close });
    mocks.prepare.mockRejectedValue(new Error('synthetic-preflight'));
    await expect(preparePiiSandboxProcess({ sandboxConfig: config, sessionPath: '/work', ports: [1234] })).rejects.toThrow('synthetic-preflight');
    expect(close).toHaveBeenCalledOnce();
});
it('snapshots helper credentials into stdin without putting them in launcher arguments', async () => {
    const stdin = new PassThrough(), spawn = vi.fn(() => ({ stdin }));
    mocks.prepare.mockResolvedValue({ spawn, close: async () => {} });
    mocks.relay.mockResolvedValue({ path: '/run/abp-mcp/private/relay.sock', token: Buffer.alloc(32), close: async () => {} });
    const settings = { command: '/usr/bin/claude', apiKeyHelper: '', env: { ANTHROPIC_AUTH_TOKEN: 'synthetic-selected' } };
    const sandbox = await preparePiiSandboxProcess({ sandboxConfig: config, sessionPath: '/work', ports: [1234], nativeSettings: settings });
    settings.env.ANTHROPIC_AUTH_TOKEN = 'later-mutation';
    sandbox.spawn({ command: '/usr/bin/claude', args: ['mcp', 'serve'], env: {}, signal: new AbortController().signal });
    expect(JSON.stringify(spawn.mock.calls)).not.toContain('synthetic-selected');
    expect(JSON.parse(stdin.read().toString()).settings.env.ANTHROPIC_AUTH_TOKEN).toBe('synthetic-selected');
    sandbox.spawn({ command: '/usr/bin/node', args: ['-e', 'fixture'], env: {}, signal: new AbortController().signal });
    expect(JSON.parse(stdin.read().toString()).settings).toBeUndefined();
    await sandbox.close();
});

describe('one-shot provider isolation on the installed UID launcher', () => {
    const positive = () => ({ platform: 'linux' as const, sandboxConfig: async () => config, deps: {
        realpath: (path: string) => path, prerequisites: vi.fn(), proxyReachable: vi.fn(async () => {}) } });
    it('advertises availability only after positive installation, policy, proxy and folder checks', async () => {
        const options = positive();
        expect(await createPiiProviderIsolation(options).available('/work/project')).toBe(true);
        expect(options.deps.prerequisites).toHaveBeenCalledOnce(); expect(options.deps.proxyReachable).toHaveBeenCalledOnce();
    });
    it.each(['darwin', 'no-config', 'disabled', 'blocked', 'denied-domains', 'outside-work', 'no-launcher', 'no-proxy'])('is unavailable for %s', async reason => {
        const options = positive();
        let folder = '/work/project';
        if (reason === 'darwin') (options as { platform: string }).platform = 'darwin';
        if (reason === 'no-config') options.sandboxConfig = async () => undefined;
        if (reason === 'disabled') options.sandboxConfig = async () => ({ ...config, enabled: false });
        if (reason === 'blocked') options.sandboxConfig = async () => ({ ...config, networkMode: 'blocked' });
        if (reason === 'denied-domains') options.sandboxConfig = async () => ({ ...config, deniedDomains: ['example.com'] });
        if (reason === 'outside-work') folder = '/home/agent/project';
        if (reason === 'no-launcher') options.deps.prerequisites.mockImplementation(() => { throw new Error('launcher missing'); });
        if (reason === 'no-proxy') options.deps.proxyReachable.mockRejectedValue(new Error('proxy unavailable'));
        expect(await createPiiProviderIsolation(options).available(folder)).toBe(false);
    });
    it('uses the real installation checks by default, so a host without the fixed launcher stays unavailable', async () => {
        const isolation = createPiiProviderIsolation({ platform: 'linux', sandboxConfig: async () => config, deps: { realpath: path => path } });
        expect(await isolation.available('/work/project')).toBe(false);
    });
    it('relays only the loopback gateway port into the namespace and bounds an unconfirmed close', async () => {
        const stdin = new PassThrough(), stderr = new PassThrough(), child = { stdin, stderr };
        const resume = vi.spyOn(stderr, 'resume');
        mocks.prepare.mockResolvedValue({ spawn: vi.fn(() => child), close: () => new Promise(() => {}) });
        mocks.relay.mockResolvedValue({ path: '/run/abp-mcp/private/relay.sock', token: Buffer.alloc(32), close: async () => {} });
        const isolation = createPiiProviderIsolation({ ...positive(), closeTimeoutMs: 20 });
        await expect(isolation.prepare({ gatewayUrl: 'http://192.0.2.1:4000/token', cwd: '/work/project' })).rejects.toThrow();
        const prepared = await isolation.prepare({ gatewayUrl: 'http://127.0.0.1:4000/token', cwd: '/work/project' });
        expect(mocks.relay).toHaveBeenCalledWith({ ports: [4000] });
        expect(mocks.prepare.mock.calls[0][0]).toMatchObject({ sessionPath: '/work/project', stderr: 'pipe' });
        prepared.spawn({ command: '/usr/bin/claude', args: [], env: {}, signal: new AbortController().signal });
        expect(resume).toHaveBeenCalled();
        await expect(prepared.close()).rejects.toThrow('pii-sandbox-close-unconfirmed');
    });
    it('confirms close only after the launcher PID namespace exited, not when the launcher reports exit', async () => {
        const child = { pid: 4242, stdin: new PassThrough(), stderr: new PassThrough() };
        mocks.prepare.mockResolvedValue({ spawn: vi.fn(() => child), close: async () => {} });
        mocks.relay.mockResolvedValue({ path: '/run/abp-mcp/private/relay.sock', token: Buffer.alloc(32), close: async () => {} });
        let namespaceGone = false;
        const watchNamespace = vi.fn(() => ({ exited: async () => namespaceGone, stop: vi.fn() }));
        const options = { ...positive(), deps: { ...positive().deps, watchNamespace } };
        const prepared = await createPiiProviderIsolation(options).prepare({ gatewayUrl: 'http://127.0.0.1:4000/token', cwd: '/work/project' });
        prepared.spawn({ command: '/usr/bin/claude', args: [], env: {}, signal: new AbortController().signal });
        expect(watchNamespace).toHaveBeenCalledWith(4242);
        await expect(prepared.close()).rejects.toThrow('pii-sandbox-close-unconfirmed'); // launcher exited, namespace not proven
        namespaceGone = true;
        const again = await createPiiProviderIsolation(options).prepare({ gatewayUrl: 'http://127.0.0.1:4000/token', cwd: '/work/project' });
        again.spawn({ command: '/usr/bin/claude', args: [], env: {}, signal: new AbortController().signal });
        await expect(again.close()).resolves.toBeUndefined();
        const unspawned = await createPiiProviderIsolation(options).prepare({ gatewayUrl: 'http://127.0.0.1:4000/token', cwd: '/work/project' });
        mocks.prepare.mockResolvedValue({ spawn: vi.fn(() => ({ stdin: new PassThrough() })), close: async () => {} });
        const missing = await createPiiProviderIsolation(options).prepare({ gatewayUrl: 'http://127.0.0.1:4000/token', cwd: '/work/project' });
        missing.spawn({ command: '/usr/bin/claude', args: [], env: {}, signal: new AbortController().signal });
        await expect(missing.close()).rejects.toThrow('pii-sandbox-close-unconfirmed'); // no pid: nothing to observe
        await expect(unspawned.close()).resolves.toBeUndefined(); // never spawned: owns no tree
    });
});

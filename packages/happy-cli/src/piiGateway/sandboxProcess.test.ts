import { PassThrough } from 'node:stream';
import { beforeEach, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ prepare: vi.fn(), relay: vi.fn() }));
vi.mock('../sandbox/claudeProcessSandbox', () => ({ prepareClaudeProcessSandbox: mocks.prepare }));
vi.mock('./sandboxRelaySocket', () => ({ startSandboxRelaySocket: mocks.relay }));
import { preparePiiSandboxProcess } from './sandboxProcess';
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

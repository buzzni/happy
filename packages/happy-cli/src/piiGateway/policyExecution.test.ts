import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { PiiKeyCustody } from '../pii/keyCustody';
import { PiiProtectionStore } from '../pii/protectionStore';
import type { HookVerdict } from '../toolPolicy/policyGate';
import { startPiiPolicyExecution } from './policyExecution';
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const stop of cleanup.splice(0).reverse()) await stop(); });
async function fixture(deny = false) {
    const root = await mkdtemp(join(tmpdir(), 'pii-policy-')); cleanup.push(() => rm(root, { recursive: true, force: true }));
    const signal = new AbortController(); let generation = 1;
    const start = vi.fn((args: Record<string, unknown>) => ({ result: Promise.resolve({ content: [{ type: 'text' as const, text: String(args.value) }] }), stop: async () => true }));
    const decide = vi.fn(async (_input: unknown, _signal?: AbortSignal) => (deny ? { kind: 'deny', reason: 'fixture denial', reasonCode: 'fixture' } : { kind: 'pass' }) as HookVerdict);
    const handleToolCall = vi.fn(async () => ({ behavior: 'allow' as const, updatedInput: { value: 'approved-edit' } }));
    const execution = await startPiiPolicyExecution({ store: new PiiProtectionStore(join(root, 'records'), new PiiKeyCustody(join(root, 'keys'), { platform: 'linux', headlessServiceAbsent: () => true })),
        providerId: 'p', sessionId: 's', state: { kind: 'create' }, gateway: { upstream: 'http://127.0.0.1:1' }, environment: {},
        tools: [{ definition: { name: 'fixture', inputSchema: { type: 'object', properties: { value: { type: 'string' } } } }, policyName: 'Read', start }],
        authority: { policy: { decide }, permissions: { handleToolCall }, mode: () => ({ permissionMode: 'default' }), generation: () => generation, signal: signal.signal },
    }); cleanup.push(execution.close);
    const client = new Client({ name: 'fixture', version: '1' }); cleanup.push(() => client.close());
    const broker = execution.providerOptions.mcpServers['saycode-protected'];
    await client.connect(new StreamableHTTPClientTransport(new URL(broker.url), { requestInit: { headers: broker.headers } }));
    return { execution, client, start, decide, handleToolCall, signal, change: () => { generation++; } };
}
it('applies machine policy and existing permissions to original identities and edited arguments', async () => {
    const f = await fixture(); await f.client.callTool({ name: 'fixture', arguments: { value: 'original' } });
    expect(f.decide).toHaveBeenCalledTimes(2); expect(f.decide.mock.calls[0][0]).toMatchObject({ toolName: 'Read' });
    expect(f.start.mock.calls[0][0]).toEqual({ value: 'approved-edit' });
});
it('denies at machine policy without invoking permission UI or executor', async () => {
    const f = await fixture(true); await f.client.callTool({ name: 'fixture', arguments: { value: 'original' } });
    expect(f.handleToolCall).not.toHaveBeenCalled(); expect(f.start).not.toHaveBeenCalled();
});
it('refuses stale authority before a subsequent tool or query', async () => {
    const f = await fixture(); f.change();
    await f.client.callTool({ name: 'fixture', arguments: { value: 'original' } }); expect(f.start).not.toHaveBeenCalled();
    const query = vi.fn(); expect(() => f.execution.query(query as never, { prompt: 'x', options: {} })).toThrow('pii-authority-changed');
    expect(query).not.toHaveBeenCalled();
});
it('closes the execution when session authority is revoked', async () => {
    const f = await fixture(); f.signal.abort(); expect(f.execution.isClosed()).toBe(true);
});

it('discards a permission answer if authority changes while approval is pending', async () => {
    const f = await fixture();
    let resolve!: (value: { behavior: 'allow'; updatedInput: { value: string } }) => void;
    const answer = new Promise<{ behavior: 'allow'; updatedInput: { value: string } }>(r => { resolve = r; });
    f.handleToolCall.mockImplementationOnce(() => answer);
    const call = f.client.callTool({ name: 'fixture', arguments: { value: 'original' } });
    await vi.waitFor(() => expect(f.handleToolCall).toHaveBeenCalledOnce());
    f.change(); resolve({ behavior: 'allow', updatedInput: { value: 'late approval' } });
    await call;
    expect(f.start).not.toHaveBeenCalled();
});

import { createServer } from 'node:http';
import { Server as McpServer } from '@modelcontextprotocol/sdk/server/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startPiiToolBroker, type PiiHostTool } from './toolBroker';
import { piiMcpTools } from './mcpTools';
import { FakeStreamableHttpMcpServer } from '../testing/fakeStreamableHttpMcpServer';

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const result = { content: [{ type: 'text' as const, text: 'synthetic-secret-result' }], structuredContent: { value: 7 } };
const definition = { name: 'fixture', description: 'Fixture', inputSchema: { type: 'object' as const }, annotations: { readOnlyHint: true } };
async function connect(options: Parameters<typeof startPiiToolBroker>[0]) {
    const broker = await startPiiToolBroker(options); cleanup.push(broker.close);
    const client = new Client({ name: 'fixture', version: '1' }); cleanup.push(() => client.close());
    await client.connect(new StreamableHTTPClientTransport(new URL(broker.url), { requestInit: { headers: { authorization: 'Bearer ' + broker.token } } }));
    return { broker, client };
}
describe('PC-local protected tool broker', () => {
    it('requires a per-session token and preserves MCP result content after host authorization', async () => {
        const start = vi.fn(() => ({ result: Promise.resolve(result), stop: async () => true }));
        const authorize = vi.fn(async (_call: unknown) => true);
        const { broker, client } = await connect({ tools: [{ definition, policyName: 'mcp__original__fixture', start }], authorize });
        expect((await fetch(broker.url, { method: 'POST', body: '{}' })).status).toBe(403);
        expect((await client.listTools()).tools[0]).toMatchObject(definition);
        expect(await client.callTool({ name: 'fixture', arguments: { value: 'original' } })).toMatchObject(result);
        expect(authorize.mock.calls[0][0]).toMatchObject({ name: 'mcp__original__fixture', arguments: { value: 'original' } });
        expect(start).toHaveBeenCalledTimes(1);
    });
    it('never starts denied or unlisted tools, and revokes while approval is pending', async () => {
        let release!: (value: boolean) => void;
        const authorize = vi.fn(() => new Promise<boolean>(resolve => { release = resolve; }));
        const start = vi.fn(() => ({ result: Promise.resolve(result), stop: async () => true }));
        const { broker, client } = await connect({ tools: [{ definition, policyName: 'Bash', start }], authorize });
        expect((await client.callTool({ name: 'unknown', arguments: {} })).isError).toBe(true);
        const call = client.callTool({ name: 'fixture', arguments: {} }).catch(() => undefined);
        await vi.waitFor(() => expect(authorize).toHaveBeenCalledTimes(1));
        await broker.revoke(); release(true); await call;
        expect(start).not.toHaveBeenCalled();
    });
    it('relays a host-owned HTTP MCP client and authorizes the original tool identity', async () => {
        const upstream = new FakeStreamableHttpMcpServer(); await upstream.start(); cleanup.push(() => upstream.stop());
        const remote = new Client({ name: 'host', version: '1' }); cleanup.push(() => remote.close());
        await remote.connect(new StreamableHTTPClientTransport(new URL(upstream.url)));
        const tools = await piiMcpTools(remote, 'original');
        const authorize = vi.fn(async (_call: unknown) => true);
        const { client } = await connect({ tools, authorize });
        const list = await client.listTools();
        expect(list.tools[0].annotations?.readOnlyHint).toBe(true);
        const response = await client.callTool({ name: list.tools[0].name, arguments: {} });
        expect(response.content).toEqual([{ type: 'text', text: 'fixture-ready' }]);
        expect(authorize.mock.calls[0][0]).toMatchObject({ name: 'mcp__original__read_fixture' });
    });
    it('relays an SSE MCP client without moving its upstream connection into Claude', async () => {
        const mcp = new McpServer({ name: 'sse-fixture', version: '1' }, { capabilities: { tools: {} } });
        mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [definition] }));
        mcp.setRequestHandler(CallToolRequestSchema, async () => result);
        let transport: SSEServerTransport;
        const server = createServer((req, res) => {
            if (req.method === 'GET' && req.url === '/events') {
                transport = new SSEServerTransport('/messages', res);
                void mcp.connect(transport).catch(() => res.destroy());
            } else if (req.method === 'POST' && transport) {
                void transport.handlePostMessage(req, res).catch(() => res.destroy());
            } else res.writeHead(404).end();
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        cleanup.push(async () => { await mcp.close(); await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }); });
        const remote = new Client({ name: 'host', version: '1' }); cleanup.push(() => remote.close());
        await remote.connect(new SSEClientTransport(new URL(`http://127.0.0.1:${(server.address() as { port: number }).port}/events`)));
        const tools = await piiMcpTools(remote, 'sse');
        const { client } = await connect({ tools, authorize: async () => true });
        expect(await client.callTool({ name: tools[0].definition.name, arguments: {} })).toMatchObject(result);
    });
    it('keeps a stdio MCP process on the host side and forwards its original result', async () => {
        const remote = new Client({ name: 'host', version: '1' }); cleanup.push(() => remote.close());
        const code = `
            import { Server } from '@modelcontextprotocol/sdk/server/index.js';
            import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
            import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
            const server = new Server({name:'fixture',version:'1'}, {capabilities:{tools:{}}});
            server.setRequestHandler(ListToolsRequestSchema, async()=>({tools:[{name:'read_fixture',inputSchema:{type:'object'}}]}));
            server.setRequestHandler(CallToolRequestSchema, async()=>({content:[{type:'text',text:'stdio-original'}]}));
            await server.connect(new StdioServerTransport());`;
        await remote.connect(new StdioClientTransport({ command: process.execPath, args: ['--input-type=module', '-e', code], stderr: 'ignore' }));
        const tools = await piiMcpTools(remote, 'stdio');
        const { client } = await connect({ tools, authorize: async () => true });
        expect((await client.callTool({ name: tools[0].definition.name, arguments: {} })).content).toEqual([{ type: 'text', text: 'stdio-original' }]);
    });
    it('does not let an authorizer mutate the arguments that reach the executor', async () => {
        let observed: unknown;
        const { client } = await connect({ tools: [{ definition, policyName: 'Bash', start: args => {
            observed = args; return { result: Promise.resolve(result), stop: async () => true };
        } }], authorize: async call => { call.arguments.value = 'changed'; return true; } });
        await client.callTool({ name: 'fixture', arguments: { value: 'original' } });
        expect(observed).toEqual({ value: 'original' });
    });
    it('executes only the approved edited input and checks authority again immediately before start', async () => {
        const start = vi.fn((_args: unknown) => ({ result: Promise.resolve(result), stop: async () => true }));
        let current = true;
        const { client } = await connect({ tools: [{ definition, policyName: 'Bash', start }], authorize: async () => ({
            allowed: true, arguments: { value: 'edited' }, recheck: () => current,
        }) });
        await client.callTool({ name: 'fixture', arguments: { value: 'original' } });
        expect(start.mock.calls[0][0]).toEqual({ value: 'edited' });
        current = false;
        expect((await client.callTool({ name: 'fixture', arguments: {} })).isError).toBe(true);
        expect(start).toHaveBeenCalledTimes(1);
    });
    it('fences a synchronous executor-start failure whose cleanup cannot be proven', async () => {
        const { broker, client } = await connect({ tools: [{ definition, policyName: 'Bash', start: () => { throw new Error('synthetic-private-error'); } }], authorize: async () => true });
        const response = await client.callTool({ name: 'fixture', arguments: {} });
        expect(response.isError).toBe(true);
        expect(JSON.stringify(response)).not.toContain('synthetic-private-error');
        expect(broker.terminationProven()).toBe(false);
    });
    it('cancels timed-out execution and fences a session whose stop cannot be proven', async () => {
        const stop = vi.fn(async () => false);
        const tool: PiiHostTool = { definition, policyName: 'Bash', start: () => ({ result: new Promise(() => {}), stop }) };
        const { broker, client } = await connect({ tools: [tool], authorize: async () => true, timeoutMs: 30 });
        expect((await client.callTool({ name: 'fixture', arguments: {} })).isError).toBe(true);
        expect(stop).toHaveBeenCalledTimes(1);
        expect(broker.terminationProven()).toBe(false);
        await expect(client.listTools()).rejects.toThrow();
    });
});

it('lets a host MCP tool finish after the SDK default minute while respecting the broker window', async () => {
    const remote = new Client({ name: 'slow-client', version: '1' });
    const server = new McpServer({ name: 'slow-server', version: '1' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [definition] }));
    server.setRequestHandler(CallToolRequestSchema, async () => {
        await new Promise(resolve => setTimeout(resolve, 61000)); return result;
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b); await remote.connect(a);
    const tools = await piiMcpTools(remote, 'slow');
    vi.useFakeTimers();
    try {
        const outcome = tools[0].start({}, new AbortController().signal).result.then(value => ({ value }), error => ({ error }));
        await vi.advanceTimersByTimeAsync(61001);
        expect(await outcome).toEqual({ value: result });
    } finally { await remote.close(); await server.close(); vi.useRealTimers(); }
});

it.each(['false', 'throw', 'timeout'] as const)('fails closed when session-owned background termination is %s', async failure => {
    const { broker } = await connect({ tools: [{ definition, policyName: 'Bash',
        start: () => ({ result: Promise.resolve(result), stop: async () => true }),
        close: async () => { if (failure === 'throw') throw new Error('private'); if (failure === 'timeout') return new Promise<boolean>(() => {}); return false; },
    }], authorize: async () => true, terminationWaitMs: 25 });
    expect(await broker.revoke()).toBe(false);
    expect(broker.signal.aborted).toBe(true);
    expect(broker.terminationProven()).toBe(false);
});
it('revokes the broker on asynchronous owned-task failure', async () => {
    const failure = new AbortController();
    const { broker } = await connect({ tools: [{ definition, policyName: 'Bash', signal: failure.signal,
        start: () => ({ result: Promise.resolve(result), stop: async () => true }), close: async () => true,
    }], authorize: async () => true });
    failure.abort();
    expect(broker.signal.aborted).toBe(true);
    expect(await broker.revoke()).toBe(false);
});

it('does not claim termination while owned close is still pending', async () => {
    let finish: (value: boolean) => void = () => {};
    const { broker } = await connect({ tools: [{ definition, policyName: 'Bash',
        start: () => ({ result: Promise.resolve(result), stop: async () => true }),
        close: () => new Promise<boolean>(resolve => { finish = resolve; }),
    }], authorize: async () => true });
    let observed: boolean | undefined;
    broker.signal.addEventListener('abort', () => { observed = broker.terminationProven(); });
    const revoking = broker.revoke();
    await Promise.resolve();
    expect(observed).toBe(false); finish(true);
    expect(await revoking).toBe(true);
    expect(broker.terminationProven()).toBe(true);
});

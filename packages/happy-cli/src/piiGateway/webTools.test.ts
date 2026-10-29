import { expect, it, vi } from 'vitest';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { piiWebTools } from './webTools';
const catalogue = [{ name: 'fetch_page', description: 'Fetch using the existing backend', inputSchema: { type: 'object' as const, properties: { url: { type: 'string' }, prompt: { type: 'string' } }, required: ['url', 'prompt'] } },
    { name: 'search_web', inputSchema: { type: 'object' as const, properties: { query: { type: 'string' } }, required: ['query'] } }];
function host(tools: unknown[] = catalogue) {
    const callTool = vi.fn(async (_request: unknown) => ({ content: [{ type: 'text' as const, text: 'existing backend result' }] }));
    return { callTool, client: { listTools: async () => ({ tools }), callTool } as unknown as Client };
}
it('exposes web input names while retaining the original MCP policy identity and authenticated client', async () => {
    const { client, callTool } = host();
    const tools = await piiWebTools(client, 'host-web', { WebFetch: 'fetch_page', WebSearch: 'search_web' });
    expect(tools.map(t => t.definition.name)).toEqual(['WebFetch', 'WebSearch']);
    expect(tools[0].policyName).toBe('mcp__host-web__fetch_page');
    const running = tools[0].start({ url: 'https://example.test', prompt: 'synthetic question' }, new AbortController().signal);
    expect(await running.result).toEqual({ content: [{ type: 'text', text: 'existing backend result' }] });
    expect(callTool.mock.calls[0]?.[0]).toEqual({ name: 'fetch_page', arguments: { url: 'https://example.test', prompt: 'synthetic question' } });
    expect(await running.stop()).toBe(true);
});
it('refuses missing tools and incompatible schemas instead of silently changing web arguments', async () => {
    await expect(piiWebTools(host().client, 'host', { WebSearch: 'missing' })).rejects.toThrow('pii-web-incompatible');
    const wrong = [{ ...catalogue[1], inputSchema: { type: 'object', properties: { query: { type: 'number' } }, required: ['query'] } }];
    await expect(piiWebTools(host(wrong).client, 'host', { WebSearch: 'search_web' })).rejects.toThrow('pii-web-incompatible');
    const needsKey = [{ ...catalogue[1], inputSchema: { ...catalogue[1].inputSchema, required: ['query', 'api_key'] } }];
    await expect(piiWebTools(host(needsKey).client, 'host', { WebSearch: 'search_web' })).rejects.toThrow('pii-web-incompatible');
});
it('does not silently drop requested domain filters unsupported by the selected backend', async () => {
    const { client, callTool } = host();
    const [search] = await piiWebTools(client, 'host', { WebSearch: 'search_web' });
    search.definition.inputSchema.properties!.allowed_domains = { type: 'array', items: { type: 'string' } };
    expect((await search.start({ query: 'synthetic', allowed_domains: ['example.test'] }, new AbortController().signal).result).isError).toBe(true);
    expect(callTool).not.toHaveBeenCalled();
});

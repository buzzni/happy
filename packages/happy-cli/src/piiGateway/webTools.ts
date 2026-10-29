import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { PiiHostTool } from './toolBroker';
import { piiMcpTools } from './mcpTools';
type WebName = 'WebFetch' | 'WebSearch';
const fields = { WebFetch: ['url', 'prompt'], WebSearch: ['query', 'allowed_domains', 'blocked_domains'] } as const;
const required = { WebFetch: ['url', 'prompt'], WebSearch: ['query'] } as const;
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const denied = () => ({ result: Promise.resolve({ isError: true, content: [{ type: 'text' as const, text: 'pii-web-incompatible' }] }), stop: async () => true });
/** Explicit host configuration only: no provider-selected backend, fallback search service or new credential.
 * This adapts MCP input/result contracts, not Claude-native ranking, billing or summarization semantics.
 * Policy keeps the remote MCP identity so aliasing cannot borrow native WebSearch permissions.
 */
export async function piiWebTools(client: Client, serverName: string, bindings: Partial<Record<WebName, string>>): Promise<PiiHostTool[]> {
    if (!object(bindings) || Object.keys(bindings).some(name => !Object.hasOwn(fields, name))) throw new Error('pii-web-incompatible');
    const selected = structuredClone(bindings);
    const tools = await piiMcpTools(client, serverName);
    return Object.entries(selected).map(([key, target]) => {
        const name = key as WebName;
        const tool = tools.find(tool => tool.policyName === `mcp__${serverName}__${target}`);
        if (!target || !tool) throw new Error('pii-web-incompatible');
        const schema = tool.definition.inputSchema;
        const properties = object(schema.properties) ? schema.properties : {};
        if (required[name].some(field => !object(properties[field]) || properties[field].type !== 'string')
            || !Array.isArray(schema.required) || required[name].some(field => !schema.required!.includes(field))
            || schema.required.some(field => !(fields[name] as readonly string[]).includes(field))) throw new Error('pii-web-incompatible');
        const exposed = Object.fromEntries(Object.entries(properties).filter(([field]) => (fields[name] as readonly string[]).includes(field)));
        for (const field of ['allowed_domains', 'blocked_domains']) {
            const spec = exposed[field];
            if (spec !== undefined && (!object(spec) || spec.type !== 'array' || !object(spec.items) || spec.items.type !== 'string')) throw new Error('pii-web-incompatible');
        }
        return { ...tool, definition: { ...tool.definition, name,
            inputSchema: { type: 'object' as const, properties: structuredClone(exposed), required: [...required[name]], additionalProperties: false } },
            start(args, signal) {
                if (Object.keys(args).some(field => !Object.hasOwn(exposed, field))
                    || required[name].some(field => typeof args[field] !== 'string' || !args[field] || (args[field] as string).length > 100_000)) return denied();
                for (const field of ['allowed_domains', 'blocked_domains']) {
                    const domains = args[field];
                    if (domains !== undefined && (!Array.isArray(domains) || domains.length > 100 || domains.some(domain => typeof domain !== 'string' || !/^[a-z0-9.-]{1,253}$/i.test(domain)))) return denied();
                }
                if (args.allowed_domains !== undefined && args.blocked_domains !== undefined) return denied();
                if (name === 'WebFetch') {
                    try { const url = new URL(args.url as string); if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return denied(); }
                    catch { return denied(); }
                }
                return tool.start(structuredClone(args), signal);
            } };
    });
}

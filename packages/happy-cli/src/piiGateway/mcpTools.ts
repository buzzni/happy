import { createHash } from 'node:crypto';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { CallToolResultSchema, type Tool } from '@modelcontextprotocol/sdk/types.js';
import type { PiiHostTool } from './toolBroker';

/** The host supplies an already authenticated client using the original transport/proxy.
 * Neither upstream credentials nor transport configuration cross into the provider.
 * Works with the existing HTTP, SSE and stdio Client transports without reimplementing OAuth.
 */
export async function piiMcpTools(client: Client, serverName: string, timeoutMs = 120_000): Promise<PiiHostTool[]> {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) throw new Error('pii-mcp-config');
    if (!serverName || serverName.length > 256) throw new Error('pii-mcp-config');
    const found = new Map<string, Tool>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
        const page = await client.listTools(cursor ? { cursor } : undefined);
        for (const tool of page.tools) {
            if (found.has(tool.name) || found.size >= 10_000) throw new Error('pii-mcp-catalogue');
            found.set(tool.name, structuredClone(tool));
        }
        cursor = page.nextCursor;
        if (cursor && cursors.has(cursor)) throw new Error('pii-mcp-catalogue');
        if (cursor) cursors.add(cursor);
        if (cursors.size > 1000) throw new Error('pii-mcp-catalogue');
    } while (cursor);
    return [...found.values()].map(tool => {
        const policyName = `mcp__${serverName}__${tool.name}`;
        // Stable, collision-resistant names survive catalogue reorder and long remote names.
        const name = 'remote_' + createHash('sha256').update(JSON.stringify([serverName, tool.name])).digest('hex').slice(0, 48);
        return { definition: { ...tool, name }, policyName,
            start(args, signal) {
                const controller = new AbortController();
                const abort = () => controller.abort();
                signal.addEventListener('abort', abort, { once: true });
                if (signal.aborted) controller.abort();
                let completed = false;
                const result = client.callTool({ name: tool.name, arguments: args }, CallToolResultSchema, { signal: controller.signal, timeout: timeoutMs, maxTotalTimeout: timeoutMs })
                    .then(value => { const parsed = CallToolResultSchema.parse(value); completed = true; return parsed; })
                    .finally(() => signal.removeEventListener('abort', abort));
                return { result, stop: async () => {
                    controller.abort();
                    // MCP cancellation is a notification, not proof that a remote side effect ended.
                    // Fence this session on uncertain termination; never retry the call automatically.
                    return completed;
                } };
            } };
    });
}

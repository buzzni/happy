import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import type { ReadFileProof, ReadProofResolver } from '../pii/readContext';
import type { PiiHostTool } from './toolBroker';

/** Execute must be the host-owned isolated reader, not a provider callback or RPC claim. */
export function createPiiReadTool(execute: (input: { filePath: string; offset: number; limit: number; signal: AbortSignal }) => Promise<{ text: string; proof: ReadFileProof }>) {
    const receipts = new Map<string, { proof: ReadFileProof; hash: string }>();
    const used = new Set<string>();
    const active = new Set<Promise<unknown>>();
    const lifetime = new AbortController();
    const hash = (text: string) => createHash('sha256').update(text).digest('hex');
    const resolve: ReadProofResolver = (id, path, text) => {
        const entry = receipts.get(id);
        return !lifetime.signal.aborted && entry?.proof.path === path && entry.hash === hash(text) ? { ...entry.proof } : undefined;
    };
    const tool: PiiHostTool = {
        definition: { name: 'Read', description: 'Read a bounded UTF-8 text slice inside the required sandbox.', inputSchema: { type: 'object', properties: { file_path: { type: 'string' }, offset: { type: 'integer', minimum: 1 }, limit: { type: 'integer', minimum: 1, maximum: 10000 } }, required: ['file_path'], additionalProperties: false } },
        policyName: 'Read',
        start(args, signal, context) {
            const controller = new AbortController();
            const abort = () => controller.abort();
            signal.addEventListener('abort', abort, { once: true });
            lifetime.signal.addEventListener('abort', abort, { once: true });
            let settled = false;
            const result = (async () => {
                const id = context?.toolUseId, offset = args.offset ?? 1, limit = args.limit ?? 2000;
                if (signal.aborted || lifetime.signal.aborted || !id || !/^[A-Za-z0-9_-]{1,256}$/.test(id) || used.has(id) || used.size >= 4096
                    || typeof args.file_path !== 'string' || !isAbsolute(args.file_path)
                    || !Number.isSafeInteger(offset) || Number(offset) < 1 || !Number.isSafeInteger(limit) || Number(limit) < 1 || Number(limit) > 10000
                    || Object.keys(args).some(key => !['file_path', 'offset', 'limit'].includes(key))) throw new Error('pii-read-unavailable');
                used.add(id);
                const value = await execute({ filePath: args.file_path, offset: Number(offset), limit: Number(limit), signal: controller.signal });
                if (controller.signal.aborted || value.proof.path !== args.file_path || !value.proof.identity || !value.proof.version) throw new Error('pii-read-unavailable');
                receipts.set(id, { proof: { ...value.proof }, hash: hash(value.text) });
                return { content: [{ type: 'text' as const, text: value.text }] };
            })().finally(() => { settled = true; signal.removeEventListener('abort', abort); lifetime.signal.removeEventListener('abort', abort); });
            active.add(result); void result.finally(() => active.delete(result)).catch(() => {});
            return { result, stop: async () => { abort(); await result.catch(() => {}); return settled; } };
        },
        async close() { lifetime.abort(); receipts.clear(); await Promise.allSettled([...active]); return true; },
    };
    return { tool, resolve };
}

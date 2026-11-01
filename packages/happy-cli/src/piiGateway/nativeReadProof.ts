import { createHash } from 'node:crypto';
import type { ReadFileProof, ReadProofResolver } from '../pii/readContext';
import type { PiiHostTool } from './toolBroker';

type Inspect = (input: { filePath: string; offset: number; limit: number; signal: AbortSignal }) => Promise<{ text: string; proof: ReadFileProof }>;
/** Preserve native Read/cache semantics; attest text only when independent isolated
 * reads bracket the native call with the same identity, version and returned slice. */
export function bindNativeReadProof(native: PiiHostTool, inspect: Inspect) {
    const receipts = new Map<string, { proof: ReadFileProof; hash: string }>();
    const used = new Set<string>(), pending = new Set<Promise<unknown>>();
    const lifetime = new AbortController();
    const hash = (text: string) => createHash('sha256').update(text).digest('hex');
    const resolve: ReadProofResolver = (id, path, text) => {
        const entry = receipts.get(id);
        return !lifetime.signal.aborted && entry?.proof.path === path && entry.hash === hash(text) ? { ...entry.proof } : undefined;
    };
    const tool: PiiHostTool = { ...native, start(args, signal, context) {
        const controller = new AbortController(), abort = () => controller.abort();
        signal.addEventListener('abort', abort, { once: true });
        lifetime.signal.addEventListener('abort', abort, { once: true });
        let job: ReturnType<PiiHostTool['start']> | undefined;
        const result = (async () => {
            const id = context?.toolUseId;
            if (signal.aborted || lifetime.signal.aborted || !id || !/^[A-Za-z0-9_-]{1,256}$/.test(id) || used.has(id) || used.size >= 4096) throw new Error('pii-read-unavailable');
            used.add(id);
            const input = { filePath: args.file_path as string, offset: (args.offset ?? 1) as number, limit: (args.limit ?? 2000) as number, signal: controller.signal };
            // PDF/image/large/non-text reads retain native behavior, but never gain text proof.
            const before = await inspect(input).catch(() => undefined);
            if (controller.signal.aborted) throw new Error('pii-read-unavailable');
            job = native.start(args, controller.signal, context);
            const value = await job.result;
            const after = before && !value.isError ? await inspect(input).catch(() => undefined) : undefined;
            if (controller.signal.aborted) throw new Error('pii-read-unavailable');
            const first = value.content[0];
            if (before && after && before.proof.path === input.filePath && after.proof.path === input.filePath
                && before.proof.identity === after.proof.identity && before.proof.version === after.proof.version
                && before.text === after.text && first?.type === 'text' && typeof first.text === 'string') {
                try {
                    const nativeResult = JSON.parse(first.text);
                    if (nativeResult.type === 'text' && nativeResult.file?.filePath === input.filePath
                        && nativeResult.file.content === after.text && nativeResult.file.startLine === input.offset) {
                        receipts.set(id, { proof: { ...after.proof }, hash: hash(first.text) });
                    }
                } catch { /* Unknown native output never becomes file evidence. */ }
            }
            return value;
        })().finally(() => { signal.removeEventListener('abort', abort); lifetime.signal.removeEventListener('abort', abort); });
        pending.add(result); void result.finally(() => pending.delete(result)).catch(() => {});
        return { result, stop: async () => { abort(); const stopped = job ? await job.stop() : true; await result.catch(() => {}); return stopped; } };
    }, async close() { lifetime.abort(); receipts.clear(); await Promise.allSettled([...pending]); return true; } };
    return { tool, resolve };
}

import { z } from 'zod';
import type { PiiOneShotResult } from '../piiGateway/oneShot';

const id = z.string().min(1).max(256).refine(value => !value.includes('\0'));
const receipt = z.unknown().refine(value => {
    try { return value !== null && typeof value === 'object' && Buffer.byteLength(JSON.stringify(value)) <= 16_384; } catch { return false; }
});
const scope = z.object({ projectId: id, cwd: z.string().min(1).max(8192).refine(value => !value.includes('\0')),
    sessionId: id.optional(), confirmedReceipt: receipt.optional(),
}).strict();
const request = scope.extend({ runId: z.string().regex(/^[A-Za-z0-9]{1,128}$/), prompt: z.string().min(1).max(512 * 1024)
    .refine(value => !!value.trim() && Buffer.byteLength(value) <= 512 * 1024),
    model: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/).default('sonnet'),
    timeoutSeconds: z.number().int().min(1).max(120).default(80),
}).strict();
const cancel = request.pick({ projectId: true, runId: true }).strict();
type Request = z.infer<typeof request>;
type Scope = z.infer<typeof scope>;
type Result = PiiOneShotResult | { ok: false; code: 'unavailable' | 'busy' };
interface Options<Binding> {
    /** Private host-only R2 admission. Must refresh and hold canonical project/credential authority through work. */
    admit<T>(scope: Scope, work: (binding: Binding) => Promise<T>): Promise<T>;
    execute(input: Request & { signal: AbortSignal }, binding: Binding): Promise<PiiOneShotResult>;
    maxConcurrent?: number;
}
const result = z.union([z.object({ ok: z.literal(true), text: z.string().min(1).max(262_144)
    .refine(value => Buffer.byteLength(value) <= 262_144) }),
    z.object({ ok: z.literal(false), code: z.enum(['invalid-request', 'generation-failed', 'cancelled', 'timeout', 'cleanup-unconfirmed']) })]);

/** Raw encrypted requests can choose content/scope, never provider env, gateway route or an execution mode. */
export function createPiiOneShotRpc<Binding = void>(options: Options<Binding>) {
    const running = new Map<string, AbortController>();
    const limit = options.maxConcurrent ?? 2;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 8) throw new Error('pii-one-shot-invalid-capacity');
    let available = true;
    let paused = false, closed = false;
    const flights = new Set<Promise<Result>>();
    let closing: Promise<boolean> | undefined;
    const accepting = () => available && !paused && !closed;
    const pause = () => { paused = true; for (const controller of running.values()) controller.abort(); };
    const key = (value: { projectId: string; runId: string }) => JSON.stringify([value.projectId, value.runId]);
    return {
        activeCount: () => running.size,
        pause,
        reopen: () => { if (closed || !available || running.size) return false; paused = false; return true; },
        close: (): Promise<boolean> => {
            if (closing) return closing;
            closed = true; pause();
            closing = (async () => {
                let timer: ReturnType<typeof setTimeout> | undefined;
                try {
                    return await Promise.race([Promise.allSettled([...flights]).then(() => available && running.size === 0),
                        new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), 6000); })]);
                } finally { clearTimeout(timer); }
            })();
            return closing;
        },
        capabilities: async (raw: unknown): Promise<{ piiOneShotV1: boolean }> => {
            const parsed = scope.safeParse(raw);
            if (!accepting() || !parsed.success) return { piiOneShotV1: false };
            try { return await options.admit(parsed.data, async () => ({ piiOneShotV1: accepting() })); }
            catch { return { piiOneShotV1: false }; }
        },
        generate: async (raw: unknown): Promise<Result> => {
            const parsed = request.safeParse(raw);
            if (!parsed.success) return { ok: false, code: 'invalid-request' };
            if (!accepting()) return { ok: false, code: 'unavailable' };
            const value = parsed.data, operation = key(value);
            if (running.has(operation) || running.size >= limit) return { ok: false, code: 'busy' };
            const controller = new AbortController(); running.set(operation, controller);
            let timedOut = false, started = false;
            const timer = setTimeout(() => { timedOut = true; controller.abort(); }, value.timeoutSeconds * 1000);
            let onAbort!: () => void;
            const stopped = new Promise<Result>(resolve => {
                onAbort = () => resolve({ ok: false, code: timedOut ? 'timeout' : 'cancelled' });
                controller.signal.addEventListener('abort', onAbort, { once: true });
            });
            const work = Promise.resolve().then(async (): Promise<Result> => {
                try {
                    const { projectId, cwd, sessionId, confirmedReceipt } = value;
                    const answer = await options.admit({ projectId, cwd, sessionId, confirmedReceipt }, async (binding): Promise<PiiOneShotResult> => {
                        if (controller.signal.aborted) return { ok: false, code: 'cancelled' };
                        started = true;
                        return options.execute({ ...value, signal: controller.signal }, binding);
                    });
                    const safe = result.parse(answer);
                    if (!safe.ok && safe.code === 'cleanup-unconfirmed') available = false;
                    if (controller.signal.aborted && safe.ok) return { ok: false, code: 'cancelled' };
                    return safe;
                } catch {
                    if (started) available = false;
                    return { ok: false, code: started ? 'cleanup-unconfirmed' : 'unavailable' };
                } finally { running.delete(operation); }
            });
            flights.add(work); void work.finally(() => flights.delete(work)).catch(() => {});
            // Cancellation answers promptly, but cannot free capacity until actual admission/cleanup settles.
            try { return await Promise.race([work, stopped]); }
            finally { clearTimeout(timer); controller.signal.removeEventListener('abort', onAbort); }
        },
        cancel: async (raw: unknown): Promise<{ accepted: boolean }> => {
            const parsed = cancel.safeParse(raw); if (!parsed.success) return { accepted: false };
            const controller = running.get(key(parsed.data)); controller?.abort();
            return { accepted: !!controller };
        },
    };
}
export type PiiOneShotRpc = ReturnType<typeof createPiiOneShotRpc>;
/** No implementation means a negative capability only. Positive support still requires per-request admission. */
export function registerPiiOneShotRpc(register: (method: string, handler: (raw: unknown) => Promise<unknown>, policy?: { customerBound?: boolean }) => void, rpc?: PiiOneShotRpc): void {
    register('pii:one-shot-capabilities', raw => rpc?.capabilities(raw) ?? Promise.resolve({ piiOneShotV1: false }));
    if (!rpc) return;
    register('pii:generate-text', rpc.generate, { customerBound: true });
    register('pii:cancel-text', rpc.cancel, { customerBound: true });
}

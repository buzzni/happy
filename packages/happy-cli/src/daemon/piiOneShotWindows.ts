import { realpath } from 'node:fs/promises';
import { runPiiHostOneShot, type PiiOneShotResult } from '../piiGateway/oneShot';
import { PII_ONE_SHOT_COMMAND, takeStandaloneLaunchBootstrap, type PiiOneShotRequest } from './standaloneLaunchProtocol';
import { SessionLaunchControl } from '../sessionDrain/sessionLaunchControl';
import { classifyNativeReceipt, StandaloneLaunchFailure, type NativeReceipt } from './standaloneSessionOwner';
import type { PiiOneShotLaunchBinding } from './standaloneLaunchControl';

type ExecutionInput = Parameters<typeof runPiiHostOneShot>[0];
type Prepared = { resume(): void | Promise<void>; cancelBeforeResume?(): void; terminate?(): Promise<void>; exit: Promise<NativeReceipt> };
export interface WindowsPiiOneShotOwner {
    accepting(): boolean;
    prepare(input: { args: string[]; cwd: string; env: NodeJS.ProcessEnv; piiOneShot: PiiOneShotLaunchBinding }): Promise<Prepared>;
}

/**
 * Windows has no POSIX process group to reap the provider, so the provider runs inside a dedicated
 * Job-root child and only the native receipt's empty Job proves cleanup. The prompt and result
 * cross the authenticated launch channel, never the environment; the selected credential reaches
 * the child environment as for a session launch. Each provider model request waits for a fresh
 * daemon authority check over the same channel.
 */
export function createWindowsPiiOneShotExecutor(deps: { owner: WindowsPiiOneShotOwner; noProcess(error: unknown): boolean; graceMs?: number }) {
    return async (input: ExecutionInput): Promise<PiiOneShotResult> => {
        const timeoutMs = input.timeoutMs ?? 80_000;
        if (input.signal?.aborted || !deps.owner.accepting()) return { ok: false, code: input.signal?.aborted ? 'cancelled' : 'generation-failed' };
        let child: PiiOneShotResult | undefined, timedOut = false, resumed = false, closed = false, stopping = false;
        const request: PiiOneShotRequest = { version: 1, cwd: input.cwd, prompt: input.prompt, model: input.model, timeoutMs };
        let prepared: Prepared;
        try {
            prepared = await deps.owner.prepare({ args: [PII_ONE_SHOT_COMMAND], cwd: input.cwd, env: { ...input.environment }, piiOneShot: {
                request, settle: result => { child ??= result; },
                verify: async () => {
                    if (closed || input.signal?.aborted || timedOut) throw new Error('pii-one-shot-closed');
                    await input.beforeModelRequest?.();
                    if (closed || input.signal?.aborted || timedOut) throw new Error('pii-one-shot-closed');
                },
            } });
        } catch (error) {
            // A rolled-back or never-created root is known; anything else may still own a process.
            return { ok: false, code: error instanceof StandaloneLaunchFailure || deps.noProcess(error) ? 'generation-failed' : 'cleanup-unconfirmed' };
        }
        const exit = prepared.exit;
        // The owner may lose the exit channel before resume acknowledges the Job.
        void exit.catch(() => {});
        const stop = () => {
            if (stopping) return;
            stopping = true;
            if (!resumed) { prepared.cancelBeforeResume?.(); return; }
            // An undeliverable stop leaves cleanup unproven.
            void Promise.resolve().then(() => prepared.terminate?.()).catch(() => {});
        };
        const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs + (deps.graceMs ?? 15_000));
        input.signal?.addEventListener('abort', stop, { once: true });
        let receipt: NativeReceipt;
        try {
            if (input.signal?.aborted) stop();
            else { resumed = true; await prepared.resume(); }
            receipt = await exit;
        } catch {
            closed = true;
            stop();
            return { ok: false, code: 'cleanup-unconfirmed' };
        } finally {
            closed = true;
            clearTimeout(timer); input.signal?.removeEventListener('abort', stop);
        }
        const outcome = classifyNativeReceipt(receipt);
        if (!outcome || !receipt.jobEmpty) return { ok: false, code: 'cleanup-unconfirmed' };
        if (input.signal?.aborted) return { ok: false, code: 'cancelled' };
        if (timedOut) return { ok: false, code: 'timeout' };
        const value = child as PiiOneShotResult | undefined;
        if (outcome.kind !== 'ended' || outcome.rootExit !== 0 || !value) return { ok: false, code: 'generation-failed' };
        // The empty Job proves the provider tree and the child's gateway are gone.
        return !value.ok && value.code === 'cleanup-unconfirmed' ? { ok: false, code: 'generation-failed' } : value;
    };
}

interface ChildControl {
    takePiiOneShot(): PiiOneShotRequest | undefined;
    verifyPiiOneShot(): Promise<void>;
    sendPiiOneShotResult(result: PiiOneShotResult): Promise<void>;
    close(): void;
}
/** The Job-root child: one request in, one result out. Exit status only reports channel delivery. */
export async function runPiiOneShotChild(deps: { connect(): Promise<ChildControl>; run(input: ExecutionInput): Promise<PiiOneShotResult>;
    cwd(): string; environment: NodeJS.ProcessEnv }): Promise<number> {
    let control: ChildControl;
    try { control = await deps.connect(); } catch { return 2; }
    try {
        const request = control.takePiiOneShot();
        const here = await realpath(deps.cwd()).catch(() => undefined);
        const result = !request || !here || await realpath(request.cwd).catch(() => undefined) !== here
            ? { ok: false as const, code: 'invalid-request' as const }
            : await deps.run({ cwd: here, prompt: request.prompt, model: request.model, timeoutMs: request.timeoutMs,
                environment: deps.environment, beforeModelRequest: () => control.verifyPiiOneShot() });
        await control.sendPiiOneShotResult(result);
        return 0;
    } catch { return 2; } finally { control.close(); }
}

/** CLI entry (`pii-one-shot`): without the daemon's authenticated bootstrap nothing runs. */
export async function runPiiOneShotChildProcess(): Promise<number> {
    const bootstrap = takeStandaloneLaunchBootstrap(process.env);
    if (!bootstrap) return 2;
    return runPiiOneShotChild({ connect: () => SessionLaunchControl.connect(bootstrap, { oneShot: true }), run: runPiiHostOneShot,
        cwd: () => process.cwd(), environment: process.env });
}

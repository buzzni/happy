import { randomUUID } from 'node:crypto';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { createPiiShellTool } from './shellTools';
import type { PiiHostTool } from './toolBroker';

type Options = Parameters<typeof createPiiShellTool>[0];
type Job = { status: 'running' | 'completed' | 'stopped' | 'failed'; result?: CallToolResult;
    done: Promise<void>; stop(): Promise<boolean> };
const answer = (body: unknown, isError = false): CallToolResult => ({ isError, content: [{ type: 'text', text: JSON.stringify(body) }] });
const invalid = () => answer({ error: 'pii-task-unavailable' }, true);

/** Session-owned tasks. Results stay in host memory and never become public output files. */
export function createPiiBackgroundShellTools(input: Options): PiiHostTool[] {
    const options = structuredClone(input), foreground = createPiiShellTool(options);
    const jobs = new Map<string, Job>(), failed = new AbortController();
    let closed = false, closing: Promise<boolean> | undefined;
    const close = () => closing ??= (async () => {
        closed = true;
        const results = await Promise.allSettled([...jobs.values()].map(job => job.stop()));
        return results.every(result => result.status === 'fulfilled' && result.value) && !failed.signal.aborted;
    })();
    const shell: PiiHostTool = { ...foreground, signal: failed.signal, close,
        definition: { ...foreground.definition, description: 'Run a command; background tasks remain owned by this protected session.', inputSchema: {
            ...foreground.definition.inputSchema, properties: { ...foreground.definition.inputSchema.properties, run_in_background: { type: 'boolean' } },
        } },
        start(args, signal) {
            if (closed || failed.signal.aborted || signal.aborted || (args.run_in_background !== undefined && typeof args.run_in_background !== 'boolean')) return { result: Promise.resolve(invalid()), stop: async () => true };
            const { run_in_background, ...command } = args;
            if (!run_in_background) {
                const running = foreground.start(command, signal);
                return { ...running, result: running.result.catch(error => { failed.abort(); throw error; }) };
            }
            const mandatory = options.sandbox === 'required' && options.kind === 'bash' && options.mandatoryConfig?.enabled && process.platform === 'linux';
            if ((!mandatory && options.sandbox !== 'disabled') || (!mandatory && process.platform !== 'win32' && !(process.platform === 'linux' && options.linuxLauncher) && options.allowUncontainedPosixForProbe !== true)
                || (process.platform === 'win32' && !options.windowsLauncher)
                || typeof command.command !== 'string' || !command.command || command.command.length > 1024 * 1024
                || Object.keys(command).some(key => !['command', 'timeout'].includes(key))
                || (command.timeout !== undefined && (!Number.isSafeInteger(command.timeout) || Number(command.timeout) <= 0))) return { result: Promise.resolve(invalid()), stop: async () => true };
            // Bound retained outputs as well as running processes. Never evict a running task.
            if (jobs.size >= 64) {
                const completed = [...jobs].find(([, job]) => job.status !== 'running');
                if (completed) jobs.delete(completed[0]);
                else return { result: Promise.resolve(invalid()), stop: async () => true };
            }
            const id = randomUUID(), controller = new AbortController();
            const running = createPiiShellTool({ ...options, cwd: foreground.currentDirectory() }).start(command, controller.signal);
            let stopping: Promise<boolean> | undefined, settled = false, terminationKnown = false;
            const job: Job = { status: 'running', done: Promise.resolve(), stop: () => stopping ??= (async () => {
                if (settled) return terminationKnown;
                controller.abort();
                const proven = await running.stop();
                if (!proven) { job.status = 'failed'; failed.abort(); return false; }
                await job.done;
                job.status = 'stopped'; return true;
            })() };
            jobs.set(id, job);
            job.done = running.result.then(result => {
                settled = true; terminationKnown = true; job.result = result;
                job.status = result.isError ? 'failed' : 'completed';
            }, () => { settled = true; job.status = 'failed'; failed.abort(); });
            return { result: Promise.resolve(answer({ task_id: id, status: 'running' })), stop: job.stop };
        } };
    const task = (name: 'TaskOutput' | 'TaskStop'): PiiHostTool => ({
        definition: { name, description: name === 'TaskOutput' ? 'Read an owned background task result.' : 'Stop an owned background task.', inputSchema: {
            type: 'object', properties: { task_id: { type: 'string' }, ...(name === 'TaskOutput' ? { block: { type: 'boolean' }, timeout: { type: 'number' } } : {}) }, required: ['task_id'], additionalProperties: false,
        } }, policyName: name,
        start(args, signal) {
            const allowed = name === 'TaskOutput' ? ['task_id', 'block', 'timeout'] : ['task_id'];
            const job = typeof args.task_id === 'string' ? jobs.get(args.task_id) : undefined;
            if (closed || signal.aborted || !job || Object.keys(args).some(key => !allowed.includes(key))
                || (args.block !== undefined && typeof args.block !== 'boolean')
                || (args.timeout !== undefined && (!Number.isSafeInteger(args.timeout) || Number(args.timeout) < 0 || Number(args.timeout) > 300_000))) return { result: Promise.resolve(invalid()), stop: async () => true };
            const result = (async () => {
                if (name === 'TaskStop') {
                    if (!await job.stop()) return invalid();
                } else if (args.block === true && job.status === 'running') {
                    let timer: ReturnType<typeof setTimeout> | undefined, abort: () => void = () => {};
                    try { await Promise.race([job.done, new Promise<void>(resolve => {
                        abort = resolve; signal.addEventListener('abort', abort, { once: true });
                        timer = setTimeout(resolve, Number(args.timeout ?? 30_000));
                        if (signal.aborted) resolve();
                    })]); } finally { clearTimeout(timer); signal.removeEventListener('abort', abort); }
                }
                return answer({ task_id: args.task_id, status: job.status, ...(job.result ? { result: job.result } : {}) });
            })();
            return { result, stop: name === 'TaskStop' ? job.stop : async () => true };
        } });
    return [shell, task('TaskOutput'), task('TaskStop')];
}

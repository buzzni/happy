import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { ChildProcess } from 'node:child_process';
import type { SandboxConfig } from '../persistence';
import { prepareClaudeProcessSandbox } from '../sandbox/claudeProcessSandbox';
import { PII_SHELL_WORKER } from './shellWorker';
import type { PiiHostTool } from './toolBroker';

/** Each command retains the installed UID/filesystem/network policy and descendant supervisor. */
export function createPiiMandatoryShell(input: { cwd: string; executable: string; config: SandboxConfig }): PiiHostTool & { currentDirectory(): string } {
    const config = structuredClone(input.config);
    const root = resolve(input.cwd);
    let cwd = input.cwd, busy = false, fenced = false;
    const invalid = () => ({ isError: true, content: [{ type: 'text' as const, text: 'pii-shell-unavailable' }] });
    return {
        currentDirectory: () => cwd, policyName: 'Bash',
        definition: { name: 'Bash', description: 'Execute Bash inside the mandatory UID sandbox.', inputSchema: { type: 'object', properties: { command: { type: 'string' }, timeout: { type: 'integer' } }, required: ['command'], additionalProperties: false } },
        start(args, signal) {
            if (process.platform !== 'linux' || busy || fenced || signal.aborted || !config.enabled || typeof args.command !== 'string' || !args.command || args.command.length > 1024 * 1024
                || Object.keys(args).some(key => !['command','timeout'].includes(key)) || (args.timeout !== undefined && (!Number.isSafeInteger(args.timeout) || Number(args.timeout) <= 0))) return { result: Promise.resolve(invalid()), stop: async () => true };
            busy = true;
            const controller = new AbortController();
            const abort = () => controller.abort();
            signal.addEventListener('abort', abort, { once: true });
            let child: ChildProcess | undefined, sandbox: Awaited<ReturnType<typeof prepareClaudeProcessSandbox>> | undefined;
            let exited = false, prepared = false;
            const timer = setTimeout(abort, Math.min(Number(args.timeout ?? 120000), 600000));
            const result = (async () => {
                try {
                    sandbox = await prepareClaudeProcessSandbox({ sessionPath: cwd, sandboxConfig: config }); prepared = true;
                    if (controller.signal.aborted) return invalid();
                    child = sandbox.spawn({ command: '/usr/bin/node', args: ['-e', PII_SHELL_WORKER, '--', '--pii-stdio'], cwd, env: {}, signal: controller.signal });
                    const chunks: Buffer[] = []; let bytes = 0, overflow = false;
                    child.stdout?.on('data', (chunk: Buffer) => { bytes += chunk.length; if (bytes > 1024 * 1024) { overflow = true; abort(); } else chunks.push(chunk); });
                    child.stderr?.resume();
                    const complete = new Promise<number | null>((resolve, reject) => {
                        child!.once('error', reject); child!.once('close', code => { exited = true; resolve(code); });
                    });
                    child.stdin?.on('error', abort);
                    child.stdin?.end(JSON.stringify({ kind: 'bash', executable: input.executable, cwd, command: args.command }));
                    const code = await complete;
                    if (code !== 0 || overflow || controller.signal.aborted) return invalid();
                    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                    if (typeof value.output !== 'string' || !Number.isInteger(value.exitCode) || typeof value.cwd !== 'string' || !isAbsolute(value.cwd)) throw new Error();
                    const suffix = relative(root, resolve(value.cwd));
                    if (isAbsolute(suffix) || suffix === '..' || suffix.startsWith('..' + sep)) throw new Error();
                    cwd = resolve(value.cwd);
                    return { isError: value.exitCode !== 0, content: [{ type: 'text' as const, text: JSON.stringify(value) }] };
                } catch { if (child && !exited) fenced = true; return invalid(); }
                finally {
                    clearTimeout(timer); signal.removeEventListener('abort', abort);
                    try { await sandbox?.close(); } catch { fenced = true; }
                    busy = false;
                    if (fenced) throw new Error('pii-shell-stop-unproven');
                }
            })();
            return { result, stop: async () => { abort(); await result; return !fenced && (!child || exited) && (prepared || !child); } };
        },
    };
}

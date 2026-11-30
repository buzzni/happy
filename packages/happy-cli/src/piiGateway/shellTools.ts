import { createPiiMandatoryShell } from './mandatoryShell';
import type { SandboxConfig } from '../persistence';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, realpath, rm, lstat, readFile } from 'node:fs/promises';
import { join, isAbsolute } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { PiiPrivateFiles } from '../pii/privateFiles';
import { launchWindowsSession, type WindowsSessionLaunch, WindowsSessionLaunchError } from '../daemon/windowsSessionLauncher';
import { sanitizeChildEnv } from '../utils/childEnv';
import { PII_SHELL_WORKER } from './shellWorker';
import type { PiiHostTool } from './toolBroker';

interface Options {
    kind: 'bash' | 'powershell';
    executable: string;
    cwd: string;
    privateRoot: string;
    environment: NodeJS.ProcessEnv;
    /** Caller must preserve the existing sandbox decision; unsupported wrappers fail closed. */
    sandbox: 'disabled' | 'required';
    mandatoryConfig?: SandboxConfig;
    /** Isolated synthetic probes only; a process group is not containment of escaped descendants. */
    allowUncontainedPosixForProbe?: boolean;
    /** Host-selected immutable bubblewrap artifact; the model never selects this executable. */
    linuxLauncher?: { executable: string; sha256: string };
    windowsLauncher?: { helperPath: string; helperSha256: string };
}
const resultError = () => ({ isError: true, content: [{ type: 'text' as const, text: 'pii-shell-unavailable' }] });

/** Foreground shell adapter. Activation stays closed until background and sandbox parity is accepted. */
export function createPiiShellTool(input: Options): PiiHostTool & { currentDirectory(): string } {
    if (input.sandbox === 'required' && input.kind === 'bash' && input.mandatoryConfig) return createPiiMandatoryShell({ cwd: input.cwd, executable: input.executable, config: input.mandatoryConfig });
    const options = { ...input, linuxLauncher: input.linuxLauncher && { ...input.linuxLauncher }, windowsLauncher: input.windowsLauncher && { ...input.windowsLauncher } };
    let cwd = options.cwd, busy = false, unavailable = false;
    const environment = sanitizeChildEnv(options.environment);
    for (const key of Object.keys(environment)) {
        if (/^(?:ANTHROPIC_|OPENAI_|CLAUDE_CODE_OAUTH_TOKEN$|CLAUDE_CONFIG_DIR$|SAYCODE_PROVIDER_)/i.test(key)) delete environment[key];
    }
    const name = options.kind === 'bash' ? 'Bash' : 'PowerShell';
    return { currentDirectory: () => cwd, definition: { name, description: 'Run a foreground command in the protected session host shell.',
        inputSchema: { type: 'object', properties: { command: { type: 'string' }, timeout: { type: 'number' } }, required: ['command'], additionalProperties: false } },
        policyName: name,
        start(args, signal) {
            if (busy || unavailable || (process.platform !== 'win32' && !(process.platform === 'linux' && options.linuxLauncher) && options.allowUncontainedPosixForProbe !== true) || options.sandbox !== 'disabled' || typeof args.command !== 'string' || !args.command || args.command.length > 1024 * 1024
                || Object.keys(args).some(key => !['command', 'timeout'].includes(key))
                || (args.timeout !== undefined && (!Number.isSafeInteger(args.timeout) || Number(args.timeout) <= 0))
                || (process.platform === 'win32' && !options.windowsLauncher)) return { result: Promise.resolve(resultError()), stop: async () => true };
            busy = true;
            let child: ChildProcess | undefined, native: WindowsSessionLaunch | undefined, root: string | undefined;
            let resumed = false, finished = false, nativeEntered = false, nativeSettled = false, cancelled = signal.aborted;
            let preparation: Promise<void>;
            let stopping: Promise<boolean> | undefined;
            const groupGone = () => {
                if (!child?.pid) return true;
                try { process.kill(-child.pid, 0); return false; }
                catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
            };
            const stop = (): Promise<boolean> => {
                if (stopping) return stopping;
                cancelled = true;
                stopping = Promise.resolve().then(async () => {
                    await preparation.catch(() => {});
                    if (native) {
                        try {
                            if (!nativeSettled) { if (resumed) await native.terminate(); else native.cancelBeforeResume(); }
                            return (await native.exit).jobEmpty;
                        } catch { return false; }
                    }
                    if (nativeEntered && !native) return false;
                    if (!child?.pid) return true;
                    if (!groupGone()) {
                        try { process.kill(-child.pid, 'SIGTERM'); } catch { /* Recheck below. */ }
                        for (let i = 0; i < 20 && !groupGone(); i++) await new Promise(resolve => setTimeout(resolve, 25));
                        if (!groupGone()) { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* Recheck below. */ } }
                        for (let i = 0; i < 40 && !groupGone(); i++) await new Promise(resolve => setTimeout(resolve, 25));
                    }
                    return groupGone();
                });
                return stopping;
            };
            const abort = () => { void stop().then(proven => { if (!proven) unavailable = true; }); };
            signal.addEventListener('abort', abort, { once: true });
            const timer = setTimeout(abort, Math.min(Number(args.timeout ?? 120_000), 600_000));
            let exited: Promise<void> = Promise.resolve();
            preparation = (async () => {
                const parent = new PiiPrivateFiles(options.privateRoot); await parent.ensure();
                if (cancelled) return;
                root = await mkdtemp(join(options.privateRoot, 'call-'));
                const files = new PiiPrivateFiles(root); await files.ensure();
                await files.write('worker.cjs', Buffer.from(PII_SHELL_WORKER));
                await files.write('input.json', Buffer.from(JSON.stringify({ kind: options.kind, executable: options.executable, cwd, command: args.command })));
                if (cancelled) return;
                if (process.platform === 'win32') {
                    nativeEntered = true;
                    try { native = await launchWindowsSession({ ...options.windowsLauncher!, executable: process.execPath,
                        args: [files.path('worker.cjs'), files.path('input.json')], cwd, env: environment,
                        instanceId: randomUUID(), launchId: randomUUID(), receiptPath: files.path('receipt.json') }); }
                    catch (error) { if (error instanceof WindowsSessionLaunchError) nativeEntered = false; throw error; }
                    void native.exit.then(() => { nativeSettled = true; }, () => {});
                    await native.ready;
                    if (cancelled) { native.cancelBeforeResume(); return; }
                    await native.resume(); resumed = true;
                    exited = native.exit.then(receipt => { if (receipt.rootExit !== 0 || !receipt.jobEmpty || receipt.forced || receipt.ownerTerminated) throw new Error('pii-shell-incomplete'); });
                } else {
                    let executable = process.execPath;
                    let args = [files.path('worker.cjs'), files.path('input.json')];
                    if (process.platform === 'linux' && options.linuxLauncher) {
                        const launcher = options.linuxLauncher;
                        if (!isAbsolute(launcher.executable) || !/^[a-f0-9]{64}$/i.test(launcher.sha256)) throw new Error('pii-shell-launcher');
                        const stat = await lstat(launcher.executable);
                        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 32 * 1024 * 1024 || (stat.mode & 0o022)
                            || createHash('sha256').update(await readFile(launcher.executable)).digest('hex') !== launcher.sha256.toLowerCase()) throw new Error('pii-shell-launcher');
                        executable = launcher.executable;
                        args = ['--unshare-user', '--unshare-pid', '--die-with-parent', '--new-session', '--bind', '/', '/',
                            '--proc', '/proc', '--dev-bind', '/dev', '/dev', '--cap-drop', 'ALL', '--', process.execPath, ...args];
                    }
                    if (cancelled) return;
                    child = spawn(executable, args, { cwd, env: environment, detached: true, stdio: 'ignore' });
                    exited = new Promise<void>((resolve, reject) => { child!.once('error', reject); child!.once('exit', code => { if (code === 0) resolve(); else reject(new Error('pii-shell-failed')); }); });
                }
                void exited.catch(() => {});
            })();
            const result = (async () => {
                try {
                    await preparation; await exited;
                    if (cancelled || !root || (process.platform !== 'win32' && !groupGone())) throw new Error('pii-shell-incomplete');
                    const saved = JSON.parse((await new PiiPrivateFiles(root).read('result.json', 512 * 1024)).toString());
                    if (typeof saved.cwd !== 'string' || !isAbsolute(saved.cwd) || typeof saved.output !== 'string' || !Number.isInteger(saved.exitCode)) throw new Error('pii-shell-result');
                    cwd = await realpath(saved.cwd); finished = true;
                    return { isError: saved.exitCode !== 0, content: [{ type: 'text' as const, text: JSON.stringify(saved) }] };
                } catch {
                    if (!(await stop())) { unavailable = true; throw new Error('pii-shell-stop-unproven'); }
                    return resultError();
                } finally {
                    clearTimeout(timer); signal.removeEventListener('abort', abort); busy = false;
                    if (root && (finished || (!unavailable && cancelled))) await rm(root, { recursive: true, force: true });
                }
            })();
            return { result, stop: async () => finished || await stop() };
        } };
}

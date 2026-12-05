import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { runManagedScript } from './managedScriptRunner';

const DOCKER_TIMEOUT_MS = 30_000;
const DOCKER_MAX_OUTPUT_BYTES = 1024 * 1024;

function docker(args: string[], signal?: AbortSignal): Promise<{ stdout: string }> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    // Docker CLI may wait on a plugin process that also inherits its output streams.
    const useProcessGroup = process.platform !== 'win32';
    const child = spawn('docker', args, {
      stdio: ['ignore', 'pipe', 'pipe'], detached: useProcessGroup, windowsHide: true,
    });
    let interruption: Error | undefined;
    const timer = setTimeout(() => interrupt('SCRIPT_DOCKER_TIMEOUT'), DOCKER_TIMEOUT_MS);
    timer.unref();
    const onAbort = () => interrupt('SCRIPT_DOCKER_CANCELLED');
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    function interrupt(message: string) {
      if (interruption) return;
      interruption = new Error(message);
      finish();
      child.stdout.destroy();
      child.stderr.destroy();
      if (useProcessGroup && child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
      } else {
        child.kill('SIGKILL');
      }
    }

    function collect(stream: Readable): Buffer[] {
      const chunks: Buffer[] = [];
      let bytes = 0;
      stream.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > DOCKER_MAX_OUTPUT_BYTES) interrupt('SCRIPT_DOCKER_OUTPUT_LIMIT');
        else chunks.push(chunk);
      });
      return chunks;
    }

    const stdout = collect(child.stdout);
    const stderr = collect(child.stderr);
    child.once('error', (error) => {
      finish();
      reject(interruption ?? error);
    });
    child.once('close', (code, exitSignal) => {
      finish();
      if (interruption) reject(interruption);
      else if (code === 0) resolve({ stdout: Buffer.concat(stdout).toString() });
      else reject(Object.assign(new Error(`Docker command failed (${exitSignal ?? code})`), {
        stderr: Buffer.concat(stderr).toString(),
      }));
    });
  });
}

type Owner = { ownerId: string; directory: string };

export async function recoverManagedScriptContainers(input: Owner, signal?: AbortSignal) {
  if (!/^[a-f0-9]{64}$/.test(input.ownerId)) throw new Error('SCRIPT_OWNER_INVALID');
  const filter = `label=happy.script.owner=${input.ownerId}`;
  const containers = (await docker(['ps', '-aq', '--filter', filter], signal)).stdout.trim().split(/\s+/).filter(Boolean);
  signal?.throwIfAborted();
  if (containers.length) await docker(['rm', '--force', ...containers]);
  const networks = (await docker(['network', 'ls', '-q', '--filter', filter], signal)).stdout.trim().split(/\s+/).filter(Boolean);
  for (const network of networks) {
    signal?.throwIfAborted();
    await docker(['network', 'rm', network]);
  }
  signal?.throwIfAborted();
  await mkdir(input.directory, { recursive: true, mode: 0o700 });
  // This root is dedicated to the owner. Source/secret remnants are removed only
  // after every labelled container and network has been successfully removed.
  for (const name of await readdir(input.directory)) {
    if (name.startsWith('happy-script-')) await rm(join(input.directory, name), { recursive: true, force: true });
  }
}

/** The cheap part of the preflight: a reachable Linux engine. Also used to notice a lost engine while ready. */
export async function probeManagedScriptEngine(signal?: AbortSignal) {
  if ((await docker(['info', '--format', '{{.OSType}}'], signal)).stdout.trim() !== 'linux') throw new Error('SCRIPT_LINUX_RUNTIME_REQUIRED');
}

export async function prepareManagedScriptRuntime(input: Owner & { image: string }, signal?: AbortSignal) {
  if (!/^(?:sha256:|[\w./:-]+@sha256:)[a-f0-9]{64}$/.test(input.image)) throw new Error('IMMUTABLE_IMAGE_REQUIRED');
  await probeManagedScriptEngine(signal);
  await recoverManagedScriptContainers(input, signal);
  const source = `import fs from 'node:fs';
const [major,minor]=process.versions.node.split('.').map(Number);
if(major<24||(major===24&&minor<5)||process.getuid()!==65534)throw Error('unsupported runtime');
if(fs.existsSync('/var/run/docker.sock')||fs.existsSync('/root/.happy'))throw Error('host mounted');
let readonly=false;try{fs.writeFileSync('/script-isolation-probe','x')}catch(e){readonly=e.code==='EROFS'||e.code==='EACCES'}
if(!readonly)throw Error('writable root');
console.log('SCRIPT_RUNTIME_READY');`;
  const result = await runManagedScript({ runId: 'runtime-preflight', source, ownerId: input.ownerId, temporaryRoot: input.directory,
    image: input.image, input: {}, secrets: {}, signal, action: { kind: 'script', runtime: 'node', artifactId: 'runtime-preflight',
      digest: createHash('sha256').update(source).digest('hex'), entrypoint: 'probe.mjs', args: [], timeoutSeconds: 10,
      secretRefs: {}, allowedOrigins: ['https://example.invalid'] } });
  if (result.exitCode !== 0 || result.failureCode || result.log.trim() !== 'SCRIPT_RUNTIME_READY') throw new Error('SCRIPT_RUNTIME_PREFLIGHT_FAILED');
}

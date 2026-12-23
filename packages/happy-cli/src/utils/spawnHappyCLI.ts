/**
 * Cross-platform Happy CLI spawning utility
 * 
 * ## Background
 * 
 * We built a command-line JavaScript program with the entrypoint at `dist/index.mjs`.
 * This needs to be run with `node`, but we want to hide deprecation warnings and other 
 * noise from end users by passing specific flags: `--no-warnings --no-deprecation`.
 * 
 * Users don't care about these technical details - they just want a clean experience
 * with no warning output when using Happy.
 * 
 * ## The Wrapper Strategy
 * 
 * We created a wrapper script `bin/happy.mjs` with a shebang `#!/usr/bin/env node`.
 * This allows direct execution on Unix systems and NPM automatically generates 
 * Windows-specific wrapper scripts (`happy.cmd` and `happy.ps1`) when it sees 
 * the `bin` field in package.json pointing to a JavaScript file with a shebang.
 * 
 * The wrapper script either directly execs `dist/index.mjs` with the flags we want,
 * or imports it directly if Node.js already has the right flags.
 * 
 * ## Execution Chains
 * 
 * **Unix/Linux/macOS:**
 * 1. User runs `happy` command
 * 2. Shell directly executes `bin/happy.mjs` (shebang: `#!/usr/bin/env node`)
 * 3. `bin/happy.mjs` either execs `node --no-warnings --no-deprecation dist/index.mjs` or imports `dist/index.mjs` directly
 * 
 * **Windows:**
 * 1. User runs `happy` command  
 * 2. NPM wrapper (`happy.cmd`) calls `node bin/happy.mjs`
 * 3. `bin/happy.mjs` either execs `node --no-warnings --no-deprecation dist/index.mjs` or imports `dist/index.mjs` directly
 * 
 * ## The Spawning Problem
 * 
 * When our code needs to spawn Happy cli as a subprocess (for daemon processes), 
 * we were trying to execute `bin/happy.mjs` directly. This fails on Windows 
 * because Windows doesn't understand shebangs - you get an `EFTYPE` error.
 * 
 * ## The Solution
 * 
 * Since we know exactly what needs to happen (run `dist/index.mjs` with specific 
 * Node.js flags), we can bypass all the wrapper layers and do it directly:
 * 
 * `spawn(process.execPath, ['--no-warnings', '--no-deprecation', 'dist/index.mjs', ...args])`
 * 
 * This works on all platforms and achieves the same result without any of the 
 * middleman steps that were providing workarounds for Windows vs Linux differences.
 */

import { SpawnOptions, type ChildProcess } from 'child_process';
import { spawn as crossSpawn } from 'cross-spawn';
import { randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { projectPath } from '@/projectPath';
import { SPAWN_STARTUP_LOG_DIR } from '@/ui/logHousekeeping';
import { logger } from '@/ui/logger';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, writeSync } from 'node:fs';
import { configuration } from '@/configuration';
import { isBun } from './runtime';
import { RESIDENT_MODULE_HOST_ENV, sanitizeChildEnv } from './childEnv';

type HappyCliSpawnCommand = {
  runtime: string;
  args: string[];
  entrypoint: string;
  tsconfigPath?: string;
};

type HappyCliSpawnRuntime = {
  projectRoot: string;
  execPath: string;
  execArgv: string[];
  argv: string[];
  isBunRuntime: boolean;
  isElectronRuntime: boolean;
};

function withQuietNodeFlags(execArgv: string[]): string[] {
  return [
    ...(execArgv.includes('--no-warnings') ? [] : ['--no-warnings']),
    ...(execArgv.includes('--no-deprecation') ? [] : ['--no-deprecation']),
    ...execArgv,
  ];
}

export function resolveHappyCliSpawnCommand(
  args: string[],
  runtime: HappyCliSpawnRuntime = {
    projectRoot: projectPath(),
    execPath: process.execPath,
    execArgv: process.execArgv,
    argv: process.argv,
    isBunRuntime: isBun(),
    isElectronRuntime: !!process.versions.electron,
  },
  useResident = false,
): HappyCliSpawnCommand {
  const sourceEntrypoint = join(runtime.projectRoot, 'src', 'index.ts');
  const sourceTsconfigPath = join(runtime.projectRoot, 'tsconfig.json');
  const currentEntrypoint = runtime.argv[1] ? resolve(runtime.argv[1]) : '';
  if (currentEntrypoint === resolve(sourceEntrypoint)) {
    return {
      runtime: runtime.execPath,
      args: [
        ...withQuietNodeFlags(runtime.execArgv),
        sourceEntrypoint,
        ...args,
      ],
      entrypoint: sourceEntrypoint,
      tsconfigPath: sourceTsconfigPath,
    };
  }

  const entrypoint = useResident && !runtime.isBunRuntime && !runtime.isElectronRuntime
    ? join(runtime.projectRoot, 'bin', 'happy-resident-session.mjs')
    : join(runtime.projectRoot, 'dist', 'index.mjs');
  return {
    // Stay on the Node that launched us (Desktop's bundled one): an older node earlier on PATH
    // ignores NODE_USE_SYSTEM_CA. Electron's binary is Node only under ELECTRON_RUN_AS_NODE.
    runtime: runtime.isBunRuntime ? 'bun' : runtime.isElectronRuntime ? 'node' : runtime.execPath,
    args: [
      '--no-warnings',
      '--no-deprecation',
      entrypoint,
      ...args,
    ],
    entrypoint,
  };
}

/**
 * Spawn the Happy CLI with the given arguments in a cross-platform way.
 * 
 * This function bypasses the wrapper script (bin/happy.mjs) and spawns the 
 * actual CLI entrypoint (dist/index.mjs) directly with Node.js, ensuring
 * compatibility across all platforms including Windows.
 * 
 * @param args - Arguments to pass to the Happy CLI
 * @param options - Spawn options (same as child_process.spawn)
 * @returns ChildProcess instance
 */
export function spawnHappyCLI(args: string[], options: SpawnOptions = {}): ChildProcess {
  // A daemon outlives the caller's automation worktree. Pin both startup
  // commands before even reading process.cwd(), which may already be deleted.
  if (args[0] === 'daemon' && (args[1] === 'start' || args[1] === 'start-sync')) {
    options = { ...options, cwd: homedir(), env: sanitizeChildEnv(options.env ?? process.env) };
  }
  const command = resolveHappyCliSpawnCommand(args, undefined, !!options.env?.[RESIDENT_MODULE_HOST_ENV]);

  let directory: string | URL | undefined;
  if ('cwd' in options) {
    directory = options.cwd
  } else {
    directory = process.cwd()
  }
  // Note: We're actually executing 'node' with the calculated entrypoint path below,
  // bypassing the 'happy' wrapper that would normally be found in the shell's PATH.
  // However, we log it as 'happy' here because other engineers are typically looking
  // for when "happy" was started and don't care about the underlying node process
  // details and flags we use to achieve the same result.
  const fullCommand = `happy ${args.join(' ')}`;
  logger.debug(`[SPAWN HAPPY CLI] Spawning: ${fullCommand} in ${directory}`);
  
  // Use the same Node.js flags that the wrapper script uses
  // Sanity check of the entrypoint path exists
  if (!existsSync(command.entrypoint)) {
    const errorMessage = `Entrypoint ${command.entrypoint} does not exist`;
    logger.debug(`[SPAWN HAPPY CLI] ${errorMessage}`);
    throw new Error(errorMessage);
  }

  // Use cross-spawn so `node` resolves to `node.exe` on Windows.
  // Since Node's CVE-2024-27980 hardening, child_process.spawn('node', ...)
  // on Windows no longer falls back to appending `.exe`, producing ENOENT
  // even when node is on PATH (issue #1082).
  const env = command.tsconfigPath
    ? {
        ...(options.env ?? process.env),
        TSX_TSCONFIG_PATH: (options.env as NodeJS.ProcessEnv | undefined)?.TSX_TSCONFIG_PATH ?? command.tsconfigPath,
      }
    : options.env;

  return crossSpawn(command.runtime, command.args, {
    windowsHide: true,
    ...options,
    ...(env ? { env } : {}),
  });
}

/**
 * stdio that captures a spawned Happy CLI process's pre-logger output.
 *
 * A spawned `happy` process writes to its own log file only once its logger is
 * up. Anything that kills or blocks it earlier — a half-written bundle, a
 * missing runtime — goes to stderr, and `stdio: 'ignore'` throws it away. Both
 * the 2026-08-23 and 2026-08-25 daemon outages were opaque for exactly that
 * reason.
 *
 * Falls back to 'ignore' when the file cannot be opened: losing output is
 * better than blocking a daemon start.
 */
export function captureSpawnOutputStdio(logFileName: string, marker: string): SpawnOptions['stdio'] {
  try {
    const path = join(configuration.logsDir, logFileName)
    mkdirSync(dirname(path), { recursive: true })
    const fd = openSync(path, 'a')
    // One file accumulates every spawn on this machine. Without a marker the
    // reader cannot tell which spawn produced an orphaned stderr blob.
    writeSync(fd, `\n--- ${marker} at ${new Date().toISOString()} ---\n`)
    return ['ignore', fd, fd]
  } catch (error) {
    logger.debug(`[SPAWN HAPPY CLI] Could not open ${logFileName}; spawning without captured output: ${error}`)
    return 'ignore'
  }
}

/**
 * A log file name for one spawn only. A session writes to its captured stderr for as long as it runs, so sessions
 * that share a file mix their output, and a failed start would report another session's error and folder path.
 * The files go to their own subdirectory, which log housekeeping caps separately from the shared file budget.
 */
export function ownSpawnLogFileName(prefix: string): string {
  return join(SPAWN_STARTUP_LOG_DIR, `${prefix}-${Date.now()}-${randomUUID().slice(0, 8)}.log`)
}

/** Release the parent copies of descriptors returned by captureSpawnOutputStdio after spawn. */
export function closeCapturedSpawnOutputStdio(stdio: SpawnOptions['stdio']): void {
  if (!Array.isArray(stdio)) return
  for (const fd of new Set(stdio.filter((entry): entry is number => typeof entry === 'number'))) {
    try { closeSync(fd) } catch { /* child already inherited it or it was already closed */ }
  }
}

/** Read only the tail of a captured spawn log for an immediate startup error. */
export function readCapturedSpawnOutputTail(logFileName: string, maxBytes = 4_000): string | undefined {
  try {
    const path = join(configuration.logsDir, logFileName)
    const size = statSync(path).size
    const raw = readFileSync(path, 'utf8')
    return raw.slice(Math.max(0, raw.length - Math.min(maxBytes, size)))
  } catch {
    return undefined
  }
}

/**
 * Spawn a detached Happy CLI command and wait for it to CONFIRM it did its job,
 * by exiting zero.
 *
 * WHY exit code and not the `spawn` event: on 2026-08-25 a daemon handoff
 * spawned `happy daemon start`, saw the `spawn` event, reported success and
 * exited. But `daemon start` then polled for five seconds, never saw a daemon
 * appear, printed "Failed to start daemon" and exited 1. The old daemon was
 * already gone, so the machine had no daemon for six hours. Exec success is
 * not startup success — only the command itself knows whether it worked, and
 * `daemon start` already reports that through its exit code.
 *
 * The command must be short-lived and self-reporting; the long-lived process it
 * leaves behind (`daemon start-sync`) is detached and outlives both of us.
 *
 * A timeout resolves false, meaning "could not confirm" rather than "did not
 * start". The caller is expected to retry, which is safe: `daemon start`
 * detects an already-running daemon and reports success.
 */
export async function startDetachedHappyCLI(
  args: string[],
  {
    spawn = spawnHappyCLI,
    timeoutMs = 30_000,
    stdio = 'ignore',
  }: {
    spawn?: typeof spawnHappyCLI
    timeoutMs?: number
    stdio?: SpawnOptions['stdio']
  } = {},
): Promise<boolean> {
  const description = `happy ${args.join(' ')}`
  let child: ChildProcess
  try {
    child = spawn(args, { detached: true, stdio })
  } catch (error) {
    logger.debug(`[SPAWN HAPPY CLI] Detached start of \`${description}\` threw before starting: ${error}`)
    return false
  }

  return new Promise((resolve) => {
    let settled = false
    const finish = (started: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        child.unref()
      } catch {
        // Handle already gone — nothing to release.
      }
      resolve(started)
    }

    // NOTE: no `child.kill()`, unlike preflightInstalledHappyCLI below. Its
    // child is a throwaway probe; ours may have already left a working daemon
    // behind and merely failed to report in time. Killing it would recreate
    // the outage this function exists to prevent.
    const timer = setTimeout(() => {
      logger.debug(`[SPAWN HAPPY CLI] \`${description}\` did not confirm startup within ${timeoutMs}ms; leaving it alone`)
      finish(false)
    }, timeoutMs)

    child.once('exit', (code) => {
      if (code !== 0) {
        logger.debug(`[SPAWN HAPPY CLI] \`${description}\` reported failure with exit code ${code}`)
      }
      finish(code === 0)
    })
    child.once('error', (error) => {
      logger.debug(`[SPAWN HAPPY CLI] Detached start of \`${description}\` failed: ${error}`)
      finish(false)
    })
  })
}

/**
 * Spawn a detached Happy CLI process and wait until the OS has actually
 * started it.
 *
 * WHY the wait exists: `child_process.spawn` is asynchronous — it returns a
 * handle immediately and libuv performs the fork/exec on a later tick. A caller
 * that spawns and then calls `process.exit()` in the same tick can terminate
 * before the child is ever exec'd, and with `detached` + ignored stdio there is
 * no trace that anything was lost. That is how the 2026-08-23 daemon handoff
 * dropped its replacement: the daemon logged the spawn and its own exit in the
 * same millisecond, and no successor process ever appeared. Resolving on the
 * `spawn` event lets the caller exit only once the child exists.
 */
export async function spawnDetachedHappyCLI(
  args: string[],
  {
    spawn = spawnHappyCLI,
    timeoutMs = 10_000,
    stdio = 'ignore',
  }: {
    spawn?: typeof spawnHappyCLI
    timeoutMs?: number
    stdio?: SpawnOptions['stdio']
  } = {},
): Promise<boolean> {
  const description = `happy ${args.join(' ')}`
  let child: ChildProcess
  try {
    child = spawn(args, { detached: true, stdio })
  } catch (error) {
    logger.debug(`[SPAWN HAPPY CLI] Detached spawn of \`${description}\` threw before starting: ${error}`)
    return false
  }

  return new Promise((resolve) => {
    let settled = false
    const finish = (started: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      // Detach from our event loop either way; on failure there is nothing to
      // hold on to, and on success the child must outlive us.
      try {
        child.unref()
      } catch {
        // Handle already gone — nothing to release.
      }
      resolve(started)
    }

    // NOTE: no `child.kill()` here, unlike preflightInstalledHappyCLI below.
    // Its child is a throwaway probe; ours may be the machine's only daemon
    // that was merely slow to report. Killing it would recreate the outage
    // this function exists to prevent. A timeout here means "could not
    // confirm", not "did not start".
    const timer = setTimeout(() => {
      logger.debug(`[SPAWN HAPPY CLI] Detached spawn of \`${description}\` did not report starting within ${timeoutMs}ms; leaving it alone`)
      finish(false)
    }, timeoutMs)

    child.once('spawn', () => finish(true))
    child.once('error', (error) => {
      logger.debug(`[SPAWN HAPPY CLI] Detached spawn of \`${description}\` failed: ${error}`)
      finish(false)
    })
  })
}

export async function preflightInstalledHappyCLI({
  spawn = spawnHappyCLI,
  timeoutMs = 30_000,
}: {
  spawn?: typeof spawnHappyCLI
  timeoutMs?: number
} = {}): Promise<boolean> {
  let child: ChildProcess
  try {
    child = spawn(['daemon', 'preflight'], { stdio: 'ignore' })
  } catch {
    return false
  }

  return new Promise((resolve) => {
    let settled = false
    const finish = (ready: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(ready)
    }
    const timer = setTimeout(() => {
      child.kill()
      finish(false)
    }, timeoutMs)

    child.once('error', () => finish(false))
    child.once('exit', (code) => finish(code === 0))
  })
}

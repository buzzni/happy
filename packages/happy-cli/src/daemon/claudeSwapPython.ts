import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, normalize, resolve, sep, win32 } from 'node:path'
import { projectPath } from '@/projectPath'

/** claude-swap's own interpreter and the folder that holds its packages. */
export type ClaudeSwapPython = { python: string; sitePackages: string }

export type ClaudeSwapPythonResolver = { get(): Promise<ClaudeSwapPython | null>; peek(): ClaudeSwapPython | null; forget(): void }

/**
 * Windows: claude-swap runs through its uv environment's base python.exe rather than uv's cswap.exe.
 * Each launcher in between (cswap.exe, then the environment's python.exe) cost about 3.5 s a run under
 * security software on a customer PC, while the base interpreter gave the same output in 0.5–0.9 s
 * (2026-10-15, aplus-dev-studio-desktop specs/windows-build-support RE8). It also leaves the tool
 * folder unheld, so a reinstall does not meet a running cswap.exe (os error 5). `-P` keeps the working
 * folder off the import path, so a `claude_swap` there cannot stand in for the verified package.
 */
/**
 * aplus-dev-studio#6800: the offline enterprise CLI bundle carries its own Python and claude-swap under
 * `<bundle>/claude-swap`, recorded by the builder in `runtime.json`. The bundle root is three folders above
 * the CLI package (`<bundle>/app/packages/happy-cli`). HAPPY_CLAUDE_SWAP_RUNTIME points tests elsewhere.
 */
export function claudeSwapBundleRuntimeFile(packageRoot: string, env: Record<string, string | undefined>): string {
  return env.HAPPY_CLAUDE_SWAP_RUNTIME || resolve(packageRoot, '..', '..', '..', 'claude-swap', 'runtime.json')
}

/** The bundled interpreter and packages, or null unless the record is valid and stays inside its folder. */
export function readClaudeSwapBundle(
  runtimeFile: string,
  deps: { readFile: (file: string) => string; exists: (file: string) => boolean },
): (ClaudeSwapPython & { version: string }) | null {
  let record: unknown
  try { record = JSON.parse(deps.readFile(runtimeFile)) } catch { return null }
  if (!record || typeof record !== 'object') return null
  const { version, python, sitePackages } = record as Record<string, unknown>
  const folder = resolve(runtimeFile, '..')
  const inside = (value: unknown) => {
    if (typeof value !== 'string' || !value || isAbsolute(value)) return null
    const path = join(folder, normalize(value))
    return path.startsWith(folder + sep) ? path : null
  }
  const pythonPath = inside(python), sitePath = inside(sitePackages)
  if (typeof version !== 'string' || !pythonPath || !sitePath) return null
  return deps.exists(pythonPath) && deps.exists(join(sitePath, 'claude_swap')) ? { python: pythonPath, sitePackages: sitePath, version } : null
}

/**
 * The agent login probe and the usage script are fixed child scripts that run `cswap`. Only their environment carries
 * the bundle (aplus-dev-studio#6800): UV_TOOL_BIN_DIR puts its launchers first for the probe, which runs cswap through a
 * shell, and HAPPY_CLAUDE_SWAP_PYTHON / _SITE_PACKAGES let the usage script, which has no shell and so cannot start
 * cswap.cmd, run the bundled Python itself. The daemon's own environment, which sessions inherit, keeps uv's folder.
 */
export function withBundledClaudeSwapEnv<E extends Record<string, string | undefined>>(
  env: E,
  deps: { runtimeFile: string; readFile: (file: string) => string; exists: (file: string) => boolean } = {
    runtimeFile: claudeSwapBundleRuntimeFile(projectPath(), process.env), readFile: (file) => readFileSync(file, 'utf8'), exists: existsSync,
  },
): E {
  const bundle = readClaudeSwapBundle(deps.runtimeFile, deps)
  if (!bundle) return env
  const bin = join(dirname(deps.runtimeFile), 'bin')
  const { PYTHONHOME: _home, ...rest } = env
  return {
    ...rest,
    ...(deps.exists(join(bin, process.platform === 'win32' ? 'cswap.cmd' : 'cswap')) ? { UV_TOOL_BIN_DIR: bin } : {}),
    HAPPY_CLAUDE_SWAP_PYTHON: bundle.python,
    HAPPY_CLAUDE_SWAP_SITE_PACKAGES: bundle.sitePackages,
  } as unknown as E
}

export async function findClaudeSwapPython(
  packageName: string,
  env: Record<string, string | undefined>,
  deps: { readFile: (file: string) => Promise<string>; exists: (file: string) => boolean } = { readFile: (file) => readFile(file, 'utf8'), exists: existsSync },
): Promise<ClaudeSwapPython | null> {
  const toolDir = env.UV_TOOL_DIR || (env.APPDATA ? win32.join(env.APPDATA, 'uv', 'tools') : '')
  if (!toolDir) return null
  const environment = win32.join(toolDir, packageName)
  const home = /^home\s*=\s*(.+?)\s*$/m.exec(await deps.readFile(win32.join(environment, 'pyvenv.cfg')).catch(() => ''))?.[1]
  if (!home) return null
  const python = win32.join(home, 'python.exe'), sitePackages = win32.join(environment, 'Lib', 'site-packages')
  return deps.exists(python) && deps.exists(win32.join(sitePackages, 'claude_swap')) ? { python, sitePackages } : null
}

/** Windows Python defaults stdio to CP949/legacy codepages, which corrupts non-ASCII (e.g. Korean) JSON labels. */
const PYTHON_UTF8_ENV = { PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' } as const

/** Only claude-swap's own packages: a PC-wide PYTHONHOME or user site folder must not replace them. */
function isolatedPythonEnv(env: Record<string, string | undefined>, target: ClaudeSwapPython): Record<string, string | undefined> {
  const { PYTHONHOME: _home, ...rest } = env
  return { ...rest, ...PYTHON_UTF8_ENV, PYTHONPATH: target.sitePackages, PYTHONNOUSERSITE: '1' }
}

/** Runs `python -m claude_swap --version` once; only an interpreter that answers is used. */
export function verifyClaudeSwapPython(target: ClaudeSwapPython): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(target.python, ['-P', '-m', 'claude_swap', '--version'], { env: isolatedPythonEnv(process.env, target), timeout: 30_000, windowsHide: true },
      (error, stdout) => resolve(!error && /\d+\.\d+/.test(String(stdout))))
  })
}

/** One verified answer per daemon; synchronous spawns read the settled one, and a reinstall clears it. */
export function createClaudeSwapPythonResolver(deps: {
  platform: NodeJS.Platform
  /** A bundled claude-swap is used on every platform, and its failed check is not kept (#6800). */
  bundled?: () => boolean
  find: () => Promise<ClaudeSwapPython | null>
  verify: (target: ClaudeSwapPython) => Promise<boolean>
}): ClaudeSwapPythonResolver {
  let pending: Promise<ClaudeSwapPython | null> | null = null
  let settled: ClaudeSwapPython | null = null
  return {
    get() {
      const bundled = deps.bundled?.() === true
      if (deps.platform !== 'win32' && !bundled) return Promise.resolve(null)
      const current = pending ??= deps.find().then(async (target) => target && await deps.verify(target).catch(() => false) ? target : null, () => null)
      return current.then((target) => {
        if (pending === current) {
          settled = target
          // A first check can time out while security software scans the freshly unpacked bundle; ask again next time.
          if (!target && bundled) pending = null
        }
        return target
      })
    },
    peek: () => settled,
    forget() { pending = null; settled = null },
  }
}

export function claudeSwapLaunch(command: string, args: string[], target: ClaudeSwapPython | null, env: Record<string, string | undefined>) {
  if (command !== 'cswap') return { command, args, env }
  return target
    ? { command: target.python, args: ['-P', '-m', 'claude_swap', ...args], env: isolatedPythonEnv(env, target) }
    : { command, args, env: { ...env, ...PYTHON_UTF8_ENV } }
}

/** Routes `cswap` through the resolved Python; an `uv tool install` may replace the environment, so it is looked up again. */
export function routeClaudeSwapThroughPython<O extends { environment?: Record<string, string | undefined> }, R>(
  run: (command: string, args: string[], options?: O) => Promise<R>,
  resolver: ClaudeSwapPythonResolver,
) {
  return async (command: string, args: string[], options?: O): Promise<R> => {
    if (command === 'uv' && args[0] === 'tool' && args[1] === 'install') {
      try { return await run(command, args, options) } finally { resolver.forget() }
    }
    if (command !== 'cswap') return run(command, args, options)
    const target = await resolver.get()
    const base = (options ?? {}) as O
    const envBase = base.environment ?? process.env
    if (!target) return run(command, args, { ...base, environment: { ...envBase, ...PYTHON_UTF8_ENV } })
    return run(target.python, ['-P', '-m', 'claude_swap', ...args], { ...base, environment: isolatedPythonEnv(envBase, target) })
  }
}

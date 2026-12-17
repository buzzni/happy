import { describe, expect, it, vi } from 'vitest'
import { claudeSwapBundleRuntimeFile, claudeSwapLaunch, createClaudeSwapPythonResolver, findClaudeSwapPython, readClaudeSwapBundle, routeClaudeSwapThroughPython, withBundledClaudeSwapEnv } from './claudeSwapPython'

const appData = 'C:\\Users\\u\\AppData\\Roaming'
const environment = `${appData}\\uv\\tools\\saycode-claude-swap`
const home = `${appData}\\uv\\python\\cpython-3.14-windows-x86_64-none`
const target = { python: `${home}\\python.exe`, sitePackages: `${environment}\\Lib\\site-packages` }

function files(root = environment, present = [target.python, `${target.sitePackages}\\claude_swap`]) {
  return {
    readFile: async (file: string) => { if (file === `${root}\\pyvenv.cfg`) return `home = ${home}\r\nversion_info = 3.14.0\r\n`; throw new Error('ENOENT') },
    exists: (file: string) => present.includes(file),
  }
}

// 2026-10-15 customer PC (AhnLab): cswap.exe took 7–9 s a run, claude-swap's base python.exe 0.5–0.9 s.
describe('claude-swap through its base Python on Windows', () => {
  it("finds the uv environment's base python, honouring UV_TOOL_DIR", async () => {
    expect(await findClaudeSwapPython('saycode-claude-swap', { APPDATA: appData }, files())).toEqual(target)
    const custom = 'D:\\uv-tools\\saycode-claude-swap'
    expect(await findClaudeSwapPython('saycode-claude-swap', { APPDATA: appData, UV_TOOL_DIR: 'D:\\uv-tools' }, files(custom, [target.python, `${custom}\\Lib\\site-packages\\claude_swap`])))
      .toEqual({ python: target.python, sitePackages: `${custom}\\Lib\\site-packages` })
    expect(await findClaudeSwapPython('saycode-claude-swap', {}, files())).toBeNull()
    expect(await findClaudeSwapPython('saycode-claude-swap', { APPDATA: appData }, files(environment, [target.python]))).toBeNull()
  })

  it('verifies once per daemon, keeps the answer for synchronous spawns, and looks again after a reinstall', async () => {
    const find = vi.fn(async () => target), verify = vi.fn(async () => true)
    const resolver = createClaudeSwapPythonResolver({ platform: 'win32', find, verify })
    expect(resolver.peek()).toBeNull()
    expect(await resolver.get()).toEqual(target)
    expect(await resolver.get()).toEqual(target)
    expect(resolver.peek()).toEqual(target)
    expect(find).toHaveBeenCalledTimes(1)
    resolver.forget()
    expect(resolver.peek()).toBeNull()
    await resolver.get()
    expect(find).toHaveBeenCalledTimes(2)
    expect(await createClaudeSwapPythonResolver({ platform: 'win32', find, verify: async () => false }).get()).toBeNull()
    const elsewhere = vi.fn(async () => target)
    expect(await createClaudeSwapPythonResolver({ platform: 'darwin', find: elsewhere, verify }).get()).toBeNull()
    expect(elsewhere).not.toHaveBeenCalled()
  })

  it('runs cswap commands through that Python, and only cswap', async () => {
    const run = vi.fn(async (_command: string, _args: string[], _options?: { timeoutMs?: number; environment?: Record<string, string | undefined> }) => ({ stdout: 'ok', stderr: '' }))
    const resolver = { get: vi.fn(async () => target), peek: () => target, forget: vi.fn() }
    const routed = routeClaudeSwapThroughPython(run, resolver)
    await routed('cswap', ['list', '--json'], { timeoutMs: 5, environment: { KEEP: '1' } })
    expect(run).toHaveBeenLastCalledWith(target.python, ['-P', '-m', 'claude_swap', 'list', '--json'], { timeoutMs: 5, environment: { KEEP: '1', PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', PYTHONPATH: target.sitePackages, PYTHONNOUSERSITE: '1' } })
    await routed('uv', ['--version'])
    expect(run).toHaveBeenLastCalledWith('uv', ['--version'], undefined)
    await routed('uv', ['tool', 'install', 'saycode-claude-swap==0.27.0b4', '--force'])
    expect(resolver.forget).toHaveBeenCalledTimes(1)
    resolver.get.mockResolvedValueOnce(null as never)
    await routed('cswap', ['--version'])
    expect(run).toHaveBeenLastCalledWith('cswap', ['--version'], { environment: expect.objectContaining({ PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }) })
  })

  it('launches the long-running cswap auto through that Python when it is known', () => {
    expect(claudeSwapLaunch('cswap', ['auto', '--json'], target, { KEEP: '1' })).toEqual({ command: target.python, args: ['-P', '-m', 'claude_swap', 'auto', '--json'], env: { KEEP: '1', PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', PYTHONPATH: target.sitePackages, PYTHONNOUSERSITE: '1' } })
    expect(claudeSwapLaunch('cswap', ['auto'], null, { KEEP: '1' })).toEqual({ command: 'cswap', args: ['auto'], env: { KEEP: '1', PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' } })
  })
})

// aplus-dev-studio#6800: an offline enterprise PC gets claude-swap only from the CLI bundle, on macOS and Windows alike.
describe('claude-swap from the offline CLI bundle', () => {
  const runtimeFile = '/opt/saycode-cli/claude-swap/runtime.json'
  const bundled = { python: '/opt/saycode-cli/claude-swap/python/bin/python3.13', sitePackages: '/opt/saycode-cli/claude-swap/site-packages', version: '0.27.0b4' }
  const record = (value: unknown = { version: '0.27.0b4', python: 'python/bin/python3.13', sitePackages: 'site-packages' }) => JSON.stringify(value)
  const bundleFiles = (text = record(), present = [bundled.python, `${bundled.sitePackages}/claude_swap`]) => ({
    readFile: (file: string) => { if (file === runtimeFile) return text; throw new Error('ENOENT') },
    exists: (file: string) => present.includes(file),
  })

  it('finds the runtime the builder recorded beside the app, or the test override', () => {
    expect(claudeSwapBundleRuntimeFile('/opt/saycode-cli/app/packages/happy-cli', {})).toBe(runtimeFile)
    expect(claudeSwapBundleRuntimeFile('/opt/saycode-cli/app/packages/happy-cli', { HAPPY_CLAUDE_SWAP_RUNTIME: '/tmp/runtime.json' })).toBe('/tmp/runtime.json')
  })

  it('reads the bundled Python and packages only when the record and its files are sound', () => {
    expect(readClaudeSwapBundle(runtimeFile, bundleFiles())).toEqual(bundled)
    expect(readClaudeSwapBundle(runtimeFile, { ...bundleFiles(), readFile: () => { throw new Error('ENOENT') } })).toBeNull()
    expect(readClaudeSwapBundle(runtimeFile, bundleFiles('not json'))).toBeNull()
    expect(readClaudeSwapBundle(runtimeFile, bundleFiles(record({ version: '0.27.0b4', python: '../../usr/bin/python3', sitePackages: 'site-packages' })))).toBeNull()
    expect(readClaudeSwapBundle(runtimeFile, bundleFiles(record({ version: '0.27.0b4', python: '/usr/bin/python3', sitePackages: 'site-packages' })))).toBeNull()
    expect(readClaudeSwapBundle(runtimeFile, bundleFiles(record(), [bundled.python]))).toBeNull()
  })

  it('uses the bundled Python outside Windows too, and checks a failed first answer again', async () => {
    const find = vi.fn(async () => target)
    const verify = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true)
    const resolver = createClaudeSwapPythonResolver({ platform: 'darwin', bundled: () => true, find, verify })
    expect(await resolver.get()).toBeNull()
    expect(await resolver.get()).toEqual(target)
    expect(find).toHaveBeenCalledTimes(2)
    expect(resolver.peek()).toEqual(target)
  })

  it('hands the fixed child scripts the bundled Python and puts the launchers first on PATH', () => {
    const launcher = process.platform === 'win32' ? '/opt/saycode-cli/claude-swap/bin/cswap.cmd' : '/opt/saycode-cli/claude-swap/bin/cswap'
    const files = bundleFiles()
    expect(withBundledClaudeSwapEnv({ KEEP: '1', PYTHONHOME: '/elsewhere' }, { runtimeFile, readFile: files.readFile, exists: (file: string) => file === launcher || files.exists(file) })).toEqual({
      KEEP: '1', UV_TOOL_BIN_DIR: '/opt/saycode-cli/claude-swap/bin', HAPPY_CLAUDE_SWAP_PYTHON: bundled.python, HAPPY_CLAUDE_SWAP_SITE_PACKAGES: bundled.sitePackages,
    })
    expect(withBundledClaudeSwapEnv({ KEEP: '1' }, { runtimeFile, readFile: () => { throw new Error('ENOENT') }, exists: () => false })).toEqual({ KEEP: '1' })
  })

  it('keeps user Python settings out of the bundled interpreter', () => {
    const launch = claudeSwapLaunch('cswap', ['--version'], target, { KEEP: '1', PYTHONHOME: '/elsewhere', PYTHONPATH: '/elsewhere' })
    expect(launch.env).toMatchObject({ KEEP: '1', PYTHONPATH: target.sitePackages, PYTHONNOUSERSITE: '1' })
    expect('PYTHONHOME' in launch.env).toBe(false)
  })
})

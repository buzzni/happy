import { takeStandaloneLaunchBootstrap } from '@/daemon/standaloneLaunchProtocol'
import { authAndSetupMachineIfNeeded } from '@/ui/auth'
import { configuration } from '@/configuration'
import { readManagedStartup } from '@/managed/managedStartup'
import { logger } from '@/ui/logger'
import { extractCodexResumeFlag } from '@/codex/cliArgs'
import { extractNoSandboxFlag } from '@/utils/sandboxFlags'
import { ensureDaemonRunning } from '@/daemon/ensureDaemonRunning'
import type { PermissionMode } from '@/api/types'

export async function handleCodexCommand(args: string[]): Promise<void> {
  const standaloneLaunch = takeStandaloneLaunchBootstrap(process.env)
  let startedBy: 'daemon' | 'terminal' | undefined = undefined
  let permissionMode: PermissionMode | undefined = undefined
  let initialModel: string | undefined = undefined
  const sandboxArgs = extractNoSandboxFlag(args)
  const codexArgs = extractCodexResumeFlag(sandboxArgs.args)

  for (let i = 0; i < codexArgs.args.length; i++) {
    if (codexArgs.args[i] === '--started-by') {
      startedBy = codexArgs.args[++i] as 'daemon' | 'terminal'
    } else if (codexArgs.args[i] === '--permission-mode') {
      permissionMode = codexArgs.args[++i] as PermissionMode
    } else if (codexArgs.args[i] === '--yolo') {
      permissionMode = 'yolo'
    } else if (codexArgs.args[i] === '--model') {
      const value = codexArgs.args[++i]?.trim()
      if (!value || value.startsWith('-')) throw new Error('Codex model requires a model ID: happy codex --model <model-id>')
      initialModel = value
    }
  }

  if (standaloneLaunch && startedBy !== 'daemon') throw new Error('Standalone launch requires daemon startup')

  // The runner is the bulk of this process's code. Start loading it now so it
  // overlaps the credential and daemon checks instead of following them.
  const runner = import('@/codex/runCodex')
  runner.catch(() => {})
  // See main.ts: a managed Cloud spawn skips account auth, machine
  // registration and the daemon entirely.
  const managed = await readManagedStartup(process.env, Date.now(), configuration.serverUrl)
  if (managed && standaloneLaunch) throw new Error('Managed runtime cannot adopt a standalone launch')
  if (managed) {
    const { runCodex } = await runner
    await runCodex({
      principal: { kind: 'managed', startup: managed },
      startedBy,
      noSandbox: sandboxArgs.noSandbox,
      resumeThreadId: codexArgs.resumeThreadId ?? undefined,
      permissionMode,
      ...(initialModel ? { initialModel } : {}),
    })
    return
  }

  const { credentials } = await authAndSetupMachineIfNeeded()
  await ensureDaemonRunning()

  const { runCodex } = await runner
  logger.debug(`[timing] child runner-loaded uptime=${Math.round(process.uptime() * 1000)}ms`)
  await runCodex({
    principal: { kind: 'account', credentials },
    ...(standaloneLaunch ? { standaloneLaunch } : {}),
    startedBy,
    noSandbox: sandboxArgs.noSandbox,
    resumeThreadId: codexArgs.resumeThreadId ?? undefined,
    permissionMode,
    ...(initialModel ? { initialModel } : {}),
  })
}

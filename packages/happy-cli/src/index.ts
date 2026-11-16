#!/usr/bin/env node

/**
 * Lightweight CLI bootstrap. Agent commands must be dispatched before loading
 * the Happy runtime because provider modules have import-time side effects.
 */
import { captureStandaloneLaunchBootstrap } from './daemon/standaloneLaunchProtocol'
import { handleAgentCommand } from './commands/agentCommand'
import { loadBrowserTaskEnv } from './daemon/browserTaskEnv'

const args = process.argv.slice(2)
if (args[0] === 'daemon' && args[1] === 'start-sync') loadBrowserTaskEnv(process.env)
try { captureStandaloneLaunchBootstrap(process.env, args) }
catch { console.error('Invalid standalone launch bootstrap'); process.exit(1) }

if (args[0] === 'browser-client') {
  void import('./commands/browserClientCommand').then(async ({ handleBrowserClientCommand }) => {
    process.exitCode = await handleBrowserClientCommand(args.slice(1))
  }).catch(() => { console.error('Browser client command unavailable'); process.exitCode = 3 })
} else if (args[0] === 'agent') {
  try {
    process.exit(handleAgentCommand(args.slice(1)))
  } catch (error) {
    console.error('Error:', error instanceof Error ? error.message : 'Unknown error')
    process.exit(1)
  }
} else if (args[0] === 'pii-one-shot') {
  // Only the Windows daemon's native owner starts this, with an authenticated launch bootstrap.
  void import('./daemon/piiOneShotWindows').then(async ({ runPiiOneShotChildProcess }) => {
    process.exitCode = await runPiiOneShotChildProcess()
  }).catch(() => { process.exitCode = 2 })
} else if (args[0] === 'difficulty-routing-worker') {
  void import('./daemon/difficultyRoutingWorkerProcess')
} else {
  void import('./main')
}

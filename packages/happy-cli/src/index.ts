#!/usr/bin/env node

/**
 * Lightweight CLI bootstrap. Agent commands must be dispatched before loading
 * the Happy runtime because provider modules have import-time side effects.
 */
// First: on Windows the daemon and sessions have no console, so every console program they start
// must get a hidden one (docs/windows-child-processes.md).
import './utils/windowsHiddenConsoleInstall'
import { captureStandaloneLaunchBootstrap } from './daemon/standaloneLaunchProtocol'
import { handleAgentCommand } from './commands/agentCommand'
import { loadBrowserTaskEnv } from './daemon/browserTaskEnv'
import { captureLaunchMcpServersSeed } from './aplus/launchMcpSeed'
import { captureMcpCallerGrantFromPipe } from './aplus/mcpCallerGrantPipe'
import nodeModule from 'node:module'

// Every new conversation is a fresh CLI process. Node keeps the compiled form of the code it loads in
// <temp>/node-compile-cache, so later starts skip compiling it again (Node 22.1+; absent before).
// NODE_DISABLE_COMPILE_CACHE=1 turns it off. Written at exit, and once early for sessions that are killed.
const compileCache = nodeModule as { enableCompileCache?: () => unknown, flushCompileCache?: () => void }
try { compileCache.enableCompileCache?.() } catch { /* the CLI runs the same without it */ }
setTimeout(() => { try { compileCache.flushCompileCache?.() } catch { /* best effort */ } }, 15_000).unref()

// Extension MCP server definitions can hold secrets: out of the environment (and off disk) before
// anything below can start a subprocess that would inherit them. The runner takes them from memory.
captureLaunchMcpServersSeed(process.env)
// The session's caller grant arrives on a pipe, not in the start environment other same-user processes can read.
captureMcpCallerGrantFromPipe(process.env)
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
} else if (args[0] === 'scode') {
  // Saycode Desktop specs/terminal-native-agent: the Desktop starts the conversation; scode only asks and attaches.
  void import('./commands/scode/scodeMain').then(({ scodeMain }) => scodeMain(args.slice(1))).then((code) => {
    process.exitCode = code
  }, () => {
    console.error('scode failed')
    process.exitCode = 1
  })
} else if (args[0] === 'terminal-worker') {
  // aplus specs/terminal-survive-runner-restart: a detached PTY owner that outlives the daemon.
  void import('./daemon/terminalWorker/workerMain')
} else if (args[0] === 'work-machine') {
  void import('./commands/workMachineCommand').then(({ handleWorkMachineCommand }) =>
    handleWorkMachineCommand(args.slice(1)),
  ).catch(error => {
    console.error(error instanceof Error ? error.message : 'Work machine command failed')
    process.exitCode = 1
  })
} else if (args[0] === 'claude-setup-token') {
  // Saycode Desktop reads its stdout (one JSON event per line); nothing else may be written there.
  void import('./commands/claudeSetupTokenCommand').then(({ handleClaudeSetupTokenCommand }) =>
    handleClaudeSetupTokenCommand(args.slice(1)),
  ).catch(() => {
    process.stderr.write('Claude setup-token command failed\n')
    process.exit(1)
  })
} else if (args[0] === 'personal-endpoint-probe') {
  void import('./daemon/personalEndpointProbeWorker')
} else if (args[0] === 'difficulty-routing-worker') {
  void import('./daemon/difficultyRoutingWorkerProcess')
} else {
  void import('./main')
}

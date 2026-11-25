/**
 * aplus codexcli-daemon-restart-drain R1·R2 — which doors the restart drain closes. run.ts is one
 * large closure, so the wiring is checked in source (the gate itself is unit-tested in
 * resumeGuards.restartDrain.test.ts and end-to-end in restartDrain.integration.test.ts).
 */
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

function runSource(): Promise<string> {
    return readFile(fileURLToPath(new URL('./run.ts', import.meta.url)), 'utf8')
}

function body(source: string, start: string, end: string): string {
    const from = source.indexOf(start)
    expect(from).toBeGreaterThan(-1)
    return source.slice(from, source.indexOf(end, from + start.length))
}

describe('restart drain admission wiring', () => {
    it('gates every external launch path: machine RPC spawn/resume/recover, loopback spawn, channel host', async () => {
        const source = await runSource()
        expect(source.match(/rememberSpawn\(spawnSessionAdmitted\)/g)).toHaveLength(2)
        expect(source).toContain('resumeSessionAdmitted,')
        expect(source).toContain("restartRefusal('resume') ?? admittedLaunches.track(() => recoverSession(sessionId, options))")
        // Cross review H4: an admitted launch still preparing counts as activity until it settles.
        expect(source).toContain("restartRefusal('launch') ?? admittedLaunches.track(() => spawnSession(options, trustedMcpContext))")
        expect(source).toContain("restartRefusal('resume') ?? admittedLaunches.track(() => resumeSession(happySessionId, options))")
        expect(body(source, 'const getRestartDrainActivity = ', 'const handOffToInstalledBundle')).toContain(') + admittedLaunches.count() + (piiOneShot?.activeCount() ?? 0),')
        const channel = body(source, 'spawnSession: (options) => spawnSessionAdmitted(options),', 'channelHost = createChannelHostSupervisor')
        expect(channel).toContain('return await spawnSessionAdmitted(options);')
    })

    it('pauses protected one-shots before restart and refuses handoff before confirmed cleanup', async () => {
        const source = await runSource()
        expect(body(source, 'closeAdmission: (deadlineAt) => {', 'reopenAdmission: () => {')).toContain('piiOneShot?.pause()')
        expect(body(source, 'reopenAdmission: () => {', 'closeTerminalsForRestart:')).toContain('piiOneShot?.reopen()')
        const handoff = body(source, 'teardownCurrentDaemon: async () => {', 'apiMachine.shutdown()')
        expect(handoff.indexOf('await piiOneShot.close()')).toBeLessThan(handoff.indexOf('await drainWorktreeOperations()'))
        expect(handoff).toContain("throw new Error('pii-one-shot-cleanup-unconfirmed')")
        const cleanup = body(source, 'const cleanupAndShutdown = async', '// A ready drain closes its terminals')
        expect(cleanup).toContain('await piiOneShot.close()')
        expect(cleanup).toContain('retaining daemon ownership and revoked gateways')
        expect(source).toContain('shutdownRequested = true; piiOneShot?.pause()')
        const fatal = source.slice(source.indexOf('await cleanupAndShutdown(shutdownRequest.source'))
        expect(fatal.indexOf('clearTimeout(startupShutdownFallback)')).toBeLessThan(fatal.indexOf('await piiOneShot.close()'))
        expect(fatal).toContain('shutdownRequested = true; shutdownCleanupStarted = true;')
    })
    it('wires protected one-shots only through current daemon authority and credentials', async () => {
        const source = await runSource()
        const runtime = body(source, 'piiOneShot = createDaemonPiiOneShotRuntime(', '// Set RPC handlers')
        expect(runtime).toContain('!!piiStudioConfigUrl && !!piiReceiptSigner')
        expect(runtime).toContain('!shutdownRequested && !shutdownCleanupStarted && launchReadiness.isReady()')
        expect(runtime).toContain("managed: managedIdentity.status === 'active'")
        expect(runtime).toContain('ownedSpawn?.preparePiiResume(sessionId, receipt)')
        expect(runtime).toContain('sessionEnvironment: (agent, selection) => aiCredentialRuntime.sessionEnvironment(agent, selection)')
        expect(runtime).toContain('launchSession: aiCredentialRuntime.launchSession')
        // A personal selection is spent only through the runtime's proof and its in-lock recheck.
        expect(runtime).toContain('personalCredential: environment => aiCredentialRuntime.personalCredential(environment), recheckPersonal: environment => aiCredentialRuntime.recheckPersonal(environment)')
        expect(runtime).toContain('proveDefaultPersonal: environment => aiCredentialRuntime.proveDefaultPersonal(environment)')
        expect(runtime).toContain('windowsExecute: standaloneWindows?.piiOneShot')
        // Mandatory policy isolates the provider with the installed launcher and the daemon's own sandbox policy.
        expect(runtime).toContain('mandatoryIsolation: createPiiProviderIsolation({')
        expect(runtime).toContain("noSandbox: false, env: process.env, settings: await readSettings(), policyMode: 'mandatory'")
        expect(body(source, 'apiMachine.setRPCHandlers({', 'daemonSessionState: createDaemonSessionStateHandler')).toContain('piiOneShot,')
    })

    it('lets the daemon\'s own automation spawns through: an in-flight tick is what the drain waits for', async () => {
        const source = await runSource()
        const unchecked = body(source, 'const spawnSessionUnchecked = async', 'const spawnSession = async')
        expect(unchecked).not.toContain('restartDeadline')
        const automation = body(source, 'const spawnAutomationSession = async', 'const automationTickRunner = createAutomationTickRunner')
        expect(automation).toContain('await spawnSession({')
        expect(automation).not.toContain('spawnSessionAdmitted')
    })
})

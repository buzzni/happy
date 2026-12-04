import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { BrowserBridge } from '@/daemon/browserBridge'
import { BrowserLocalSetup } from '@/daemon/browserLocalSetup'
import { readBrowserSetupPolicy, writeBrowserSetupPolicy } from '@/daemon/browserLocalSetupStore'
import { startDaemonControlServer } from '@/daemon/controlServer'
import { readDaemonControlPort } from '@/daemon/browserClient'
import { createPolicyGrantStore } from './grants'
import { createProtectedToolAccess } from './protectedToolAccess'
import { protectedBrowserRequest } from './protectedBrowserBridge'
import type { PolicyApprover } from './policyGate'

vi.mock('@/daemon/browserClient', async importOriginal => ({
    ...await importOriginal<typeof import('@/daemon/browserClient')>(),
    readDaemonControlPort: vi.fn(),
}))

afterEach(() => vi.unstubAllEnvs())

it('remembers basic Chrome access for the authenticated pairing and revokes it without disconnecting', async () => {
    const viewerKey = 'bv1_abcdefghijklmnopqrstuvwxyz012345'
    const authToken = 'fixture-auth-token'
    const delivered = vi.fn()
    const testHome = await mkdtemp(join(tmpdir(), 'happy-chrome-basic-'))
    const setupFile = join(testHome, 'browser-local-setup.v1.json')
    let policyRevision = 'a'.repeat(64)
    let mayRememberChrome = true
    const approve = vi.fn<PolicyApprover['requestPolicyApproval']>(async request => ({
        approved: true, policyGrant: 'once', hostToolConsentVersion: 1,
        ...(request.args.chromeBasicAccessVersion === 1 ? { chromeBasicAccessConsent: 1 as const } : {}),
    }))
    const nextSession = (admit?: <T>(work: () => Promise<T>) => Promise<T>) => protectedBrowserRequest({
        access: () => access, signal: new AbortController().signal, admit,
    })
    const createAccess = () => createProtectedToolAccess({
        grants: createPolicyGrantStore(), approver: () => ({ requestPolicyApproval: approve }),
        unattended: () => false, checkPolicy: () => ({ revision: policyRevision, chromeRevision: policyRevision, mayRememberChrome }),
    })
    let access = createAccess()
    let bridge = new BrowserBridge({ authToken })
    const makeSetup = () => new BrowserLocalSetup({
        bridge, port: 41777, readToken: async () => authToken,
        extension: () => ({ directory: '/fixture', id: 'emaponnolfbhnoaabgiebjmbdlmoifke', version: '0.3.1' }),
        persistPolicy: policy => writeBrowserSetupPolicy(setupFile, policy),
        extensionScope: async () => ({ viewerKey, account: 'Fixture' }),
    })
    const start = async () => {
        const control = await startDaemonControlServer({ browserBridge: bridge, browserLocalSetup: makeSetup(),
            getChildren: () => [], stopSession: () => ({ status: 'not-found' } as any),
            spawnSession: async () => ({ type: 'error', errorMessage: 'unused' } as any),
            requestShutdown: () => {}, onHappySessionWebhook: () => {},
            portRegistry: { allocate: async () => ({ port: 30000, reused: false }), release: async () => false, readAll: async () => ({}) },
        })
        vi.mocked(readDaemonControlPort).mockResolvedValue(control)
        return control
    }
    const connect = (config: { token: string; viewerKey: string; pairingId: string; profile: string }) => {
        const ws = new class extends EventEmitter {
            send(raw: string) {
                const { id, method } = JSON.parse(raw)
                delivered(method)
                queueMicrotask(() => this.emit('message', JSON.stringify({ id, result: { tabs: [] } })))
            }
            close() { this.emit('close') }
        }()
        expect(bridge.handleConnection(ws, config)).toBe(true)
    }
    vi.stubEnv('HAPPY_BROWSER_VIEWER_KEY', viewerKey)
    const config = await makeSetup().connect('Work Chrome')
    connect(config)
    let control = await start()
    const post = async (path: string, body: unknown) => fetch(`http://127.0.0.1:${control.port}/browser/${path}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${control.controlSecret}` },
        body: JSON.stringify(body),
    })
    try {
        approve.mockImplementationOnce(async () => ({ approved: false, policyGrant: 'once' }))
        await expect(nextSession()('tabs_list', {})).rejects.toThrow('TOOL_ACCESS_DENIED')
        expect(delivered).not.toHaveBeenCalled()
        access.dispose(); access = createAccess()
        await nextSession()('tabs_open', { url: 'https://example.test/' })
        expect(approve.mock.calls.at(-1)?.[0].args).toMatchObject({ chromeBasicAccessVersion: 1 })
        await nextSession()('tabs_list', {})
        await nextSession()('snapshot', { tabId: 1 })
        await nextSession()('scroll', { tabId: 1, deltaY: 100 })
        await nextSession()('navigate', { tabId: 1, url: 'https://example.test/properties' })
        expect(approve).toHaveBeenCalledTimes(2)
        await nextSession()('click', { tabId: 1, ref: '@e1' })
        expect(approve.mock.calls.at(-1)?.[0].args).not.toHaveProperty('chromeBasicAccessVersion')
        expect(approve).toHaveBeenCalledTimes(3)
        await nextSession()('fill', { tabId: 1, ref: '@e2', value: 'fixture' })
        expect(approve.mock.calls.at(-1)?.[0].args).not.toHaveProperty('chromeBasicAccessVersion')
        expect(approve).toHaveBeenCalledTimes(4)

        access.dispose(); access = createAccess()
        await control.stop()
        bridge = new BrowserBridge({ authToken, setupPolicy: await readBrowserSetupPolicy(setupFile) })
        connect(config)
        control = await start()
        await nextSession()('snapshot', { tabId: 2 })
        expect(approve).toHaveBeenCalledTimes(4)

        const status = await (await post('local-setup/status', { viewerKey })).json()
        expect(status).toMatchObject({ state: 'connected', chromeBasicAccess: true })
        const dispatched = delivered.mock.calls.length
        await expect(nextSession(async work => {
            expect((await post('local-setup/revoke-basic', { viewerKey })).ok).toBe(true)
            return work()
        })('snapshot', { tabId: 2 })).rejects.toMatchObject({ code: 'CHROME_BASIC_ACCESS_CHANGED' })
        expect(delivered).toHaveBeenCalledTimes(dispatched)
        expect(await (await post('local-setup/status', { viewerKey })).json()).toMatchObject({ state: 'connected', chromeBasicAccess: false })
        await nextSession()('snapshot', { tabId: 2 })
        expect(approve).toHaveBeenCalledTimes(5)
        policyRevision = 'b'.repeat(64)
        await nextSession()('snapshot', { tabId: 2 })
        expect(approve).toHaveBeenCalledTimes(6)
        await nextSession()('navigate', { tabId: 2, url: 'file:///fixture/private' })
        expect(approve).toHaveBeenCalledTimes(7)
        expect(approve.mock.calls.at(-1)?.[0].args).not.toHaveProperty('chromeBasicAccessVersion')

        mayRememberChrome = false
        await nextSession()('snapshot', { tabId: 2 })
        expect(approve).toHaveBeenCalledTimes(8)
        expect(approve.mock.calls.at(-1)?.[0].args).not.toHaveProperty('chromeBasicAccessVersion')
        mayRememberChrome = true

        await makeSetup().revoke(viewerKey)
        connect(await makeSetup().connect('Work Chrome'))
        await nextSession()('snapshot', { tabId: 2 })
        expect(approve).toHaveBeenCalledTimes(9)

        vi.stubEnv('HAPPY_BROWSER_VIEWER_KEY', 'bv1_abcdefghijklmnopqrstuvwxyz012346')
        await expect(nextSession()('snapshot', { tabId: 2 })).rejects.toMatchObject({ code: 'NO_EXTENSION_CONNECTED' })
        expect(approve).toHaveBeenCalledTimes(9)
    } finally { access.dispose(); await control.stop(); await rm(testHome, { recursive: true, force: true }) }
})

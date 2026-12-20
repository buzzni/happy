import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { startDaemonControlServer } from './controlServer'
import { createPortRegistry } from './portRegistry'
import type { PhoneRelayResult } from './agentBrowserPhoneRelay'

/** Saycode app specs/mobile-webview-agent T13 — the session's phone_browser tool reaches the phone relay through this route. */
describe('controlServer POST /agent-browser/phone', () => {
    let stop: (() => Promise<void>) | null = null
    const dirs: string[] = []
    afterEach(async () => {
        await stop?.(); stop = null
        for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
    })

    async function start(relay: { call(method: string, params: unknown): Promise<PhoneRelayResult> } | null, managedRuntime = false) {
        const calls: Array<{ method: string; params: unknown }> = []
        const dir = mkdtempSync(path.join(tmpdir(), 'control-server-phone-'))
        dirs.push(dir)
        const server = await startDaemonControlServer({
            getChildren: () => [],
            stopSession: () => ({ stopped: false, reason: 'not-found' }),
            spawnSession: async () => ({ type: 'error', errorMessage: 'unused in this test' }),
            requestShutdown: () => {},
            onHappySessionWebhook: () => {},
            portRegistry: createPortRegistry({ filePath: path.join(dir, 'port-registry.json'), portMin: 30000, portMax: 30010, isPortBindable: async () => true }),
            managedRuntime,
            getAgentBrowserPhoneRelay: () => relay && {
                call: async (method: string, params: unknown) => { calls.push({ method, params }); return relay.call(method, params) },
            },
        })
        stop = server.stop
        const post = (body: unknown, auth = true) => fetch(`http://127.0.0.1:${server.port}/agent-browser/phone`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${server.controlSecret}` } : {}) },
            body: JSON.stringify(body),
        })
        return { post, calls }
    }

    it('needs the control secret', async () => {
        const { post, calls } = await start({ call: async () => ({ ok: true, result: null }) })
        expect((await post({ method: 'webview.status' }, false)).status).toBe(401)
        expect(calls).toHaveLength(0)
    })

    it('returns the phone answer', async () => {
        const { post, calls } = await start({ call: async () => ({ ok: true, result: { ok: true, value: { version: 1 } } }) })
        const res = await post({ method: 'webview.observe', params: { maxElements: 50 } })
        expect(res.status).toBe(200)
        expect(await res.json()).toEqual({ result: { ok: true, value: { version: 1 } } })
        expect(calls).toEqual([{ method: 'webview.observe', params: { maxElements: 50 } }])
    })

    it('maps each relay failure to a status the tool can explain', async () => {
        const cases: Array<[PhoneRelayResult, number]> = [
            [{ ok: false, code: 'METHOD_NOT_ALLOWED' }, 400],
            [{ ok: false, code: 'PHONE_NOT_CONNECTED' }, 503],
            [{ ok: false, code: 'PHONE_RELAY_FORBIDDEN' }, 403],
            [{ ok: false, code: 'PHONE_RELAY_CHECK_FAILED' }, 503],
            [{ ok: false, code: 'PHONE_UNREACHABLE' }, 504],
            [{ ok: false, code: 'PHONE_REFUSED', detail: 'RPC_MACHINE_NOT_ALLOWED' }, 502],
            [{ ok: false, code: 'PHONE_RESPONSE_INVALID' }, 502],
        ]
        for (const [answer, status] of cases) {
            const { post } = await start({ call: async () => answer })
            const res = await post({ method: 'webview.status' })
            expect(res.status).toBe(status)
            expect(await res.json()).toMatchObject({ code: answer.ok ? '' : answer.code })
            await stop?.(); stop = null
        }
    })

    it('says the relay is unavailable when this machine has no data key to seal with', async () => {
        const { post } = await start(null)
        const res = await post({ method: 'webview.status' })
        expect(res.status).toBe(503)
        expect(await res.json()).toMatchObject({ code: 'PHONE_RELAY_UNAVAILABLE' })
    })

    it('refuses a body without a method', async () => {
        const { post, calls } = await start({ call: async () => ({ ok: true, result: null }) })
        expect((await post({ params: {} })).status).toBe(400)
        expect(calls).toHaveLength(0)
    })

    it('is not served by a managed runtime', async () => {
        const { post, calls } = await start({ call: async () => ({ ok: true, result: null }) }, true)
        // A managed runtime refuses unknown routes before routing (403); either way the relay is never reached.
        expect([403, 404]).toContain((await post({ method: 'webview.status' })).status)
        expect(calls).toHaveLength(0)
    })
})

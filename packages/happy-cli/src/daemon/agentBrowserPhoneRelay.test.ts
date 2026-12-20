import { randomBytes } from 'node:crypto'
import { bindRpcResponse } from '@slopus/happy-wire'
import { describe, expect, it } from 'vitest'
import { decodeBase64, decrypt, encodeBase64, encrypt } from '@/api/encryption'
import { createAgentBrowserPhoneRelay, type PhoneRpcCall } from './agentBrowserPhoneRelay'

const MACHINE_ID = 'machine-pc'
const machineKey = new Uint8Array(randomBytes(32))

/** The phone side (Saycode app agentBrowserRpcServer): opens the envelope with the PC's data key and answers bound to its nonce. */
function phone(answer: (request: { method: string; scope: string; params: unknown }) => unknown): { rpcCall: PhoneRpcCall; seen: unknown[] } {
    const seen: unknown[] = []
    const rpcCall: PhoneRpcCall = async ({ method, params }: { method: string; params: unknown }) => {
        seen.push({ method, params })
        const envelope = params as { machineId: string; sealed: string }
        const bound = decrypt(machineKey, 'dataKey', decodeBase64(envelope.sealed)) as { method: string; scope: string; nonce: string; params: unknown }
        const result = answer(bound)
        return { ok: true, result: encodeBase64(encrypt(machineKey, 'dataKey', bindRpcResponse(bound.nonce, result))) }
    }
    return { rpcCall, seen }
}

describe('agent browser phone relay', () => {
    it('seals a bound request to the phone under the agent-browser scope with this machine key', async () => {
        let opened: { method: string; scope: string; params: unknown } | null = null
        const { rpcCall, seen } = phone((request) => { opened = request; return { ok: true, value: { version: 1 } } })
        const relay = createAgentBrowserPhoneRelay({ machineId: MACHINE_ID, machineKey, rpcCall })

        expect(await relay.call('webview.status', {})).toEqual({ ok: true, result: { ok: true, value: { version: 1 } } })
        expect(seen).toHaveLength(1)
        expect((seen[0] as { method: string }).method).toBe('agent-browser:webview.status')
        expect((seen[0] as { params: { machineId: string } }).params.machineId).toBe(MACHINE_ID)
        expect(opened).toMatchObject({ method: 'webview.status', scope: 'agent-browser', params: {} })
    })

    it('passes the phone answer through, including a hand-off the phone decided', async () => {
        const { rpcCall } = phone(() => ({ ok: false, error: 'HANDOFF_REQUIRED', reason: 'payment' }))
        const relay = createAgentBrowserPhoneRelay({ machineId: MACHINE_ID, machineKey, rpcCall })
        expect(await relay.call('webview.click', { snapshotId: 's-1', ref: '@e4' })).toEqual({
            ok: true, result: { ok: false, error: 'HANDOFF_REQUIRED', reason: 'payment' },
        })
    })

    it('never sends a method outside webview.*', async () => {
        const { rpcCall, seen } = phone(() => null)
        const relay = createAgentBrowserPhoneRelay({ machineId: MACHINE_ID, machineKey, rpcCall })
        expect(await relay.call('bash', {})).toEqual({ ok: false, code: 'METHOD_NOT_ALLOWED' })
        expect(await relay.call('webview.evaluate', {})).toEqual({ ok: false, code: 'METHOD_NOT_ALLOWED' })
        expect(seen).toHaveLength(0)
    })

    it('reports a server lookup failure before dispatch separately from a denial', async () => {
        const error = 'work-machine-execution-lookup-failed'
        const relay = createAgentBrowserPhoneRelay({ machineId: MACHINE_ID, machineKey, rpcCall: async () => ({ ok: false, error }) })
        expect(await relay.call('webview.status', {})).toEqual({ ok: false, code: 'PHONE_RELAY_CHECK_FAILED', detail: error })
    })

    it.each(['work-machine-execution-not-authorized', 'work-machine-credential-required', 'relay-machine-scope'])('distinguishes %s from a phone timeout', async error => {
        const relay = createAgentBrowserPhoneRelay({ machineId: MACHINE_ID, machineKey, rpcCall: async () => ({ ok: false, error }) })
        expect(await relay.call('webview.status', {})).toEqual({ ok: false, code: 'PHONE_RELAY_FORBIDDEN', detail: error })
    })

    it('tells apart a phone that is not open, one that cannot be reached and one that refused', async () => {
        const notOpen = createAgentBrowserPhoneRelay({ machineId: MACHINE_ID, machineKey, rpcCall: async () => ({ ok: false, error: 'RPC method not available' }) })
        expect(await notOpen.call('webview.status', {})).toEqual({ ok: false, code: 'PHONE_NOT_CONNECTED' })

        const lost = createAgentBrowserPhoneRelay({ machineId: MACHINE_ID, machineKey, rpcCall: async () => { throw new Error('operation has timed out') } })
        expect(await lost.call('webview.status', {})).toEqual({ ok: false, code: 'PHONE_UNREACHABLE' })

        const otherPc = createAgentBrowserPhoneRelay({
            machineId: MACHINE_ID, machineKey,
            rpcCall: async () => ({ ok: true, result: JSON.stringify({ error: 'This PC is not allowed', code: 'RPC_MACHINE_NOT_ALLOWED' }) }),
        })
        expect(await otherPc.call('webview.status', {})).toEqual({ ok: false, code: 'PHONE_REFUSED', detail: 'RPC_MACHINE_NOT_ALLOWED' })

        const { rpcCall } = phone(() => ({ error: 'Request was issued outside the allowed time window', code: 'RPC_REQUEST_STALE' }))
        const stale = createAgentBrowserPhoneRelay({ machineId: MACHINE_ID, machineKey, rpcCall })
        expect(await stale.call('webview.status', {})).toEqual({ ok: false, code: 'PHONE_REFUSED', detail: 'RPC_REQUEST_STALE' })
    })

    it('refuses an answer not bound to this request', async () => {
        const replayed = createAgentBrowserPhoneRelay({
            machineId: MACHINE_ID, machineKey,
            rpcCall: async () => ({ ok: true, result: encodeBase64(encrypt(machineKey, 'dataKey', bindRpcResponse(randomBytes(16).toString('base64'), { ok: true, value: 'old' }))) }),
        })
        expect(await replayed.call('webview.status', {})).toEqual({ ok: false, code: 'PHONE_RESPONSE_INVALID' })

        const otherKey = createAgentBrowserPhoneRelay({
            machineId: MACHINE_ID, machineKey,
            rpcCall: async () => ({ ok: true, result: encodeBase64(encrypt(new Uint8Array(randomBytes(32)), 'dataKey', { ok: true })) }),
        })
        expect(await otherKey.call('webview.status', {})).toEqual({ ok: false, code: 'PHONE_RESPONSE_INVALID' })
    })
})

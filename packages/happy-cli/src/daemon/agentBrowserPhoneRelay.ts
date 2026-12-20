/**
 * Saycode app specs/mobile-webview-agent (ADR-037) — the agent drives the AI browser WebView in the
 * Saycode phone app. The phone registers `agent-browser:webview.*` on its user socket and opens only
 * requests sealed with the data key of the PC the user chose on that screen; this daemon holds that
 * key, so the session's `phone_browser` tool asks the daemon to seal and relay.
 *
 * The phone is the safety boundary: it refuses payment, order, password and consent steps itself and
 * answers HANDOFF_REQUIRED. This module only seals, binds (rpcBinding v1: method, scope, issuedAt,
 * nonce) and checks that the answer is bound to the same request.
 */

import { randomBytes } from 'node:crypto'
import { bindRpcRequest, readBoundRpcResponse } from '@slopus/happy-wire'
import { decodeBase64, decrypt, encodeBase64, encrypt } from '@/api/encryption'

export const AGENT_BROWSER_PHONE_SCOPE = 'agent-browser'
export const AGENT_BROWSER_PHONE_METHODS = ['webview.status', 'webview.observe', 'webview.click', 'webview.fill', 'webview.probe', 'webview.navigate'] as const
export type AgentBrowserPhoneMethod = typeof AGENT_BROWSER_PHONE_METHODS[number]

/** How long the server waits for the phone (`rpc-call` timeoutMs); page commands on the phone time out at 15 s. */
export const PHONE_RELAY_TIMEOUT_MS = 20_000

export type PhoneRpcCall = (payload: { method: string; params: unknown; timeoutMs: number }) => Promise<{ ok: boolean; result?: unknown; error?: string }>

export type PhoneRelayFailure = 'METHOD_NOT_ALLOWED' | 'PHONE_RELAY_FORBIDDEN' | 'PHONE_RELAY_CHECK_FAILED' | 'PHONE_NOT_CONNECTED' | 'PHONE_UNREACHABLE' | 'PHONE_REFUSED' | 'PHONE_RESPONSE_INVALID'
export type PhoneRelayResult = { ok: true; result: unknown } | { ok: false; code: PhoneRelayFailure; detail?: string }

function isMethod(method: string): method is AgentBrowserPhoneMethod {
    return (AGENT_BROWSER_PHONE_METHODS as readonly string[]).includes(method)
}

/** A refusal is `{ error, code }` with no `ok`: the phone's RPC layer, not the page command, said no. */
function refusalCode(value: unknown): string | null {
    const refusal = value as { ok?: unknown; code?: unknown } | null
    return refusal && typeof refusal === 'object' && refusal.ok === undefined && typeof refusal.code === 'string' ? refusal.code : null
}

export function createAgentBrowserPhoneRelay({ machineId, machineKey, rpcCall }: {
    machineId: string
    machineKey: Uint8Array
    rpcCall: PhoneRpcCall
}): { call(method: string, params: unknown): Promise<PhoneRelayResult> } {
    return {
        async call(method, params) {
            if (!isMethod(method)) return { ok: false, code: 'METHOD_NOT_ALLOWED' }
            const nonce = randomBytes(16).toString('base64')
            const bound = bindRpcRequest({ method, scope: AGENT_BROWSER_PHONE_SCOPE, params, issuedAt: Date.now(), nonce })
            const envelope = { machineId, sealed: encodeBase64(encrypt(machineKey, 'dataKey', bound)) }

            let response: Awaited<ReturnType<PhoneRpcCall>>
            try {
                response = await rpcCall({ method: `${AGENT_BROWSER_PHONE_SCOPE}:${method}`, params: envelope, timeoutMs: PHONE_RELAY_TIMEOUT_MS })
            } catch {
                return { ok: false, code: 'PHONE_UNREACHABLE' }
            }
            if (!response.ok) {
                // The server acknowledges these failures before forwarding the RPC to the phone.
                if (response.error === 'work-machine-execution-lookup-failed') {
                    return { ok: false, code: 'PHONE_RELAY_CHECK_FAILED', detail: response.error }
                }
                if (response.error === 'work-machine-execution-not-authorized' || response.error === 'work-machine-credential-required'
                    || response.error === 'relay-machine-scope') {
                    return { ok: false, code: 'PHONE_RELAY_FORBIDDEN', detail: response.error }
                }
                // The server's answer when no socket registered the method: the AI browser screen is not open.
                return response.error === 'RPC method not available'
                    ? { ok: false, code: 'PHONE_NOT_CONNECTED' }
                    : { ok: false, code: 'PHONE_UNREACHABLE', ...(response.error ? { detail: response.error } : {}) }
            }
            if (typeof response.result !== 'string') return { ok: false, code: 'PHONE_RESPONSE_INVALID' }
            // Refused before the phone could seal (no key for this PC, wrong envelope): plain JSON.
            if (response.result.startsWith('{')) {
                let plain: unknown = null
                try { plain = JSON.parse(response.result) } catch { plain = null }
                const code = refusalCode(plain)
                return code ? { ok: false, code: 'PHONE_REFUSED', detail: code } : { ok: false, code: 'PHONE_RESPONSE_INVALID' }
            }

            let opened: unknown = null
            try { opened = decrypt(machineKey, 'dataKey', decodeBase64(response.result)) } catch { opened = null }
            const reply = readBoundRpcResponse(opened, nonce)
            if (!reply.ok) {
                // An unbound sealed refusal (the phone could not read our binding) is still a refusal.
                const code = refusalCode(opened)
                return code ? { ok: false, code: 'PHONE_REFUSED', detail: code } : { ok: false, code: 'PHONE_RESPONSE_INVALID' }
            }
            const code = refusalCode(reply.result)
            return code ? { ok: false, code: 'PHONE_REFUSED', detail: code } : { ok: true, result: reply.result }
        },
    }
}

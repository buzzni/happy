/**
 * Session-side client for the Chrome extension bridge.
 *
 * Talks to the daemon's `/browser/request` route (controlServer.ts), which
 * relays to the extension. Kept separate from controlClient's `daemonPost`
 * because the browser tools need the structured `code` — "no extension
 * connected" must read differently to the agent than "the tab is gone".
 */

import { readDaemonState } from '@/persistence'
import { logger } from '@/ui/logger'
import type { ChromeBasicAccess, ChromeBasicGrant } from './chromeBasicAccess'

interface BrowserConnectionStatus {
    profile: string
    pairingId?: string
    viewerKey?: string
    connectionId?: string
    chromeBasicAccess?: ChromeBasicAccess
}

export class BrowserClientError extends Error {
    constructor(public readonly code: string, message: string) {
        super(message)
        this.name = 'BrowserClientError'
    }
}

const DEFAULT_TIMEOUT_MS = 35_000

export async function requestBrowser({ port, controlSecret, method, params, timeoutMs, profile, viewerKey, expectedConnectionId, signal, chromeBasicGrant }: {
    port: number
    /** ADR-061 — the control server rejects every request without this. */
    controlSecret: string
    method: string
    params?: unknown
    timeoutMs?: number
    profile?: string
    expectedConnectionId?: string
    chromeBasicGrant?: ChromeBasicGrant
    signal?: AbortSignal
    viewerKey?: string
}): Promise<unknown> {
    let response: Response
    try {
        response = await fetch(`http://127.0.0.1:${port}/browser/request`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${controlSecret}` },
            body: JSON.stringify({ method, params: params ?? {}, timeoutMs, profile, viewerKey, expectedConnectionId, chromeBasicGrant }),
            signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(timeoutMs ? timeoutMs + 5_000 : DEFAULT_TIMEOUT_MS)]),
        })
    } catch (e) {
        throw new BrowserClientError('DAEMON_UNREACHABLE', `Could not reach the happy daemon on 127.0.0.1:${port}: ${e instanceof Error ? e.message : String(e)}`)
    }

    if (response.status === 404) {
        throw new BrowserClientError('BRIDGE_UNAVAILABLE', 'This daemon has no browser bridge — restart it with a happy-cli build that includes browser support.')
    }

    const body = await response.json().catch(() => ({})) as { result?: unknown; code?: string; error?: string }
    if (!response.ok) {
        throw new BrowserClientError(body.code ?? 'BROWSER_REQUEST_FAILED', body.error ?? `Browser request failed with HTTP ${response.status}`)
    }
    return body.result
}

/**
 * Who is paired with the bridge right now. Used only to explain a bad-looking
 * answer (nothing connected, or zero tabs), so a failure here is not an error
 * — it just means no extra diagnosis.
 */
export async function fetchBrowserStatus(
    port: number,
    /** ADR-061 — the control server rejects every request without this. */
    controlSecret: string,
    viewerKey?: string,
): Promise<{ connections: BrowserConnectionStatus[]; hasRecentAuthFailure: boolean } | null> {
    try {
        const query = viewerKey ? `?viewerKey=${encodeURIComponent(viewerKey)}` : ''
        const response = await fetch(`http://127.0.0.1:${port}/browser/status${query}`, {
            headers: { Authorization: `Bearer ${controlSecret}` },
            signal: AbortSignal.timeout(2_000),
        })
        if (!response.ok) return null
        const body = await response.json() as { connections?: BrowserConnectionStatus[]; hasRecentAuthFailure?: boolean }
        return {
            connections: (body.connections ?? []).filter((connection) => connection.viewerKey === viewerKey),
            hasRecentAuthFailure: body.hasRecentAuthFailure ?? false,
        }
    } catch {
        return null
    }
}

/**
 * Resolve the running daemon's control port + auth secret, or null when no
 * daemon is up (or it predates ADR-061 and has no secret yet).
 */
export async function rememberChromeBasicAccess(daemon: { port: number; controlSecret: string },
    input: { viewerKey: string; connectionId: string; grant: ChromeBasicGrant }, signal: AbortSignal): Promise<void> {
    const response = await fetch(`http://127.0.0.1:${daemon.port}/browser/local-setup/remember-basic`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${daemon.controlSecret}` },
        body: JSON.stringify(input), signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    })
    const result = response.ok && await response.json().catch(() => null) as { remembered?: unknown } | null
    if (!result || result.remembered !== true) throw new BrowserClientError('CHROME_BASIC_ACCESS_CHANGED', 'Could not save Chrome approval for the current pairing')
}

export async function readDaemonControlPort(): Promise<{ port: number; controlSecret: string } | null> {
    const state = await readDaemonState()
    if (!state?.httpPort || !state.controlSecret) {
        logger.debug('[BROWSER CLIENT] No daemon state file (or no controlSecret yet); browser tools unavailable')
        return null
    }
    return { port: state.httpPort, controlSecret: state.controlSecret }
}

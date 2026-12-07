export type ChromeProjectCaller = { callerGrant: string; projectId: string }

/**
 * Look up the owner’s browser key for extension setup or approval storage.
 * Studio verifies the daemon, and uses the signed Project caller when supplied
 * to identify the user before applying the local machine ownership checks.
 */
export async function fetchBrowserExtensionScope({ origin, machineId, token, signal, projectCaller, fetch = globalThis.fetch }: {
    origin: string | null
    machineId: string
    token: string
    signal?: AbortSignal
    projectCaller?: ChromeProjectCaller
    fetch?: (url: string, init: RequestInit) => Promise<Response>
}): Promise<{ viewerKey: string; account: string }> {
    if (!origin) throw new Error('SCOPE_UNAVAILABLE')
    const timeout = AbortSignal.timeout(10000)
    const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout
    const url = `${origin}/api/machines/${encodeURIComponent(machineId)}/browser-local-setup`
    const init: RequestInit = {
        method: 'POST', redirect: 'error',
        headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            ...(projectCaller ? { 'X-Aplus-Caller-Grant': projectCaller.callerGrant, 'X-Aplus-Project-Id': projectCaller.projectId } : {}),
        },
        body: JSON.stringify({ action: 'extension-scope' }), signal: deadline,
    }
    const lookup = () => fetch(url, init).catch(() => null)
    if (deadline.aborted) throw new Error('SCOPE_UNAVAILABLE')
    let response = await lookup()
    // This only reads the owner scope. A retry shares the original deadline.
    if (!deadline.aborted && (!response || [502, 503, 504].includes(response.status))) response = await lookup()
    if (!response || deadline.aborted) throw new Error('SCOPE_UNAVAILABLE')
    if (response.status === 401 || response.status === 403) throw new Error('MACHINE_NOT_ELIGIBLE')
    const body = response.ok ? await response.json().catch(() => null) as { viewerKey?: unknown; account?: { label?: unknown } } | null : null
    if (typeof body?.viewerKey !== 'string' || typeof body.account?.label !== 'string') throw new Error('SCOPE_UNAVAILABLE')
    return { viewerKey: body.viewerKey, account: body.account.label }
}

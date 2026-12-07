import { describe, expect, it, vi } from 'vitest'
import { fetchBrowserExtensionScope } from './browserExtensionScope'

const viewerKey = 'bv1_abcdefghijklmnopqrstuvwxyz012345'
function respond(status: number, body: unknown) {
    return vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify(body), { status }))
}

describe('daemon lookup of its owner browser key', () => {
    it('asks the trusted studio with the daemon token for this machine', async () => {
        const fetch = respond(200, { routingVersion: 1, viewerKey, account: { label: 'a@example.com' } })
        const scope = await fetchBrowserExtensionScope({ origin: 'https://saycode.ai', machineId: 'M 1', token: 'daemon-token', fetch })
        expect(scope).toEqual({ viewerKey, account: 'a@example.com' })
        const [url, init] = fetch.mock.calls[0]
        expect(url).toBe('https://saycode.ai/api/machines/M%201/browser-local-setup')
        expect(init.method).toBe('POST')
        expect((init.headers as Record<string, string>).Authorization).toBe('Bearer daemon-token')
        expect(JSON.parse(String(init.body))).toEqual({ action: 'extension-scope' })
    })
    it.each([401, 403])('maps %i to a machine that cannot connect a browser', async status => {
        const fetch = respond(status, {})
        await expect(fetchBrowserExtensionScope({ origin: 'https://saycode.ai', machineId: 'M1', token: 't', fetch }))
            .rejects.toThrow('MACHINE_NOT_ELIGIBLE')
        expect(fetch).toHaveBeenCalledTimes(1)
    })
    it.each([502, 503, 504])('rechecks the owner after a temporary %i without replacing the credentials', async status => {
        const fetch = respond(200, { routingVersion: 1, viewerKey, account: { label: 'Fixture' } })
            .mockResolvedValueOnce(new Response(null, { status }))
        await expect(fetchBrowserExtensionScope({ origin: 'https://saycode.ai', machineId: 'M1', token: 't', fetch }))
            .resolves.toEqual({ viewerKey, account: 'Fixture' })
        expect(fetch).toHaveBeenCalledTimes(2)
        expect(fetch.mock.calls[1]).toEqual(fetch.mock.calls[0])
    })
    it.each([
        ['server failure', respond(503, { code: 'BROWSER_SETUP_UNAVAILABLE' })],
        ['old server', respond(400, { code: 'INVALID_REQUEST' })],
        ['malformed body', respond(200, { routingVersion: 1, viewerKey })],
        ['network error', vi.fn(async () => { throw new Error('ECONNRESET') })],
    ])('reports %s as unavailable', async (_name, fetch) => {
        await expect(fetchBrowserExtensionScope({ origin: 'https://saycode.ai', machineId: 'M1', token: 't', fetch }))
            .rejects.toThrow('SCOPE_UNAVAILABLE')
    })
    it('does not call anything without a trusted studio origin', async () => {
        const fetch = respond(200, {})
        await expect(fetchBrowserExtensionScope({ origin: null, machineId: 'M1', token: 't', fetch })).rejects.toThrow('SCOPE_UNAVAILABLE')
        expect(fetch).not.toHaveBeenCalled()
    })
})

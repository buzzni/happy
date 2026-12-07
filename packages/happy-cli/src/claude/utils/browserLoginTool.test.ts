import { describe, expect, it, vi } from 'vitest'
import { BROWSER_LOGIN_DESCRIPTION, browserLoginAvailable, browserLoginInput, invokeBrowserLogin } from './browserLoginTool'

const context = { serverUrl: 'https://saycode.test', machineId: 'M1', sessionId: 'S1', projectId: 'P1', callerGrant: 'signed-caller', grantTransport: 'pipe' as const }
const text = (result: Awaited<ReturnType<typeof invokeBrowserLogin>>) => JSON.parse((result.content[0] as { text: string }).text)

describe('browser_login tool (Desktop login vault, specs/browser-login-vault T18)', () => {
    it('accepts only op, entryId, spaceId, page and requestId — no caller, session or value fields', () => {
        const schema = browserLoginInput
        expect(schema.safeParse({ op: 'request', entryId: 'e_aaaaaaaa', spaceId: 3, page: 'p1' }).success).toBe(true)
        for (const extra of [{ password: 'x' }, { username: 'me' }, { sessionId: 'S-other' }, { callerGrant: 'forged' }, { grantTransport: 'pipe' }])
            expect(schema.safeParse({ op: 'list', ...extra }).success).toBe(false)
        expect(schema.safeParse({ op: 'request', entryId: 'e_aaaaaaaa', spaceId: -1, page: 'p1' }).success).toBe(false)
        expect(schema.safeParse({ op: 'request', entryId: 'e_aaaaaaaa', spaceId: 3, page: 'https://a.example' }).success).toBe(false)
    })

    it('sends only the fields of the chosen op as a browser-login relay request', async () => {
        const request = vi.fn(async () => ({ version: 1, op: 'request', status: 'pending', requestId: 'r_1', deadlineAt: 1 }))
        const result = await invokeBrowserLogin({ op: 'request', entryId: 'e_aaaaaaaa', spaceId: 3, page: 'p1', requestId: 'r_ignored' }, undefined, { context: async () => context, request })
        expect(request).toHaveBeenCalledWith(context, { action: 'browser-login', parameters: { op: 'request', entryId: 'e_aaaaaaaa', spaceId: 3, page: 'p1' } }, undefined)
        expect(text(result)).toEqual({ version: 1, op: 'request', status: 'pending', requestId: 'r_1', deadlineAt: 1 })
        await invokeBrowserLogin({ op: 'status', requestId: 'r_1', entryId: 'e_aaaaaaaa' }, undefined, { context: async () => context, request })
        expect(request).toHaveBeenLastCalledWith(context, { action: 'browser-login', parameters: { op: 'status', requestId: 'r_1' } }, undefined)
    })

    it('answers unsupported once, without retrying, when there is no caller or the relay refuses', async () => {
        const refused = vi.fn(async () => { throw new Error('CALLER_REQUIRED') })
        expect(text(await invokeBrowserLogin({ op: 'list' }, undefined, { context: async () => context, request: refused }))).toEqual({ version: 1, op: 'list', status: 'unsupported' })
        expect(refused).toHaveBeenCalledTimes(1)
        const noDesktop = vi.fn(async () => { throw new Error('DESKTOP_REQUIRED') })
        expect(text(await invokeBrowserLogin({ op: 'request', entryId: 'e_aaaaaaaa', spaceId: 3, page: 'p1' }, undefined, { context: async () => context, request: noDesktop })))
            .toEqual({ version: 1, op: 'request', status: 'unsupported' })
        const unused = vi.fn()
        expect(text(await invokeBrowserLogin({ op: 'list' }, undefined, { context: async () => null, request: unused }))).toEqual({ version: 1, op: 'list', status: 'unsupported' })
        expect(unused).not.toHaveBeenCalled()
    })

    it('does not call a pending request unsupported when the relay fails on status or cancel (review)', async () => {
        const failing = vi.fn(async () => { throw new Error('DESKTOP_REQUIRED') })
        for (const op of ['status', 'cancel'] as const)
            expect(text(await invokeBrowserLogin({ op, requestId: 'r_1' }, undefined, { context: async () => context, request: failing })))
                .toEqual({ version: 1, op, requestId: 'r_1', status: 'outcome-unknown', browserUnresponsive: false })
    })

    it('lets request omit entryId for a site not in the vault, so the user can save it on the Desktop card (card-save R27)', async () => {
        const request = vi.fn(async () => ({ version: 1, op: 'request', status: 'pending', requestId: 'r_2', deadlineAt: 1 }))
        await invokeBrowserLogin({ op: 'request', spaceId: 3, page: 'p1' }, undefined, { context: async () => context, request })
        expect(request).toHaveBeenLastCalledWith(context, { action: 'browser-login', parameters: { op: 'request', spaceId: 3, page: 'p1' } }, undefined)
        const missing = await invokeBrowserLogin({ op: 'request', entryId: 'e_aaaaaaaa' }, undefined, { context: async () => context, request })
        expect((missing.content[0] as { text: string }).text).toBe('INVALID_INPUT: op=request needs spaceId, page')
        expect(BROWSER_LOGIN_DESCRIPTION).toMatch(/omit entryId/)
        // Live check (2026-12-05): list shows origins only, so the agent picked a same-origin entry for a different login path and got
        // not-applicable. Desktop matches the page itself when entryId is omitted, so that is the default.
        expect(BROWSER_LOGIN_DESCRIPTION).toMatch(/usually omit entryId/i)
    })

    // #1414 review (low): the opening sentence limited the tool to sites op=list already has, contradicting the card save.
    it('is for any login page, not only sites already in the vault', () => {
        expect(BROWSER_LOGIN_DESCRIPTION).not.toMatch(/op=list has an entry for that site/)
        expect(BROWSER_LOGIN_DESCRIPTION).toMatch(/even if op=list has no entry for the site/)
    })

    // Desktop builds without card-save R27 (Desktop main 16b6fae348, 2026-12-05) answer an entry-less request `unsupported`.
    // Read as "vault off", that stops sign-ins that worked with an entryId, so the agent retries once with one.
    it('has the agent retry with an entryId when a request without one is unsupported (Desktop before R27)', () => {
        expect(BROWSER_LOGIN_DESCRIPTION).toMatch(/If op=request without entryId returns unsupported, call op=list and retry once with the entryId for this site/)
    })

    it('reports missing fields for the chosen op without calling Desktop', async () => {
        const request = vi.fn()
        const result = await invokeBrowserLogin({ op: 'request', entryId: 'e_aaaaaaaa' }, undefined, { context: async () => context, request })
        expect(result.isError).toBe(true)
        expect((result.content[0] as { text: string }).text).toMatch(/^INVALID_INPUT/)
        expect((await invokeBrowserLogin({ op: 'cancel' }, undefined, { context: async () => context, request })).isError).toBe(true)
        expect(request).not.toHaveBeenCalled()
    })

    // Live check (2026-12-04): told only to "poll until not pending", the agent polled three times and ended its turn.
    it('tells the agent to keep polling within the turn while the user decides', () => {
        expect(BROWSER_LOGIN_DESCRIPTION).toMatch(/up to 2 minutes/)
        expect(BROWSER_LOGIN_DESCRIPTION).toMatch(/do not end your turn/i)
    })

    // Live check (2026-12-05): the add card waits until the 3-minute request deadline (card-save R31), not 2 minutes.
    it('gives the longer wait when the user saves a new login on the card', () => {
        expect(BROWSER_LOGIN_DESCRIPTION).toMatch(/up to 3 minutes when the user saves a new login on the card/)
    })

    // Live check (2026-12-05): with no browser named, the agent drove the Agent Browser, never opened Ego Lite and asked for
    // the password in chat. The vault only types into Ego Lite, so the agent has to move the sign-in there.
    // Live check on .456 (2026-12-06): with the Chrome bridge blocked the agent offered to take a test password in chat
    // instead, so every other sign-in route is ruled out by name.
    it('moves a sign-in from another browser to Ego Lite and rules out every other route', () => {
        expect(BROWSER_LOGIN_DESCRIPTION).toMatch(/If the login page is open in another browser \(the Agent Browser, or Chrome through the Saycode Browser Extension\) or not open yet, open the same URL in an Ego Lite task space with ego-browser and request there\. Never sign in to a site through another browser, an HTTP request or a script; if Ego Lite is not available, hand the sign-in to the user\./)
    })

    // Live check on .456 (2026-12-06): told only "do not type it", the agent posted a chat password to the site with an
    // HTTP request. Any use is ruled out, and the card is where the user puts it.
    it('never asks for, offers to take or uses a chat password, and sends the user to the card (policy 4.1)', () => {
        expect(BROWSER_LOGIN_DESCRIPTION).toMatch(/Never ask for a site password in chat or offer to take one there\. If the user writes one in chat, do not use it to sign in to the site in any way \(browser, HTTP request, script or any other tool\): request the Desktop card once the login page is open in Ego Lite, tell them to paste it there, and suggest changing a password written in chat\./)
        expect(BROWSER_LOGIN_DESCRIPTION).not.toMatch(/do not type it/)
        // PR #1427 review: only site sign-ins; a secret the user gives for their own project's code or config stays usable.
        expect(BROWSER_LOGIN_DESCRIPTION).toMatch(/This covers site sign-ins only, not secrets the user gives for their own project's code or config\./)
    })

    it('says when to use it and what to check before requesting (policy 4.1)', () => {
        expect(BROWSER_LOGIN_DESCRIPTION).toMatch(/instead of asking for or typing/i)
        expect(BROWSER_LOGIN_DESCRIPTION).toMatch(/still control/i)
    })

    it('is offered only on macOS with a grant from the launch pipe', () => {
        expect(browserLoginAvailable(context, 'darwin')).toBe(true)
        expect(browserLoginAvailable({ ...context, grantTransport: 'env' }, 'darwin')).toBe(false)
        expect(browserLoginAvailable({ ...context, callerGrant: undefined, grantTransport: undefined, callerToken: 'standalone' }, 'darwin')).toBe(false)
        expect(browserLoginAvailable(context, 'linux')).toBe(false)
        expect(browserLoginAvailable(null, 'darwin')).toBe(false)
    })
})

/**
 * `browser_login`: the AI's side of Saycode Desktop's login vault (buzzni/aplus-dev-studio-desktop specs/browser-login-vault).
 *
 * The AI names a saved entry and an Ego Lite tab; Desktop checks the page, asks the user on an approval card, and types and
 * submits the login itself. The AI only ever sees entry ids, names, login origins and result codes. Calls go through the
 * existing Desktop local tool relay, whose fixed context (session, caller grant, grant transport) wins over any argument;
 * the input schema is strict, so a password, session or grant field is rejected before anything is sent.
 */
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import type { LocalToolAgentContext } from '@/daemon/localToolAgentRelay'

export const BROWSER_LOGIN_TOOL_NAME = 'browser_login'

export const browserLoginInput = z.object({
    op: z.enum(['list', 'request', 'status', 'cancel']),
    entryId: z.string().regex(/^e_[A-Za-z0-9_-]{8,64}$/).optional(),
    spaceId: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    page: z.string().regex(/^p\d{1,3}$/).optional(),
    requestId: z.string().regex(/^r_[A-Za-z0-9_-]{1,64}$/).optional(),
}).strict()
type BrowserLoginInput = z.infer<typeof browserLoginInput>

export const BROWSER_LOGIN_DESCRIPTION = 'Sign in on an Ego Lite page with a login the user saved in Saycode Desktop\'s login vault. When a login page needs credentials, use this (even if op=list has no entry for the site; the user can save one on the Desktop card) instead of asking for or typing a username or password; you never see, send or type them. '
    + 'If the login page is open in another browser (the Agent Browser, or Chrome through the Saycode Browser Extension) or not open yet, open the same URL in an Ego Lite task space with ego-browser and request there. Never sign in to a site through another browser, an HTTP request or a script; if Ego Lite is not available, hand the sign-in to the user. '
    + 'Never ask for a site password in chat or offer to take one there. If the user writes one in chat, do not use it to sign in to the site in any way (browser, HTTP request, script or any other tool): request the Desktop card once the login page is open in Ego Lite, tell them to paste it there, and suggest changing a password written in chat. This covers site sign-ins only, not secrets the user gives for their own project\'s code or config. '
    + 'op=list returns saved entries (entryId, name, login origins). op=request with the Ego Lite task space id (spaceId) and tab label (page, e.g. p1). Usually omit entryId: Desktop picks the saved login that matches this exact page, or lets the user save a new one on its card; pass entryId only to choose between several saved logins. If op=request without entryId returns unsupported, call op=list and retry once with the entryId for this site (an older Desktop needs it). First check that the login page is open in that tab and that you still control the task space (not handed to the user): '
    + 'Desktop checks the page, then asks the user to approve on Desktop, types and submits. It returns status pending with requestId. The user has up to 2 minutes to answer (up to 3 minutes when the user saves a new login on the card): keep calling op=status about every 5 seconds in this same turn until it is no longer pending, and do not end your turn or ask the user to report back while it is pending (op=cancel withdraws it). '
    + 'not-applicable: the vault cannot fill this page, so hand the sign-in to the user. unsupported: the vault is off or unavailable here. browserUnresponsive=true: ask the user to restart Ego Lite. '
    + 'outcome-unknown: do not retry automatically; check the page (a request may still be pending in Desktop; op=cancel withdraws it). Two-factor codes, CAPTCHAs and extra confirmation screens stay with the user.'

/** Offered only where Desktop can accept it: macOS, and a caller grant that arrived on the launch pipe. */
export function browserLoginAvailable(context: LocalToolAgentContext | null, platform: NodeJS.Platform = process.platform): boolean {
    return platform === 'darwin' && context?.grantTransport === 'pipe'
}

const OP_FIELDS = { list: [], request: ['spaceId', 'page'], status: ['requestId'], cancel: ['requestId'] } as const
/** card-save R27: without entryId Desktop offers to save a new login on its card. */
const OPTIONAL_FIELDS = { list: [], request: ['entryId'], status: [], cancel: [] } as const

export async function invokeBrowserLogin(input: BrowserLoginInput, signal: AbortSignal | undefined, dependencies: {
    context: () => Promise<LocalToolAgentContext | null>
    request: (context: LocalToolAgentContext, operation: Record<string, unknown>, signal?: AbortSignal) => Promise<Record<string, unknown>>
}): Promise<CallToolResult> {
    const fields = OP_FIELDS[input.op]
    const missing = fields.filter(field => input[field] === undefined)
    if (missing.length) return { isError: true, content: [{ type: 'text', text: `INVALID_INPUT: op=${input.op} needs ${missing.join(', ')}` }] }
    const present = [...fields, ...OPTIONAL_FIELDS[input.op].filter(field => input[field] !== undefined)]
    const parameters = Object.fromEntries([['op', input.op], ...present.map(field => [field, input[field]])])
    // Relay refusals (no Desktop, caller check failed) read as unsupported for list/request: the user, not a retry, changes them.
    // For status/cancel the request may still be pending in Desktop, so the answer is outcome-unknown, never unsupported.
    const unreachable = input.op === 'status' || input.op === 'cancel'
        ? { version: 1, op: input.op, requestId: input.requestId, status: 'outcome-unknown', browserUnresponsive: false }
        : { version: 1, op: input.op, status: 'unsupported' }
    let value: Record<string, unknown>
    try {
        const context = await dependencies.context()
        value = context ? await dependencies.request(context, { action: 'browser-login', parameters }, signal) : unreachable
    } catch {
        value = unreachable
    }
    return { content: [{ type: 'text', text: JSON.stringify(value) }] }
}

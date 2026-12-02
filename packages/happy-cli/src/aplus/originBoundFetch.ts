/**
 * A credentialed request that redirects may move within its origin, never off it.
 *
 * fetch's own redirect rules drop `Authorization` on a cross-origin redirect but keep every other header, so the end
 * user's `X-Aplus-Caller-Grant` (and the machine id, the work-machine proof) followed a redirect to wherever it
 * pointed (aplus-dev-studio specs/agent-app-session-prewarm P3 re-review #1). Redirects are followed here by hand,
 * with the request unchanged, only to the same origin — or the same host upgraded to https — and anything else fails
 * before a byte goes there. `redirect: 'error'` and `'manual'` go to fetch as they are: neither follows.
 */

/** As fetch: 20. */
const MAX_REDIRECTS = 20;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;
type RequestInit = NonNullable<Parameters<typeof fetch>[1]>;

function staysWithin(from: URL, to: URL): boolean {
    if (to.origin === from.origin) return true;
    // An upgrade of the same server to https: the same host on its default ports (80 to 443) or on one identical
    // explicit port. Any other port is another server, and the credentials do not go there.
    if (from.protocol !== 'http:' || to.protocol !== 'https:' || to.hostname !== from.hostname) return false;
    return from.port === to.port;
}

export async function fetchWithinOrigin(send: FetchLike, url: string, init: RequestInit): Promise<Response> {
    if (init.redirect === 'error' || init.redirect === 'manual') return send(url, init);
    const method = (init.method ?? 'GET').toUpperCase();
    let current = new URL(url);
    for (let redirects = 0; ; redirects++) {
        const response = await send(current.toString(), { ...init, redirect: 'manual' });
        const location = REDIRECT_STATUSES.has(response.status) ? response.headers.get('location') : null;
        if (location === null) return response;
        await response.body?.cancel().catch(() => undefined);
        // Only a request without a body is replayed as it was.
        if (method !== 'GET' && method !== 'HEAD') throw new TypeError(`fetch failed: ${method} redirect not followed`);
        if (redirects >= MAX_REDIRECTS) throw new TypeError('fetch failed: redirect count exceeded');
        const next = new URL(location, current);
        if (!staysWithin(current, next)) {
            throw new TypeError(`fetch failed: redirect to another origin (${next.origin}) refused for a credentialed request`);
        }
        current = next;
    }
}

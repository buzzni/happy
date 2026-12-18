import { Fastify } from "../types";
import type { FastifyReply, FastifyRequest } from "fastify";
import { log, debug } from "@/utils/log";
import { auth } from "@/app/auth/auth";
import { db } from "@/storage/db";
import { authorizeWorkMachineExecution, authorizeWorkMachineSession } from "@/app/machine/workMachineExecution";
import type { Principal, SessionScopedTokenIssuer } from "@/app/auth/sessionScopedToken";
import { authorizeManagedSessionRequest } from "@/app/managed/managedSessionAccess";
import { resolveBrowserSyncRestPrincipal } from "./browserSyncRestAuth";
import { ipAccessDenial, requestClientIp } from "@/app/ipAccess/accountIpAccessRuntime";
import { isInClusterServiceCall } from "@/app/ipAccess/accountIpAccess";
import { refuseRelayMachineOutsideScope } from "@/app/auth/enterpriseRelayMachineScope";
import { RelayAuthorizationUnavailable } from "@/app/auth/enterpriseRelayAccess";

/**
 * specs/org-ip-access-control — an organization's sync account answers only from the addresses it
 * allows. Runs after an account bearer or browser credential is recognised; device-bound daemon
 * credentials are decided by the `onRequest` hook below (R18). Decided from memory, never the database.
 */
function refuseOutsideAllowedIps(request: FastifyRequest, reply: FastifyReply, accountId: string): boolean {
    if (isInClusterServiceCall(request.headers, request.socket?.remoteAddress)) return false;
    const denial = ipAccessDenial(accountId, requestClientIp(request.headers, request.socket?.remoteAddress));
    if (!denial) return false;
    reply.code(403).send(denial);
    return true;
}

export async function verifyWorkMachineDaemonBearer(request: FastifyRequest) {
    const token = request.headers.authorization?.match(/^Bearer (wmx_\S+)$/)?.[1];
    const grant = token && await auth.workMachineExecutionIssuer?.verify(token, 'daemon', Date.now());
    return grant && grant.purpose === 'daemon' ? grant : null;
}

/**
 * R18 — a work PC's device-bound credential (`wmx_`) is held only by a work PC. With remote work
 * allowed its REST calls must come from a listed address too, like its sockets; with remote work
 * blocked it stays exempt (R11). One hook covers every route that accepts the credential, before any
 * of them reads or writes. An invalid credential is left to the route, which answers it as before.
 */
async function refuseWorkMachineCredentialOutsideAllowedIps(request: FastifyRequest, reply: FastifyReply) {
    const token = request.headers.authorization?.match(/^Bearer (wmx_\S+)$/)?.[1];
    if (!token || isInClusterServiceCall(request.headers, request.socket?.remoteAddress)) return;
    const issuer = auth.workMachineExecutionIssuer;
    const now = Date.now();
    const grant = await issuer?.verify(token, 'daemon', now) ?? await issuer?.verify(token, 'session', now);
    if (!grant) return;
    const denial = ipAccessDenial(grant.accountId, requestClientIp(request.headers, request.socket?.remoteAddress), 'device');
    if (denial) return reply.code(403).send(denial);
}

export function enableAuthentication(app: Fastify) {
    app.addHook('onRequest', refuseWorkMachineCredentialOutsideAllowedIps);
    app.decorate('authenticate', async function (request: any, reply: any) {
        try {
            const authHeader = request.headers.authorization;
            // specs/happy-server-log-volume — 성공 경로는 매 요청 실행되는 hot
            // path 다. info 로 남기면 요청당 6줄이 되고, pino-pretty 가 동기
            // in-process 스트림이라 그 비용이 이벤트 루프에 그대로 얹힌다.
            // 토큰은 어떤 레벨에서도 남기지 않는다.
            debug({ module: 'auth-decorator' }, `Auth check - path: ${request.url}, has header: ${!!authHeader}`);
            if (!authHeader || !authHeader.startsWith('Bearer ')) {
                log({ module: 'auth-decorator' }, `Auth failed - missing or invalid header`);
                return reply.code(401).send({ error: 'Missing authorization header' });
            }

            const token = authHeader.substring(7);
            const verified = await auth.verifyToken(token);
            if (verified) {
                debug({ module: 'auth-decorator' }, `Auth success - user: ${verified.userId}`);
                request.userId = verified.userId;
                if (verified.relayBinding) request.relayBinding = verified.relayBinding;
                request.principal = {
                    kind: 'account',
                    accountId: verified.userId,
                    ...(verified.extras !== undefined ? { extras: verified.extras } : {}),
                };
                if (refuseOutsideAllowedIps(request, reply, verified.userId)) return reply;
                if (await refuseRelayMachineOutsideScope(request, reply, verified.relayBinding)) return reply;
                return;
            }

            /*
             * A browser no longer carries the account bearer, so the same REST
             * surface it always used has to accept the short-lived credential
             * it carries instead. It names the same account and authorises the
             * same things, which is why it is resolved here rather than behind
             * a per-route opt-in the way a managed session bearer is.
             *
             * It is still recorded as its own kind. Everything that makes it
             * safe is its short life, and two kinds of route would undo that:
             * the one that mints it (a browser could renew itself forever, and
             * logout would stop cutting anything off) and the auth-approval
             * routes (whoever is waiting on them receives an account bearer).
             * Those say `requireAccountPrincipal`, which needs this field to
             * be able to tell.
             *
             * The account verifier runs first and unchanged, so every existing
             * caller behaves exactly as before; only a bearer it rejects is
             * offered here.
             */
            const browserSync = await resolveBrowserSyncRestPrincipal({
                token,
                issuer: auth.browserSyncIssuer,
                now: Date.now(),
            });
            if (!browserSync) {
                log({ module: 'auth-decorator' }, `Auth failed - invalid token`);
                return reply.code(401).send({ error: 'Invalid token' });
            }

            debug({ module: 'auth-decorator' }, `Auth success (browser sync) - user: ${browserSync.userId}`);
            request.userId = browserSync.userId;
            request.principal = {
                kind: 'browser-sync', accountId: browserSync.userId,
                ...(browserSync.workMachineIngress ? { workMachineIngress: true } : {}),
            };
            if (refuseOutsideAllowedIps(request, reply, browserSync.userId)) return reply;
        } catch (error) {
            if (error instanceof RelayAuthorizationUnavailable) return replyAuthorizationUnavailable(reply, error);
            return reply.code(401).send({ error: 'Authentication failed' });
        }
    });
}

/**
 * Adds the one decorator that may accept a managed session bearer.
 *
 * Deliberately separate from `authenticate`, and opt-in per route. Every other
 * route in this server keeps `authenticate`, which cannot resolve a scoped
 * token at all — the two kinds are signed under different privacy-kit services
 * — so a child is refused there without any route having to remember to refuse
 * it. Widening the surface a child can reach means adding this decorator to a
 * route on purpose, which is the only way it should happen.
 *
 * It runs as a `preHandler`, in the same lifecycle position the routes already
 * used, for two reasons: the account path then behaves exactly as before, and
 * the scope check needs the parsed body (`/v2/sessions/lookup` carries its
 * scope there, not in the path).
 *
 * `issuer` is supplied by the caller rather than built here. There is one
 * configured issuer per process; a second would verify against a second key and
 * quietly accept tokens the first would not.
 */
export function enableSessionScopeAuthentication(
    app: Fastify,
    getIssuer: () => SessionScopedTokenIssuer | null,
) {
    app.decorate('authenticateSessionScope', async function (request: any, reply: any) {
        const authHeader = request.headers.authorization;
        if (!authHeader || !authHeader.startsWith('Bearer ')) {
            return reply.code(401).send({ error: 'Missing authorization header' });
        }
        const token = authHeader.substring(7);

        // One resolution for both kinds, shared with every other consumer of
        // the principal. Duplicating it here would let the two drift, and the
        // one that drifts is the one that accepts something it should not.
        let principal: Principal | null;
        try {
            principal = await auth.resolvePrincipal(token, {
                scopedIssuer: getIssuer() ?? undefined,
            });
        } catch (error) {
            return replyAuthorizationUnavailable(reply, error);
        }
        if (!principal) {
            // The browser's own credential reaches these routes too. They are
            // where its messages live — `/v3/sessions/:id/messages`,
            // `/v2/sessions/lookup` — so leaving it out here does not make the
            // browser safer, it makes reading and sending messages answer 401
            // while every other route works. Resolved last, after both signed
            // kinds, so no existing caller's path changes.
            const browserSync = await resolveBrowserSyncRestPrincipal({
                token,
                issuer: auth.browserSyncIssuer,
                now: Date.now(),
            });
            if (browserSync) {
                principal = {
                    kind: 'browser-sync', accountId: browserSync.userId,
                    ...(browserSync.workMachineIngress ? { workMachineIngress: true } : {}),
                };
            }
        }
        if (!principal) {
            return reply.code(401).send({ error: 'Invalid token' });
        }

        if (principal.kind === 'account' || principal.kind === 'browser-sync') {
            request.userId = principal.accountId;
            request.principal = principal;
            if (refuseOutsideAllowedIps(request, reply, principal.accountId)) return reply;
            if (principal.kind === 'account' && principal.relayBinding) {
                try {
                    if (await refuseRelayMachineOutsideScope(request, reply, principal.relayBinding)) return reply;
                } catch (error) {
                    return replyAuthorizationUnavailable(reply, error);
                }
            }
            return;
        }

        // A managed session is never converted into an account bearer. Its
        // claims say which account it acts for; whether it may do so for *this*
        // request is decided against the database, below.
        let allowed;
        try {
            allowed = await authorizeManagedSessionRequest({
                method: request.method,
                path: request.url,
                body: request.body,
                claims: principal.claims,
                now: Date.now(),
            });
        } catch (error) {
            // The authority store is unreachable. That is not a bad bearer, and
            // answering 401 would tell a healthy caller its credential is
            // invalid — and invite it to discard a token that is fine.
            return replyAuthorizationUnavailable(reply, error);
        }
        if (!allowed.ok) {
            return reply.code(403).send({ error: 'Forbidden', reason: allowed.reason });
        }

        // Set only after the route, the session and the grant have all been
        // checked. Downstream handlers keep their own `accountId: userId`
        // ownership queries; this makes the child's own scope an additional
        // condition rather than a replacement for them.
        request.userId = principal.claims.accountId;
        request.principal = principal;
        // The grant the request was authorised by, for handlers that must
        // answer *this* bearer rather than the account it acts for — a viewer
        // gets its own key envelope, and the owner's is not a substitute.
        request.managedGrant = allowed.grant;
    });
}

/**
 * Names and codes this server is willing to repeat in a log line.
 *
 * A closed list, not a shape check. `error.name` and `error.code` are ordinary
 * writable properties: a driver can put anything there, and so can a payload
 * that reached a driver. Validating the *form* of the value would not help —
 * an API key looks like an identifier — so the only safe rule is that a value
 * is logged when it is one of these exact strings and otherwise not at all.
 *
 * Adding an entry here is a decision to publish that string, which is the point.
 */
const LOGGABLE_FAILURE_LABELS: ReadonlySet<string> = new Set([
    'PrismaClientInitializationError',
    'PrismaClientKnownRequestError',
    'PrismaClientUnknownRequestError',
    'PrismaClientRustPanicError',
    'PrismaClientValidationError',
    'P1000', 'P1001', 'P1002', 'P1008', 'P1017', 'P2024', 'P2034',
]);

/** What an unrecognised failure is called, so a log line is never assembled from one. */
const UNCLASSIFIED = 'unclassified';

function classifyFailure(error: unknown): string {
    const candidate = error as { name?: unknown; code?: unknown };
    for (const value of [candidate?.code, candidate?.name]) {
        if (typeof value === 'string' && LOGGABLE_FAILURE_LABELS.has(value)) return value;
    }
    return UNCLASSIFIED;
}

/**
 * A failure to *reach* the authority, reported as one.
 *
 * The message is a fixed string plus a classifier drawn from the closed list
 * above. Nothing from the error object and nothing derived from the bearer is
 * interpolated: a driver error can carry a connection string, and an error
 * raised while handling a credential can carry the credential.
 */
function replyAuthorizationUnavailable(reply: any, error: unknown) {
    log(
        { module: 'auth-decorator', level: 'error' },
        `Authorization store unavailable (${classifyFailure(error)})`,
    );
    return reply.code(503).send({ error: 'Authorization unavailable' });
}

/**
 * A route that only the account's own bearer may reach.
 *
 * Runs after `authenticate`, which has already said which kind of credential
 * made the request. An allow-list, not a deny-list: a request that arrived
 * without a recorded kind is refused too, because the alternative is that a
 * future decorator which forgets to record one silently opens these routes.
 *
 * 403 rather than 401. The credential is valid; it just may not do this, and
 * answering 401 would tell a healthy browser to throw away a good credential
 * and send the user to a login screen.
 */
export async function requireAccountPrincipal(request: any, reply: any) {
    if (request.principal?.kind === 'account') return;
    // 거절은 호출자에게만 보인다. 남겨 두지 않으면 "브라우저에서 터미널 승인이
    // 안 된다" 같은 신고가 들어왔을 때 서버 쪽에 아무 흔적이 없다.
    log(
        { module: 'auth-decorator' },
        `Auth refused - ${request.principal?.kind ?? 'unresolved'} principal on an account-only route: ${request.url}`,
    );
    return reply.code(403).send({ error: 'Forbidden', reason: 'account-bearer-required' });
}

/**
 * The decorator, or a startup failure.
 *
 * Fastify accepts `preHandler: undefined` without complaint, so a route that
 * reads a decorator that was never registered silently loses its authentication
 * and answers everyone. That is the worst possible way for this to break, so
 * the missing decorator is a crash at registration instead.
 */
export function requireSessionScopeAuth(app: Fastify): unknown {
    const decorator = (app as unknown as { authenticateSessionScope?: unknown }).authenticateSessionScope;
    if (!decorator) {
        throw new Error(
            'authenticateSessionScope is not registered — call enableSessionScopeAuthentication before these routes',
        );
    }
    return decorator;
}

/** Opt in only on routes that support a bound work machine session. */
export function requireWorkMachineSessionScopeAuth(
    app: Fastify,
    requestedSession: (request: FastifyRequest) => string | undefined =
        request => (request.params as { sessionId: string }).sessionId,
) {
    const ordinary = requireSessionScopeAuth(app) as typeof app.authenticate;
    return async (request: FastifyRequest, reply: FastifyReply) => {
        const token = request.headers.authorization?.match(/^Bearer (\S+)$/)?.[1];
        const claim = token && await auth.workMachineExecutionIssuer?.verify(token, 'session', Date.now());
        if (!claim || claim.purpose !== 'session') return ordinary(request, reply);
        if (claim.sessionId !== requestedSession(request) || !await authorizeWorkMachineSession(db, claim)) {
            return reply.code(403).send({ error: 'Work machine session credential required' });
        }
        request.userId = claim.accountId;
        request.workMachineSessionGrant = claim;
    };
}

/**
 * A daemon worker route under `/v1/machines/:machineId`. A work machine daemon
 * credential must name that machine and stands in for the account; any other
 * bearer goes through `authenticate` as before. Whether the machine may be
 * served with that bearer is decided per call by `lockWorkMachineWorker`.
 */
export function requireWorkMachineWorkerAuth(app: Fastify) {
    return async (request: FastifyRequest, reply: FastifyReply) => {
        const grant = await verifyWorkMachineDaemonBearer(request);
        if (!grant) return app.authenticate(request, reply);
        if (grant.machineId !== (request.params as { machineId?: string }).machineId) {
            return reply.code(403).send({ error: 'MACHINE_DENIED' });
        }
        request.userId = grant.accountId;
        request.workMachineDaemonGrant = grant;
    };
}

/**
 * A read Studio makes on a daemon's behalf with the daemon's own bearer
 * (session owner, automation run context). A work machine daemon credential
 * must name the machine the request is about and be its current device and
 * generation; drain still allows these reads, a frozen machine does not.
 * Any other bearer goes through `authenticate` as before.
 */
export function requireWorkMachineDaemonReadAuth(app: Fastify, requestedMachine: (request: FastifyRequest) => string | undefined) {
    return async (request: FastifyRequest, reply: FastifyReply) => {
        const grant = await verifyWorkMachineDaemonBearer(request);
        if (!grant) return app.authenticate(request, reply);
        if (grant.machineId !== requestedMachine(request) || !await authorizeWorkMachineExecution(db, grant)) {
            return reply.code(403).send({ error: 'Work machine device authorization required' });
        }
        request.userId = grant.accountId;
        request.workMachineDaemonGrant = grant;
    };
}

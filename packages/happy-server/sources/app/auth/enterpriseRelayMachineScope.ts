/**
 * What a service PC's bearer may reach.
 *
 * Studio issues a service PC a bearer for the organization account bound to
 * `service:machine:<id>`. Account ownership alone would hand that one PC every
 * machine and conversation of the organization, so it is narrowed here to its
 * own machine and the sessions its bearer created. An allowlist: a route or
 * socket event added later is closed to a service PC until it is listed.
 */
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Prisma } from "@prisma/client";
import { db } from "@/storage/db";
import { daemonAutomationEvents, daemonRelayEvents, daemonSocketEvents, sessionSocketEvents, socketEventTarget } from "@/app/api/socket/machineSocketAuth";
import { enterpriseRelayEnabled, type RelayBinding } from "./enterpriseRelayAccess";

export function relayMachineOf(binding: RelayBinding | undefined): string | undefined {
    if (!binding || !enterpriseRelayEnabled()) return undefined;
    return binding.subject.match(/^service:machine:([a-f0-9-]{36})$/)?.[1];
}

export async function relayMachineOwnsSession(accountId: string, machineId: string, sessionId: string): Promise<boolean> {
    const row = await db.relayMachineSession.findUnique({ where: { sessionId } });
    return row?.accountId === accountId && row.machineId === machineId;
}

/** Listings answer only the caller's own sessions. Empty for every other bearer. */
export function relayMachineSessionScope(request: FastifyRequest): Prisma.SessionWhereInput {
    return request.relayMachineId ? { relayMachineSession: { is: { machineId: request.relayMachineId } } } : {};
}

// What the daemon and its session processes call (happy-cli api/, daemon/).
// Each is narrowed further by the handler or the checks below.
const accountRoutes = new Set([
    "GET /v1/account/profile",
    "GET /v3/session-observation",
    "POST /v1/machines",
    "GET /v1/machines",
    "POST /v1/sessions",
    "GET /v1/sessions",
    "GET /v2/sessions",
    "GET /v2/sessions/active",
    "GET /v2/sessions/recent",
    "POST /v2/sessions/lookup",
]);
const machinePath = /^\/v1\/machines\/:(?:id|machineId)(?:\/|$)/;
const sessionPath = /^\/v[13]\/sessions\/:(?:sessionId|displaySessionId)(?:\/|$)/;

async function routeAllowed(request: FastifyRequest, machineId: string): Promise<boolean> {
    const url = request.routeOptions.url ?? "";
    const params = (request.params ?? {}) as Record<string, unknown>;
    if (machinePath.test(url)) return (params.id ?? params.machineId) === machineId;
    if (sessionPath.test(url)) {
        const sessionId = params.sessionId ?? params.displaySessionId;
        return typeof sessionId === "string" && relayMachineOwnsSession(request.userId, machineId, sessionId);
    }
    if (!accountRoutes.has(`${request.method} ${url}`)) return false;
    if (request.method === "POST" && url === "/v1/machines") return (request.body as { id?: unknown } | undefined)?.id === machineId;
    return true;
}

/** Records a service PC principal on the request and refuses what it may not reach. */
export async function refuseRelayMachineOutsideScope(request: FastifyRequest, reply: FastifyReply, binding: RelayBinding | undefined): Promise<boolean> {
    const machineId = relayMachineOf(binding);
    if (!machineId) return false;
    request.relayMachineId = machineId;
    if (await routeAllowed(request, machineId)) return false;
    reply.code(403).send({ error: "Forbidden", reason: "relay-machine-scope" });
    return true;
}

/**
 * Creating a session records it for the creating PC. A tag that already names a
 * conversation resolves only to one this PC created; a Studio proof that names
 * this machine may claim one nobody has claimed yet.
 */
export async function claimRelayMachineSession(request: FastifyRequest, sessionId: string, mayClaim: boolean): Promise<boolean> {
    const machineId = request.relayMachineId;
    if (!machineId) return true;
    if (mayClaim) {
        await db.relayMachineSession.createMany({
            data: [{ sessionId, accountId: request.userId, machineId }], skipDuplicates: true,
        });
    }
    return relayMachineOwnsSession(request.userId, machineId, sessionId);
}

export type RelayMachineSocket = { accountId: string; machineId: string; clientType?: string; socketMachineId?: string; socketSessionId?: string };

/** A service PC connects as its daemon or as one of its own sessions; never as the account. */
export async function relayMachineSocketAllowed(scope: RelayMachineSocket): Promise<boolean> {
    if (scope.clientType === "machine-scoped") return scope.socketMachineId === scope.machineId;
    if (scope.clientType === "session-scoped" && scope.socketSessionId) {
        return relayMachineOwnsSession(scope.accountId, scope.machineId, scope.socketSessionId);
    }
    return false;
}

// Owner relays are reached by a method name, not a machine or session, and seal
// their payload to the calling session's key.
const ownerRelayMethod = /^owner-relay-v1:/;

/** Whether one inbound packet stays inside the socket's machine or session. */
export function relayMachineSocketMayAct(scope: RelayMachineSocket, event: string, payload: unknown): boolean {
    if (event === "ping") return true;
    const named = socketEventTarget(event, payload);
    if (!named.ok) return false;
    if (scope.clientType === "machine-scoped") {
        if (daemonRelayEvents.has(event) || daemonAutomationEvents.has(event)) return true;
        return daemonSocketEvents.has(event) && named.target === scope.machineId;
    }
    if (event === "rpc-call") {
        const method = (payload as { method?: unknown } | null)?.method;
        return typeof method === "string" && ownerRelayMethod.test(method);
    }
    return (sessionSocketEvents.has(event) || event === "rpc-register" || event === "rpc-unregister")
        && named.target !== undefined && named.target === scope.socketSessionId;
}

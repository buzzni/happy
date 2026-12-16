import type { Server } from "socket.io";
import { activeRelayBinding, type RelayBinding } from "@/app/auth/enterpriseRelayAccess";

const disconnectEvent = "enterprise-relay:disconnect";
const recheckMs = 2_000;
const maxCacheSize = 10_000;

// Eight queries per process in all. Background rechecks (the socket sweep and
// tunnel timers) get their own share, so a sweep over many bindings cannot
// leave a packet without a slot.
type Budget = { limit: number; active: number; waiting: Array<() => void> };
const packetBudget: Budget = { limit: 6, active: 0, waiting: [] };
const backgroundBudget: Budget = { limit: 2, active: 0, waiting: [] };
const release = (budget: Budget) => {
    const next = budget.waiting.shift();
    if (next) next();
    else budget.active--;
};

export const relaySubjectRoom = (subject: string) => `enterprise-relay:subject:${subject}`;
export const relayAccountRoom = (accountId: string) => `enterprise-relay:account:${accountId}`;

type Decision = "active" | "revoked" | "unknown";
type Check = { accountId: string; binding: RelayBinding };
const checks = new Map<string, Check & { until: number; decision: Decision }>();
const inFlight = new Map<string, Check & { result: Promise<Decision>; revoked?: true }>();
const keyOf = ({ accountId, binding }: Check) => JSON.stringify([accountId, binding.subject, binding.subjectEpoch, binding.accountEpoch]);

type Revocation = { subject: string; accountIds: string[] };
const relayTunnels = new Map<string, Set<() => void>>();
let server: { io: Server; clustered: boolean } | undefined;

function disconnectLocal(io: Server, revocation: Revocation): void {
    const { subject, accountIds } = revocation;
    const includes = (check: Check) => check.binding.subject === subject || accountIds.includes(check.accountId);
    for (const [key, check] of checks) {
        if (includes(check)) checks.delete(key);
    }
    for (const check of inFlight.values()) {
        if (includes(check)) check.revoked = true;
    }
    for (const room of [relaySubjectRoom(subject), ...accountIds.map(relayAccountRoom)]) {
        io.local.in(room).disconnectSockets(true);
        for (const close of relayTunnels.get(room) ?? []) close();
    }
}

export function installEnterpriseRelaySockets(io: Server, clustered: boolean): () => void {
    server = { io, clustered };
    io.on(disconnectEvent, (revocation: Revocation, done: (value: boolean) => void) => {
        disconnectLocal(io, revocation);
        done(true);
    });
    // Sweep unique bindings in bounded batches. During a slow or unreachable
    // DB, existing sockets stay open and unknown packets wait for retry.
    let running = false;
    let cursor = 0;
    const timer = setInterval(async () => {
        if (running) return;
        running = true;
        try {
            const groups = new Map<string, { check: Check; disconnect: Array<() => void> }>();
            for (const socket of io.of("/").sockets.values()) {
                const binding = socket.data.relayBinding as RelayBinding | undefined;
                if (!binding) continue;
                const check = { accountId: socket.data.userId, binding };
                const key = keyOf(check);
                const group = groups.get(key) ?? { check, disconnect: [] as Array<() => void> };
                group.disconnect.push(() => socket.disconnect(true));
                groups.set(key, group);
            }
            const ordered = [...groups.values()];
            if (ordered.length === 0) return;
            const start = cursor % ordered.length;
            const batch = backgroundBudget.limit;
            for (let i = 0; i < ordered.length; i += batch) {
                await Promise.all(Array.from({ length: Math.min(batch, ordered.length - i) }, async (_, index) => {
                    const { check, disconnect } = ordered[(start + i + index) % ordered.length];
                    if (await checkRelayConnection(check.accountId, check.binding, true) === "revoked") {
                        for (const close of disconnect) close();
                    }
                }));
                cursor = (start + i + batch) % ordered.length;
                // Stalled queries still hold the background slots; resume next tick.
                if (backgroundBudget.active >= backgroundBudget.limit) break;
            }
        } finally {
            running = false;
        }
    }, recheckMs);
    timer.unref();
    return () => { clearInterval(timer); server = undefined; checks.clear(); };
}

export function checkRelayConnection(accountId: string, binding: RelayBinding, background = false): Promise<Decision> {
    const key = keyOf({ accountId, binding });
    const cached = checks.get(key);
    if (cached && cached.until > Date.now()) return Promise.resolve(cached.decision);
    const pending = inFlight.get(key);
    if (pending) return pending.result;

    let settle!: (result: Decision) => void;
    const result = new Promise<Decision>(resolve => { settle = resolve; });
    const check: Check & { result: Promise<Decision>; revoked?: true } = { accountId, binding, result };
    inFlight.set(key, check);
    const budget = background ? backgroundBudget : packetBudget;
    let started = false;
    // One deadline covers the wait for a slot and the query. A check still
    // waiting when it passes leaves the queue and never runs its query.
    const deadline = setTimeout(() => {
        if (!started) {
            budget.waiting.splice(budget.waiting.indexOf(run), 1);
            inFlight.delete(key);
        }
        settle("unknown");
    }, recheckMs);
    const run = () => {
        started = true;
        void Promise.resolve().then(() => activeRelayBinding(accountId, binding.subject)).then(current => {
            const decision = check.revoked || !current || current.subjectEpoch !== binding.subjectEpoch || current.accountEpoch !== binding.accountEpoch
                ? "revoked" : "active";
            if (checks.size >= maxCacheSize) checks.delete(checks.keys().next().value!);
            checks.set(key, { accountId, binding, until: Date.now() + recheckMs, decision });
            settle(decision);
        }, () => settle(check.revoked ? "revoked" : "unknown")).finally(() => {
            // A deadline does not cancel Prisma. Keep the occupied slot until the
            // query really ends so a stalled pool cannot accumulate new queries.
            clearTimeout(deadline);
            inFlight.delete(key);
            release(budget);
        });
    };
    if (budget.active < budget.limit) {
        budget.active++;
        run();
    } else {
        budget.waiting.push(run);
    }
    return result;
}

export async function disconnectRelaySubject(subject: string, accountIds: string[] = []): Promise<boolean> {
    if (!server) return false;
    try {
        const { io, clustered } = server;
        const revocation = { subject, accountIds };
        disconnectLocal(io, revocation);
        const peers = clustered ? await io.serverSideEmitWithAck(disconnectEvent, revocation) : [];
        const room = io.in([relaySubjectRoom(subject), ...accountIds.map(relayAccountRoom)]);
        return peers.every(ack => ack === true) && (await room.fetchSockets()).length === 0;
    } catch {
        return false;
    }
}

export async function authorizeRelayTunnel(accountId: string, binding: RelayBinding, close: () => void): Promise<(() => void) | null> {
    const rooms = [relaySubjectRoom(binding.subject), relayAccountRoom(accountId)];
    for (const room of rooms) {
        const peers = relayTunnels.get(room) ?? new Set<() => void>();
        peers.add(close);
        relayTunnels.set(room, peers);
    }
    const remove = () => {
        for (const room of rooms) {
            const peers = relayTunnels.get(room);
            peers?.delete(close);
            if (peers?.size === 0) relayTunnels.delete(room);
        }
    };
    if (await checkRelayConnection(accountId, binding) !== "active") { remove(); return null; }
    let checking = false;
    const timer = setInterval(async () => {
        if (checking) return;
        checking = true;
        if (await checkRelayConnection(accountId, binding, true) === "revoked") close();
        checking = false;
    }, recheckMs);
    timer.unref();
    return () => { clearInterval(timer); remove(); };
}

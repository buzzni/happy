import type { Server } from "socket.io";
import { isRelayBindingActive, type RelayBinding } from "@/app/auth/enterpriseRelayAccess";

const disconnectEvent = "enterprise-relay:disconnect";
const subjectRoom = (subject: string) => `enterprise-relay:subject:${subject}`;
const relayTunnels = new Map<string, Set<() => void>>();
let server: { io: Server; clustered: boolean } | undefined;

function disconnectLocal(io: Server, subject: string): void {
    io.local.in(subjectRoom(subject)).disconnectSockets(true);
    for (const close of relayTunnels.get(subject) ?? []) close();
}

export function installEnterpriseRelaySockets(io: Server, clustered: boolean): () => void {
    server = { io, clustered };
    io.on(disconnectEvent, (subject: string, done: (value: boolean) => void) => {
        disconnectLocal(io, subject);
        done(true);
    });
    // A replica cut off from Redis still enforces the authority of the DB.
    let running = false;
    const timer = setInterval(async () => {
        if (running) return;
        running = true;
        try {
            await Promise.all([...io.of("/").sockets.values()].map(async socket => {
                const binding = socket.data.relayBinding as RelayBinding | undefined;
                if (binding && !await checkRelayConnection(socket.data.userId, binding)) socket.disconnect(true);
            }));
        } finally {
            running = false;
        }
    }, 2_000);
    timer.unref();
    return () => { clearInterval(timer); server = undefined; };
}

export async function checkRelayConnection(accountId: string, binding: RelayBinding) {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            isRelayBindingActive(accountId, binding),
            new Promise<false>(resolve => { timeout = setTimeout(() => resolve(false), 2_000); }),
        ]);
    } finally {
        clearTimeout(timeout);
    }
}

export async function disconnectRelaySubject(subject: string): Promise<boolean> {
    if (!server) return false;
    try {
        const { io, clustered } = server;
        disconnectLocal(io, subject);
        const peers = clustered ? await io.serverSideEmitWithAck(disconnectEvent, subject) : [];
        return peers.every(ack => ack === true) && (await io.in(subjectRoom(subject)).fetchSockets()).length === 0;
    } catch {
        return false;
    }
}

export { subjectRoom as relaySubjectRoom };

export async function authorizeRelayTunnel(accountId: string, binding: RelayBinding, close: () => void): Promise<(() => void) | null> {
    const peers = relayTunnels.get(binding.subject) ?? new Set<() => void>();
    peers.add(close);
    relayTunnels.set(binding.subject, peers);
    const remove = () => {
        peers.delete(close);
        if (peers.size === 0) relayTunnels.delete(binding.subject);
    };
    if (!await checkRelayConnection(accountId, binding)) { remove(); return null; }
    let checking = false;
    const timer = setInterval(async () => {
        if (checking) return;
        checking = true;
        if (!await checkRelayConnection(accountId, binding)) close();
        checking = false;
    }, 2_000);
    timer.unref();
    return () => { clearInterval(timer); remove(); };
}

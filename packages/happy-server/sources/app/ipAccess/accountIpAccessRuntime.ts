/**
 * aplus-dev-studio-desktop specs/org-ip-access-control — the process-wide IP access decision and the
 * socket server it drops connections on. The socket server is created after the routes are
 * registered, so it is handed in later (`setIpAccessSocketServer`), like the managed RPC server.
 */
import type { Server } from 'socket.io';
import { db } from '@/storage/db';
import { verifyInternalToken } from '@/app/api/routes/internalFeedRoutes';
import {
    clientIpOf,
    createAccountIpAccess,
    ORGANIZATION_IP_NOT_ALLOWED_CODE,
    ORGANIZATION_IP_NOT_ALLOWED_MESSAGE,
    type IpAccessEntry,
} from './accountIpAccess';

export const accountIpAccess = createAccountIpAccess({
    async readAll() {
        const rows = await db.accountIpAccessRule.findMany();
        return new Map(rows.map((row) => [row.accountId, row.entries as IpAccessEntry[]]));
    },
    async write(accountId, entries) {
        if (entries === null) {
            await db.accountIpAccessRule.deleteMany({ where: { accountId } });
            return;
        }
        await db.accountIpAccessRule.upsert({ where: { accountId }, create: { accountId, entries }, update: { entries } });
    },
});

export function requestClientIp(headers: Record<string, unknown>, remoteAddress: string | undefined): string {
    return clientIpOf(headers, remoteAddress);
}

/**
 * The web server calling with an account's credential for itself (machine RPC pool, session stream,
 * admin machine list, merge acceptance) connects from its pod with no forwarded header, so its address
 * says nothing about the user. It proves itself with the internal shared secret, which its `/v1` proxy
 * never adds to relayed browser requests; any other in-cluster caller is still judged by its address.
 */
export function isInternalServiceCall(headers: Record<string, unknown>): boolean {
    const raw = headers['x-internal-token'];
    const value = Array.isArray(raw) ? raw[0] : raw;
    return verifyInternalToken(typeof value === 'string' ? value : undefined, process.env.INTERNAL_FEED_TOKEN);
}

/** Null when the account may proceed; otherwise the 403 body every client shows as "access restricted". */
export function ipAccessDenial(accountId: string, clientIp: string): null | { code: string; error: string; clientIp: string } {
    if (accountIpAccess.allowed(accountId, clientIp)) return null;
    return { code: ORGANIZATION_IP_NOT_ALLOWED_CODE, error: ORGANIZATION_IP_NOT_ALLOWED_MESSAGE, clientIp };
}

let socketServer: Server | null = null;

export function setIpAccessSocketServer(io: Server): void {
    socketServer = io;
}

/** Every replica's sockets of the account (the cluster adapter answers for its peers). */
export async function fetchAccountSockets(accountId: string) {
    return socketServer ? await socketServer.in(`user:${accountId}`).fetchSockets() as never[] : [];
}

/**
 * aplus-dev-studio-desktop specs/org-ip-access-control — the process-wide IP access decision and the
 * socket server it drops connections on. The socket server is created after the routes are
 * registered, so it is handed in later (`setIpAccessSocketServer`), like the managed RPC server.
 */
import type { Server } from 'socket.io';
import { db } from '@/storage/db';
import {
    clientIpOf,
    createAccountIpAccess,
    ORGANIZATION_IP_NOT_ALLOWED_CODE,
    ORGANIZATION_IP_NOT_ALLOWED_MESSAGE,
    type IpAccessEntry,
    type IpAccessParty,
} from './accountIpAccess';

export const accountIpAccess = createAccountIpAccess({
    async readAll() {
        const rows = await db.accountIpAccessRule.findMany();
        return new Map(rows.map((row) => [row.accountId, { entries: row.entries as IpAccessEntry[], remoteWorkBlocked: row.remoteWorkBlocked }]));
    },
    async write(accountId, rule) {
        if (rule === null) {
            await db.accountIpAccessRule.deleteMany({ where: { accountId } });
            return;
        }
        const { entries, remoteWorkBlocked } = rule;
        await db.accountIpAccessRule.upsert({ where: { accountId }, create: { accountId, entries, remoteWorkBlocked }, update: { entries, remoteWorkBlocked } });
    },
});

export function requestClientIp(headers: Record<string, unknown>, remoteAddress: string | undefined): string {
    return clientIpOf(headers, remoteAddress);
}

/** Null when the account may proceed; otherwise the 403 body every client shows as "access restricted". */
export function ipAccessDenial(accountId: string, clientIp: string, party: IpAccessParty = 'client'): null | { code: string; error: string; clientIp: string } {
    if (accountIpAccess.allowed(accountId, clientIp, party)) return null;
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

/** This replica's own sockets of the account, for re-judging them after a reload. */
export async function fetchLocalAccountSockets(accountId: string) {
    return socketServer ? await socketServer.in(`user:${accountId}`).local.fetchSockets() as never[] : [];
}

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
    readIpAccessEnforcement,
    ORGANIZATION_IP_NOT_ALLOWED_CODE,
    ORGANIZATION_IP_NOT_ALLOWED_MESSAGE,
    type IpAccessEntry,
} from './accountIpAccess';

export const accountIpAccess = createAccountIpAccess({
    async read(accountId) {
        const row = await db.accountIpAccessRule.findUnique({ where: { accountId } });
        return row ? row.entries as IpAccessEntry[] : null;
    },
    async write(accountId, entries) {
        if (entries === null) {
            await db.accountIpAccessRule.deleteMany({ where: { accountId } });
            return;
        }
        await db.accountIpAccessRule.upsert({ where: { accountId }, create: { accountId, entries }, update: { entries } });
    },
});

export const ipAccessEnforcing = readIpAccessEnforcement(process.env);
const trustProxy = process.env.HAPPY_TRUST_PROXY === '1';

export function requestClientIp(headers: Record<string, unknown>, remoteAddress: string | undefined): string {
    return clientIpOf(headers, remoteAddress, trustProxy);
}

/** Null when the account may proceed; otherwise the 403 body every client shows as "access restricted". */
export async function ipAccessDenial(accountId: string, clientIp: string): Promise<null | { code: string; error: string; clientIp: string }> {
    if (!ipAccessEnforcing || await accountIpAccess.allowed(accountId, clientIp)) return null;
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

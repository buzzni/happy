/**
 * aplus-dev-studio-desktop specs/org-ip-access-control — an organization's sync account may be reached
 * only from the addresses its web console allows.
 *
 * The web server owns the policy and pushes each organization account's list here
 * (`/v1/internal/account-ip-access`) because this server cannot see organizations. Every REST call
 * and socket of that account is then decided here, where the credential kind is known: device-bound
 * daemon credentials (work-machine execution, managed runtime) are exempt, account bearers and
 * browser credentials are not (R11 — a daemon holding an account bearer cannot be told from an app).
 *
 * R18 — an organization may allow remote work (`remoteWorkBlocked: false`): people then reach it from
 * anywhere, and only the connections that do the work — work PC and agent sockets, including
 * device-bound work PC credentials — must come from a listed address. Managed runtimes and the
 * cluster stay exempt either way.
 *
 * The address matcher mirrors aplus-dev-studio `packages/web-ui/src/lib/ipAccessPolicy.ts`, which
 * also validates the list before it is sent. Change both together.
 */
import { z } from 'zod';

export const ORGANIZATION_IP_NOT_ALLOWED_CODE = 'ORGANIZATION_IP_NOT_ALLOWED';
export const ORGANIZATION_IP_NOT_ALLOWED_MESSAGE = '해당 조직에서 허용한 IP 주소가 아닙니다. 사내 네트워크 또는 VPN에 연결한 후 다시 시도해 주세요.';
/** Emitted to a socket right before it is dropped, so a client can show why. */
export const ORGANIZATION_IP_NOT_ALLOWED_EVENT = 'organization-ip-not-allowed';

export type IpAccessEntry = { cidr: string; note?: string };
export type AccountIpRule = { entries: IpAccessEntry[]; remoteWorkBlocked: boolean };

const IPV4_MAPPED_HIGH = 0xffffn;

function parseIpv4(text: string): bigint | null {
    const parts = text.split('.');
    if (parts.length !== 4) return null;
    let value = 0n;
    for (const part of parts) {
        if (!/^\d{1,3}$/.test(part) || Number(part) > 255) return null;
        value = (value << 8n) | BigInt(Number(part));
    }
    return value;
}

function parseIpv6(text: string): bigint | null {
    if (!/^[0-9a-fA-F:.]+$/.test(text)) return null;
    const halves = text.split('::');
    if (halves.length > 2) return null;
    const groups = (half: string): number[] | null => {
        if (!half) return [];
        const out: number[] = [];
        const pieces = half.split(':');
        for (let i = 0; i < pieces.length; i++) {
            const piece = pieces[i];
            if (i === pieces.length - 1 && piece.includes('.')) {
                const v4 = parseIpv4(piece);
                if (v4 === null) return null;
                out.push(Number(v4 >> 16n), Number(v4 & 0xffffn));
                continue;
            }
            if (!/^[0-9a-fA-F]{1,4}$/.test(piece)) return null;
            out.push(parseInt(piece, 16));
        }
        return out;
    };
    const head = groups(halves[0]);
    const tail = halves.length === 2 ? groups(halves[1]) : [];
    if (!head || !tail) return null;
    const missing = 8 - head.length - tail.length;
    if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
    const all = [...head, ...Array<number>(halves.length === 2 ? missing : 0).fill(0), ...tail];
    return all.reduce((value, group) => (value << 16n) | BigInt(group), 0n);
}

function parseAddress(text: string): { version: 4 | 6; value: bigint } | null {
    const v4 = parseIpv4(text);
    if (v4 !== null) return { version: 4, value: v4 };
    const v6 = parseIpv6(text);
    if (v6 === null) return null;
    if (v6 >> 32n === IPV4_MAPPED_HIGH) return { version: 4, value: v6 & 0xffffffffn };
    return { version: 6, value: v6 };
}

function mask(version: 4 | 6, bits: number): bigint {
    const width = version === 4 ? 32 : 128;
    return bits === 0 ? 0n : ((1n << BigInt(bits)) - 1n) << BigInt(width - bits);
}

function parseNetwork(cidr: string): { version: 4 | 6; network: bigint; bits: number } | null {
    const [addressText, prefixText, ...rest] = cidr.trim().split('/');
    if (rest.length) return null;
    const address = parseAddress(addressText);
    if (!address) return null;
    const width = address.version === 4 ? 32 : 128;
    const bits = prefixText === undefined ? width : Number(prefixText);
    if (!Number.isInteger(bits) || bits < 1 || bits > width) return null;
    return { version: address.version, network: address.value & mask(address.version, bits), bits };
}

export function isIpAllowed(ip: string, entries: readonly { cidr: string }[]): boolean {
    const address = parseAddress(ip.trim());
    if (!address) return false;
    return entries.some((entry) => {
        const network = parseNetwork(entry.cidr);
        return network !== null && network.version === address.version
            && (address.value & mask(network.version, network.bits)) === network.network;
    });
}

/** Private and loopback ranges: the ingress controller and the web server's `/v1` proxy connect from here. */
const INTERNAL_PEERS = [
    '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10', '127.0.0.0/8',
    '::1/128', 'fc00::/7', 'fe80::/10',
].map((cidr) => ({ cidr }));

/**
 * The caller's address. In production nobody reaches this server directly: the ingress writes the
 * real client into `X-Forwarded-For` (its first value) and the web server's `/v1` proxy passes that
 * header on unchanged, both connecting from inside the network. So the header is believed only when
 * the peer is internal; from any other peer it is caller-controlled and the peer address counts.
 * No setting is needed, which keeps the organization admin's switch the only on/off.
 */
export function clientIpOf(headers: Record<string, unknown>, remoteAddress: string | undefined): string {
    const peer = remoteAddress ?? '';
    if (!isIpAllowed(peer, INTERNAL_PEERS)) return peer;
    const forwarded = String(headers['x-forwarded-for'] ?? '').split(',')[0].trim();
    return parseAddress(forwarded) ? forwarded : peer;
}

/**
 * A call from inside the network that no ingress forwarded is the cluster's own service — the web
 * server using an organization's credential for itself (machine RPC pool, session stream, admin and
 * merge calls). Every outside request passes the ingress, which writes `X-Forwarded-For`, so no client
 * can arrive this way; the pod's address says nothing about the user, so the call stays out of IP control.
 */
export function isInClusterServiceCall(headers: Record<string, unknown>, remoteAddress: string | undefined): boolean {
    return isIpAllowed(remoteAddress ?? '', INTERNAL_PEERS) && String(headers['x-forwarded-for'] ?? '').trim() === '';
}

/**
 * Who a connection is, for the IP decision: the cluster and managed runtimes (`exempt`), a work PC
 * holding a device-bound credential (`device`), a work PC or agent on an account bearer (`work`, a
 * machine- or session-scoped socket), or a person's app (`client`). REST callers are `client`: an
 * account bearer there cannot be told from an app.
 */
export type IpAccessParty = 'client' | 'work' | 'device' | 'exempt';

export function socketIpAccessParty(data: Record<string, unknown> | undefined): IpAccessParty {
    if (data?.managedDaemon || data?.inClusterService) return 'exempt';
    if (data?.workMachineExecution) return 'device';
    return data?.clientType === 'machine-scoped' || data?.clientType === 'session-scoped' ? 'work' : 'client';
}

/** No rule lets everyone in. Remote work blocked checks everyone but device-bound work PCs (R11); allowed, only work PCs and agents (R18). */
export function ruleAllows(rule: AccountIpRule | undefined, ip: string, party: IpAccessParty): boolean {
    if (!rule || party === 'exempt') return true;
    const checked = rule.remoteWorkBlocked ? party !== 'device' : party !== 'client';
    return !checked || isIpAllowed(ip, rule.entries);
}

export type AccountIpRuleStore = {
    readAll(): Promise<Map<string, AccountIpRule>>;
    write(accountId: string, rule: AccountIpRule | null): Promise<void>;
};

const DEFAULT_REFRESH_MS = 30_000;
const DEFAULT_INITIAL_ATTEMPTS = 5;
const DEFAULT_RETRY_DELAY_MS = 2_000;

type Rules = ReadonlyMap<string, AccountIpRule>;

/**
 * Every rule held in memory: the table holds only IP-controlled organization accounts, so a request
 * is decided without touching the database and an unused feature costs nothing. Each replica reloads
 * the snapshot on start and every interval; a push applies at once on the replica that received it,
 * and sockets already open anywhere are dropped by the push itself (`applyAccountIpAccessUpdate`).
 */
export function createAccountIpAccess(store: AccountIpRuleStore) {
    let rules: Rules = new Map();
    // Bumped by every push, so a reload that read the table before the push does not put the older list back.
    let generation = 0;

    async function refresh(): Promise<Rules> {
        const startedAt = generation;
        const next = await store.readAll();
        if (startedAt === generation) rules = next;
        return rules;
    }

    return {
        allowed(accountId: string, ip: string, party: IpAccessParty = 'client'): boolean {
            return ruleAllows(rules.get(accountId), ip, party);
        },
        refresh,
        async save(accountId: string, rule: AccountIpRule | null): Promise<void> {
            await store.write(accountId, rule);
            generation += 1;
            const next = new Map(rules);
            if (rule) next.set(accountId, rule); else next.delete(accountId);
            rules = next;
        },
        /**
         * Loads before serving, retrying a few times and otherwise failing the start: serving without
         * the rules would let every controlled account in from anywhere (R9, fail-closed). Then keeps
         * reloading — a failed reload keeps the last snapshot — and hands each reload to `onRefreshed`.
         */
        async start(options: {
            intervalMs?: number;
            initialAttempts?: number;
            retryDelayMs?: number;
            onError?: (error: unknown) => void;
            onRefreshed?: (rules: Rules) => unknown;
        } = {}): Promise<() => void> {
            const { intervalMs = DEFAULT_REFRESH_MS, initialAttempts = DEFAULT_INITIAL_ATTEMPTS, retryDelayMs = DEFAULT_RETRY_DELAY_MS } = options;
            const onError = options.onError ?? (() => {});
            for (let attempt = 1; ; attempt += 1) {
                try { await refresh(); break; } catch (error) {
                    if (attempt >= initialAttempts) throw error;
                    onError(error);
                    await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
                }
            }
            const reload = async () => {
                const current = await refresh();
                await options.onRefreshed?.(current);
            };
            const timer = setInterval(() => { void reload().catch(onError); }, intervalMs);
            timer.unref?.();
            return () => clearInterval(timer);
        },
    };
}

export type AccountIpAccess = ReturnType<typeof createAccountIpAccess>;

export const AccountIpAccessUpdateSchema = z.object({
    accountId: z.string().min(1).max(200),
    entries: z.array(z.object({ cidr: z.string().min(1).max(100), note: z.string().max(500).optional() })).max(100).nullable(),
    /** Absent from a web server that predates R18: remote work stays blocked. */
    remoteWorkBlocked: z.boolean().optional(),
});

type DroppableSocket = {
    data: Record<string, unknown> & { clientIp?: unknown };
    disconnect(close?: boolean): unknown;
};

function dropOutside(sockets: DroppableSocket[], rule: AccountIpRule): number {
    let dropped = 0;
    for (const socket of sockets) {
        const clientIp = typeof socket.data.clientIp === 'string' ? socket.data.clientIp : '';
        if (ruleAllows(rule, clientIp, socketIpAccessParty(socket.data))) continue;
        // No notice event here: a socket fetched across the cluster is driven through the adapter, and an
        // emit there does not reliably arrive before the disconnect. The client learns why when it
        // reconnects — the handshake refuses it with ORGANIZATION_IP_NOT_ALLOWED and the same `data`.
        socket.disconnect(true);
        dropped += 1;
    }
    return dropped;
}

/** Store the pushed rule, then drop the account's open sockets that the new rule shuts out (R7a). */
export async function applyAccountIpAccessUpdate(
    input: z.infer<typeof AccountIpAccessUpdateSchema>,
    deps: { access: AccountIpAccess; fetchAccountSockets: (accountId: string) => Promise<DroppableSocket[]> },
): Promise<{ ok: true; disconnected: number }> {
    const rule = input.entries === null ? null : { entries: input.entries, remoteWorkBlocked: input.remoteWorkBlocked ?? true };
    await deps.access.save(input.accountId, rule);
    if (rule === null) return { ok: true, disconnected: 0 };
    return { ok: true, disconnected: dropOutside(await deps.fetchAccountSockets(input.accountId), rule) };
}

/**
 * After each reload, re-judge this replica's own open sockets of every controlled account. A socket
 * dropped by a push may reconnect to a replica that still held the older list; this closes it within
 * one reload interval.
 */
export async function dropSocketsOutsideRules(
    rules: Rules,
    fetchLocalSockets: (accountId: string) => Promise<DroppableSocket[]>,
): Promise<number> {
    let dropped = 0;
    for (const [accountId, rule] of rules) dropped += dropOutside(await fetchLocalSockets(accountId), rule);
    return dropped;
}

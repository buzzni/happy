import { describe, expect, it, vi } from 'vitest';
import {
    clientIpOf,
    createAccountIpAccess,
    isIpAllowed,
    isIpAccessExemptSocket,
    isInClusterServiceCall,
    applyAccountIpAccessUpdate,
    AccountIpAccessUpdateSchema,
} from './accountIpAccess';

/**
 * aplus-dev-studio-desktop specs/org-ip-access-control — an organization's sync account is reachable
 * only from the addresses its web console allows. The web server pushes the list; this server decides
 * every REST call and socket of that account, except device-bound daemon credentials (R11).
 */
const office = [{ cidr: '203.0.113.0/24' }, { cidr: '2001:db8:1::/48' }];

describe('isIpAllowed', () => {
    it.each([
        ['203.0.113.25', true],
        ['::ffff:203.0.113.25', true],
        ['203.0.114.1', false],
        ['2001:db8:1:2::1', true],
        ['2001:db8:2::1', false],
        ['', false],
        ['garbage', false],
    ])('%s → %s', (ip, allowed) => {
        expect(isIpAllowed(ip, office)).toBe(allowed);
    });
});

describe('clientIpOf', () => {
    const headers = { 'x-forwarded-for': '203.0.113.25, 10.0.0.2' };

    it.each(['10.0.0.9', '172.20.1.4', '192.168.0.3', '127.0.0.1', '::1', '::ffff:10.1.2.3', 'fd00::5'])(
        'reads the address the ingress wrote when the peer %s is inside the network',
        (peer) => {
            expect(clientIpOf(headers, peer)).toBe('203.0.113.25');
        },
    );

    it('ignores the header from a peer on the internet, where anyone could write it', () => {
        expect(clientIpOf(headers, '198.51.100.7')).toBe('198.51.100.7');
    });

    it('falls back to the peer when the header is missing or is not an address', () => {
        expect(clientIpOf({}, '10.0.0.9')).toBe('10.0.0.9');
        expect(clientIpOf({ 'x-forwarded-for': 'unknown' }, '10.0.0.9')).toBe('10.0.0.9');
        expect(clientIpOf({}, undefined)).toBe('');
    });
});

describe('isInClusterServiceCall', () => {
    it('is a call from inside the network that no ingress forwarded, such as the web server for itself', () => {
        expect(isInClusterServiceCall({}, '10.4.5.6')).toBe(true);
        expect(isInClusterServiceCall({}, '::ffff:172.20.1.4')).toBe(true);
    });

    it('is not a relayed user request, a call from the internet, or a header that is not an address', () => {
        expect(isInClusterServiceCall({ 'x-forwarded-for': '198.51.100.9' }, '10.4.5.6')).toBe(false);
        expect(isInClusterServiceCall({ 'x-forwarded-for': 'unknown' }, '10.4.5.6')).toBe(false);
        expect(isInClusterServiceCall({}, '198.51.100.7')).toBe(false);
        expect(isInClusterServiceCall({}, undefined)).toBe(false);
    });
});

describe('isIpAccessExemptSocket', () => {
    it('exempts device-bound daemon credentials and the cluster\'s own sockets, nothing else', () => {
        expect(isIpAccessExemptSocket({ workMachineExecution: {} })).toBe(true);
        expect(isIpAccessExemptSocket({ managedDaemon: {} })).toBe(true);
        expect(isIpAccessExemptSocket({ inClusterService: true })).toBe(true);
        expect(isIpAccessExemptSocket({ clientType: 'machine-scoped' })).toBe(false);
        expect(isIpAccessExemptSocket({ clientType: 'user-scoped' })).toBe(false);
    });
});

function store(initial: Record<string, { cidr: string }[]> = {}) {
    const rows = new Map(Object.entries(initial));
    return {
        rows,
        readAll: vi.fn(async () => new Map(rows)),
        write: vi.fn(async (accountId: string, entries: { cidr: string }[] | null) => {
            if (entries) rows.set(accountId, entries); else rows.delete(accountId);
        }),
    };
}

describe('createAccountIpAccess', () => {
    it('decides from a snapshot of every rule, so a request never waits on the database', async () => {
        const rules = store({ 'acct-org': office });
        const access = createAccountIpAccess(rules);
        await access.refresh();
        expect(access.allowed('acct-personal', '198.51.100.9')).toBe(true);
        expect(access.allowed('acct-org', '198.51.100.9')).toBe(false);
        expect(access.allowed('acct-org', '203.0.113.25')).toBe(true);
        expect(rules.readAll).toHaveBeenCalledTimes(1);
    });

    it('applies a pushed rule on this server at once', async () => {
        const access = createAccountIpAccess(store());
        await access.save('acct-org', office);
        expect(access.allowed('acct-org', '198.51.100.9')).toBe(false);
        await access.save('acct-org', null);
        expect(access.allowed('acct-org', '198.51.100.9')).toBe(true);
    });

    it('keeps the last snapshot when a refresh fails', async () => {
        const rules = store({ 'acct-org': office });
        const access = createAccountIpAccess(rules);
        await access.refresh();
        rules.readAll.mockRejectedValueOnce(new Error('db down'));
        await expect(access.refresh()).rejects.toThrow('db down');
        expect(access.allowed('acct-org', '198.51.100.9')).toBe(false);
    });

    it('refreshes on start and on every interval until stopped', async () => {
        vi.useFakeTimers();
        try {
            const rules = store();
            const access = createAccountIpAccess(rules);
            const stop = await access.start(1000);
            expect(rules.readAll).toHaveBeenCalledTimes(1);
            rules.rows.set('acct-org', office);
            await vi.advanceTimersByTimeAsync(1000);
            expect(access.allowed('acct-org', '198.51.100.9')).toBe(false);
            stop();
            await vi.advanceTimersByTimeAsync(5000);
            expect(rules.readAll).toHaveBeenCalledTimes(2);
        } finally {
            vi.useRealTimers();
        }
    });
});

describe('applyAccountIpAccessUpdate', () => {
    function socket(data: Record<string, unknown>, clientIp: string) {
        return { data: { ...data, clientIp }, disconnect: vi.fn() };
    }

    it('saves the rule and drops the account sockets that are now outside, keeping daemon grants', async () => {
        const rules = store();
        const access = createAccountIpAccess(rules);
        const inside = socket({ clientType: 'user-scoped' }, '203.0.113.25');
        const outside = socket({ clientType: 'user-scoped' }, '198.51.100.9');
        const daemon = socket({ workMachineExecution: {} }, '198.51.100.9');
        const fetchAccountSockets = vi.fn(async () => [inside, outside, daemon]);

        const result = await applyAccountIpAccessUpdate({ accountId: 'acct-org', entries: office }, {
            access, fetchAccountSockets,
        });

        expect(rules.write).toHaveBeenCalledWith('acct-org', office);
        expect(fetchAccountSockets).toHaveBeenCalledWith('acct-org');
        expect(outside.disconnect).toHaveBeenCalledWith(true);
        expect(inside.disconnect).not.toHaveBeenCalled();
        expect(daemon.disconnect).not.toHaveBeenCalled();
        expect(result).toEqual({ ok: true, disconnected: 1 });
    });
});

describe('AccountIpAccessUpdateSchema', () => {
    it('accepts a list or null and refuses anything else', () => {
        expect(AccountIpAccessUpdateSchema.safeParse({ accountId: 'a', entries: office }).success).toBe(true);
        expect(AccountIpAccessUpdateSchema.safeParse({ accountId: 'a', entries: null }).success).toBe(true);
        expect(AccountIpAccessUpdateSchema.safeParse({ accountId: '', entries: null }).success).toBe(false);
        expect(AccountIpAccessUpdateSchema.safeParse({ accountId: 'a', entries: [{ cidr: 1 }] }).success).toBe(false);
    });
});

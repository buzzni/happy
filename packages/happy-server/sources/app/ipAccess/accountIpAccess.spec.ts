import { describe, expect, it, vi } from 'vitest';
import {
    clientIpOf,
    createAccountIpAccess,
    isIpAllowed,
    isIpAccessExemptSocket,
    readIpAccessEnforcement,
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
    it('reads the address the ingress wrote only when the server is told to trust it', () => {
        const headers = { 'x-forwarded-for': '203.0.113.25, 10.0.0.2' };
        expect(clientIpOf(headers, '10.0.0.9', true)).toBe('203.0.113.25');
        expect(clientIpOf(headers, '10.0.0.9', false)).toBe('10.0.0.9');
    });

    it('falls back to the peer address when no header is present', () => {
        expect(clientIpOf({}, '::ffff:198.51.100.7', true)).toBe('::ffff:198.51.100.7');
        expect(clientIpOf({}, undefined, true)).toBe('');
    });
});

describe('readIpAccessEnforcement', () => {
    it('enforces only when explicitly switched on', () => {
        expect(readIpAccessEnforcement({ HAPPY_IP_ACCESS_ENFORCEMENT: '1' })).toBe(true);
        expect(readIpAccessEnforcement({})).toBe(false);
        expect(readIpAccessEnforcement({ HAPPY_IP_ACCESS_ENFORCEMENT: 'true' })).toBe(false);
    });
});

describe('isIpAccessExemptSocket', () => {
    it('exempts device-bound daemon credentials and nothing else', () => {
        expect(isIpAccessExemptSocket({ workMachineExecution: {} })).toBe(true);
        expect(isIpAccessExemptSocket({ managedDaemon: {} })).toBe(true);
        expect(isIpAccessExemptSocket({ clientType: 'machine-scoped' })).toBe(false);
        expect(isIpAccessExemptSocket({ clientType: 'user-scoped' })).toBe(false);
    });
});

function store(initial: Record<string, { cidr: string }[]> = {}) {
    const rows = new Map(Object.entries(initial));
    return {
        rows,
        read: vi.fn(async (accountId: string) => rows.get(accountId) ?? null),
        write: vi.fn(async (accountId: string, entries: { cidr: string }[] | null) => {
            if (entries) rows.set(accountId, entries); else rows.delete(accountId);
        }),
    };
}

describe('createAccountIpAccess', () => {
    it('allows accounts without a rule and decides accounts with one', async () => {
        const access = createAccountIpAccess(store({ 'acct-org': office }));
        await expect(access.allowed('acct-personal', '198.51.100.9')).resolves.toBe(true);
        await expect(access.allowed('acct-org', '198.51.100.9')).resolves.toBe(false);
        await expect(access.allowed('acct-org', '203.0.113.25')).resolves.toBe(true);
    });

    it('caches a rule for a while and forgets it when it is saved', async () => {
        const rules = store({ 'acct-org': office });
        let now = 0;
        const access = createAccountIpAccess(rules, { now: () => now, ttlMs: 1000 });
        await access.allowed('acct-org', '203.0.113.25');
        await access.allowed('acct-org', '203.0.113.25');
        expect(rules.read).toHaveBeenCalledTimes(1);

        now = 1001;
        await access.allowed('acct-org', '203.0.113.25');
        expect(rules.read).toHaveBeenCalledTimes(2);

        await access.save('acct-org', null);
        await expect(access.allowed('acct-org', '198.51.100.9')).resolves.toBe(true);
    });
});

describe('applyAccountIpAccessUpdate', () => {
    function socket(data: Record<string, unknown>, clientIp: string) {
        return { data: { ...data, clientIp }, emit: vi.fn(), disconnect: vi.fn() };
    }

    it('saves the rule and drops the account sockets that are now outside, keeping daemon grants', async () => {
        const rules = store();
        const access = createAccountIpAccess(rules);
        const inside = socket({ clientType: 'user-scoped' }, '203.0.113.25');
        const outside = socket({ clientType: 'user-scoped' }, '198.51.100.9');
        const daemon = socket({ workMachineExecution: {} }, '198.51.100.9');
        const fetchAccountSockets = vi.fn(async () => [inside, outside, daemon]);

        const result = await applyAccountIpAccessUpdate({ accountId: 'acct-org', entries: office }, {
            access, fetchAccountSockets, enforcing: true,
        });

        expect(rules.write).toHaveBeenCalledWith('acct-org', office);
        expect(fetchAccountSockets).toHaveBeenCalledWith('acct-org');
        expect(outside.emit).toHaveBeenCalledWith('organization-ip-not-allowed', expect.objectContaining({ clientIp: '198.51.100.9' }));
        expect(outside.disconnect).toHaveBeenCalledWith(true);
        expect(inside.disconnect).not.toHaveBeenCalled();
        expect(daemon.disconnect).not.toHaveBeenCalled();
        expect(result).toEqual({ ok: true, enforcing: true, disconnected: 1 });
    });

    it('stores the rule but leaves sockets alone while enforcement is off', async () => {
        const access = createAccountIpAccess(store());
        const outside = socket({ clientType: 'user-scoped' }, '198.51.100.9');
        const result = await applyAccountIpAccessUpdate({ accountId: 'acct-org', entries: office }, {
            access, fetchAccountSockets: async () => [outside], enforcing: false,
        });
        expect(outside.disconnect).not.toHaveBeenCalled();
        expect(result).toEqual({ ok: true, enforcing: false, disconnected: 0 });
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

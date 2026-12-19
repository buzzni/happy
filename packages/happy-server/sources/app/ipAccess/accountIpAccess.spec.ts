import { describe, expect, it, vi } from 'vitest';
import {
    clientIpOf,
    createAccountIpAccess,
    isIpAllowed,
    socketIpAccessParty,
    isInClusterServiceCall,
    applyAccountIpAccessUpdate,
    dropSocketsOutsideRules,
    AccountIpAccessUpdateSchema,
} from './accountIpAccess';

/**
 * aplus-dev-studio-desktop specs/org-ip-access-control — an organization's sync account is reachable
 * only from the addresses its web console allows. The web server pushes the list; this server decides
 * every REST call and socket of that account, except device-bound daemon credentials (R11).
 */
const office = [{ cidr: '203.0.113.0/24' }, { cidr: '2001:db8:1::/48' }];
/** The default: outside the list nobody reaches the organization (remote work blocked). */
const officeOnly = { entries: office, remoteWorkBlocked: true };
/** Remote work allowed: people reach the organization from anywhere, its work runs only on PCs inside the list. */
const remoteWork = { entries: office, remoteWorkBlocked: false };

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

describe('socketIpAccessParty', () => {
    it('tells the cluster and managed runtimes, device-bound work PCs, work PC or agent sockets and people apart', () => {
        expect(socketIpAccessParty({ managedDaemon: {} })).toBe('exempt');
        expect(socketIpAccessParty({ inClusterService: true })).toBe('exempt');
        expect(socketIpAccessParty({ workMachineExecution: {}, clientType: 'machine-scoped' })).toBe('device');
        expect(socketIpAccessParty({ clientType: 'machine-scoped' })).toBe('work');
        expect(socketIpAccessParty({ clientType: 'session-scoped' })).toBe('work');
        expect(socketIpAccessParty({ clientType: 'user-scoped' })).toBe('client');
        expect(socketIpAccessParty({})).toBe('client');
    });
});

function store(initial: Record<string, { entries: { cidr: string }[]; remoteWorkBlocked: boolean }> = {}) {
    const rows = new Map(Object.entries(initial));
    return {
        rows,
        readAll: vi.fn(async () => new Map(rows)),
        write: vi.fn(async (accountId: string, rule: { entries: { cidr: string }[]; remoteWorkBlocked: boolean } | null) => {
            if (rule) rows.set(accountId, rule); else rows.delete(accountId);
        }),
    };
}

describe('createAccountIpAccess', () => {
    it('decides from a snapshot of every rule, so a request never waits on the database', async () => {
        const rules = store({ 'acct-org': officeOnly });
        const access = createAccountIpAccess(rules);
        await access.refresh();
        expect(access.allowed('acct-personal', '198.51.100.9')).toBe(true);
        expect(access.allowed('acct-org', '198.51.100.9')).toBe(false);
        expect(access.allowed('acct-org', '203.0.113.25')).toBe(true);
        expect(rules.readAll).toHaveBeenCalledTimes(1);
    });

    it('applies a pushed rule on this server at once', async () => {
        const access = createAccountIpAccess(store());
        await access.save('acct-org', officeOnly);
        expect(access.allowed('acct-org', '198.51.100.9')).toBe(false);
        await access.save('acct-org', null);
        expect(access.allowed('acct-org', '198.51.100.9')).toBe(true);
    });

    it('keeps the last snapshot when a refresh fails', async () => {
        const rules = store({ 'acct-org': officeOnly });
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
            const stop = await access.start({ intervalMs: 1000 });
            expect(rules.readAll).toHaveBeenCalledTimes(1);
            rules.rows.set('acct-org', officeOnly);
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

describe('createAccountIpAccess with remote work allowed (remoteWorkBlocked: false)', () => {
    it('lets people in from anywhere but keeps work PCs and agents to the listed addresses', async () => {
        const access = createAccountIpAccess(store({ 'acct-org': remoteWork }));
        await access.refresh();
        expect(access.allowed('acct-org', '198.51.100.9')).toBe(true);
        expect(access.allowed('acct-org', '198.51.100.9', 'client')).toBe(true);
        expect(access.allowed('acct-org', '198.51.100.9', 'work')).toBe(false);
        expect(access.allowed('acct-org', '198.51.100.9', 'device')).toBe(false);
        expect(access.allowed('acct-org', '203.0.113.25', 'work')).toBe(true);
        expect(access.allowed('acct-org', '203.0.113.25', 'device')).toBe(true);
        expect(access.allowed('acct-org', '198.51.100.9', 'exempt')).toBe(true);
    });

    it('keeps today\'s rule when remote work is blocked: people and account-bearer work PCs inside the list, device-bound work PCs exempt', async () => {
        const access = createAccountIpAccess(store({ 'acct-org': officeOnly }));
        await access.refresh();
        expect(access.allowed('acct-org', '198.51.100.9', 'client')).toBe(false);
        expect(access.allowed('acct-org', '198.51.100.9', 'work')).toBe(false);
        expect(access.allowed('acct-org', '198.51.100.9', 'device')).toBe(true);
        expect(access.allowed('acct-other', '198.51.100.9', 'work')).toBe(true);
    });
});

describe('createAccountIpAccess start (R9 fail-closed)', () => {
    it('refuses to start when the rules cannot be read, after retrying, instead of letting everyone in', async () => {
        const rules = store();
        rules.readAll.mockRejectedValue(new Error('db down'));
        const access = createAccountIpAccess(rules);
        await expect(access.start({ initialAttempts: 3, retryDelayMs: 0 })).rejects.toThrow('db down');
        expect(rules.readAll).toHaveBeenCalledTimes(3);
    });

    it('starts once a retry reads the rules', async () => {
        const rules = store({ 'acct-org': officeOnly });
        rules.readAll.mockRejectedValueOnce(new Error('db blip'));
        const access = createAccountIpAccess(rules);
        const stop = await access.start({ initialAttempts: 3, retryDelayMs: 0 });
        stop();
        expect(access.allowed('acct-org', '198.51.100.9')).toBe(false);
    });

    it('does not let a reload that began before a push put the older list back', async () => {
        const rules = store();
        let finishRead: (value: Map<string, typeof officeOnly>) => void = () => {};
        rules.readAll.mockImplementationOnce(() => new Promise((resolve) => { finishRead = resolve; }));
        const access = createAccountIpAccess(rules);
        const reload = access.refresh();
        await access.save('acct-org', officeOnly);
        finishRead(new Map());
        await reload;
        expect(access.allowed('acct-org', '198.51.100.9')).toBe(false);
    });

    it('hands every reload to onRefreshed so open sockets are judged again', async () => {
        vi.useFakeTimers();
        try {
            const rules = store();
            const onRefreshed = vi.fn();
            const stop = await createAccountIpAccess(rules).start({ intervalMs: 1000, onRefreshed });
            rules.rows.set('acct-org', officeOnly);
            await vi.advanceTimersByTimeAsync(1000);
            expect(onRefreshed).toHaveBeenLastCalledWith(new Map([['acct-org', officeOnly]]));
            stop();
        } finally {
            vi.useRealTimers();
        }
    });
});

describe('dropSocketsOutsideRules', () => {
    it('drops this replica\'s sockets that a reload now shuts out, such as one that reconnected here before the push arrived', async () => {
        const outside = { data: { clientType: 'user-scoped', clientIp: '198.51.100.9' }, disconnect: vi.fn() };
        const inside = { data: { clientType: 'user-scoped', clientIp: '203.0.113.25' }, disconnect: vi.fn() };
        const daemon = { data: { managedDaemon: {}, clientIp: '198.51.100.9' }, disconnect: vi.fn() };
        const fetchLocalSockets = vi.fn(async () => [outside, inside, daemon]);

        const dropped = await dropSocketsOutsideRules(new Map([['acct-org', officeOnly]]), fetchLocalSockets);

        expect(fetchLocalSockets).toHaveBeenCalledWith('acct-org');
        expect(outside.disconnect).toHaveBeenCalledWith(true);
        expect(inside.disconnect).not.toHaveBeenCalled();
        expect(daemon.disconnect).not.toHaveBeenCalled();
        expect(dropped).toBe(1);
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

        expect(rules.write).toHaveBeenCalledWith('acct-org', officeOnly);
        expect(fetchAccountSockets).toHaveBeenCalledWith('acct-org');
        expect(outside.disconnect).toHaveBeenCalledWith(true);
        expect(inside.disconnect).not.toHaveBeenCalled();
        expect(daemon.disconnect).not.toHaveBeenCalled();
        expect(result).toEqual({ ok: true, disconnected: 1 });
    });
});

describe('applyAccountIpAccessUpdate with remote work allowed', () => {
    it('keeps people outside connected and drops work PCs and agents outside the list', async () => {
        const rules = store();
        const access = createAccountIpAccess(rules);
        const person = { data: { clientType: 'user-scoped', clientIp: '198.51.100.9' }, disconnect: vi.fn() };
        const homePc = { data: { clientType: 'machine-scoped', clientIp: '198.51.100.9' }, disconnect: vi.fn() };
        const homeAgent = { data: { clientType: 'session-scoped', clientIp: '198.51.100.9' }, disconnect: vi.fn() };
        const homeDevice = { data: { workMachineExecution: {}, clientType: 'machine-scoped', clientIp: '198.51.100.9' }, disconnect: vi.fn() };
        const officePc = { data: { clientType: 'machine-scoped', clientIp: '203.0.113.41' }, disconnect: vi.fn() };

        const result = await applyAccountIpAccessUpdate({ accountId: 'acct-org', entries: office, remoteWorkBlocked: false }, {
            access, fetchAccountSockets: vi.fn(async () => [person, homePc, homeAgent, homeDevice, officePc]),
        });

        expect(rules.write).toHaveBeenCalledWith('acct-org', remoteWork);
        expect(person.disconnect).not.toHaveBeenCalled();
        expect(officePc.disconnect).not.toHaveBeenCalled();
        expect(homePc.disconnect).toHaveBeenCalledWith(true);
        expect(homeAgent.disconnect).toHaveBeenCalledWith(true);
        expect(homeDevice.disconnect).toHaveBeenCalledWith(true);
        expect(result).toEqual({ ok: true, disconnected: 3 });
    });

    it('treats a push without the field as remote work blocked, so an older web server keeps today\'s rule', async () => {
        const rules = store();
        await applyAccountIpAccessUpdate({ accountId: 'acct-org', entries: office }, { access: createAccountIpAccess(rules), fetchAccountSockets: vi.fn(async () => []) });
        expect(rules.write).toHaveBeenCalledWith('acct-org', officeOnly);
    });
});

describe('AccountIpAccessUpdateSchema', () => {
    it('accepts a list or null and refuses anything else', () => {
        expect(AccountIpAccessUpdateSchema.safeParse({ accountId: 'a', entries: office }).success).toBe(true);
        expect(AccountIpAccessUpdateSchema.safeParse({ accountId: 'a', entries: null }).success).toBe(true);
        expect(AccountIpAccessUpdateSchema.safeParse({ accountId: '', entries: null }).success).toBe(false);
        expect(AccountIpAccessUpdateSchema.safeParse({ accountId: 'a', entries: [{ cidr: 1 }] }).success).toBe(false);
        expect(AccountIpAccessUpdateSchema.safeParse({ accountId: 'a', entries: office, remoteWorkBlocked: false }).success).toBe(true);
        expect(AccountIpAccessUpdateSchema.safeParse({ accountId: 'a', entries: office, remoteWorkBlocked: 'no' }).success).toBe(false);
    });
});

import { expect, it } from 'vitest';
import { readGuestPolicy, guestCapability } from './sharedSimulator';
const rule = { machineId: 'mac', projectId: 'p', userId: 'u', companyId: 'org', accountId: 'acct' };
const read = (patch = {}, model = 'VirtualMac2,1') => readGuestPolicy('mac', () => JSON.stringify({ ...rule, ...patch }), () => model);
it('binds the guest to a single registration, organization, user and project', () => {
    expect(guestCapability(read())).toEqual('vm:["org","u","p"]');
    for (const patch of [{ machineId: 'other' }, { userId: '*' }, { projectId: '' }, { accountId: null }]) {
        expect(read(patch)).toBeNull();
    }
    expect(read({}, 'MacBookPro18,1')).toBeNull();
    expect(readGuestPolicy('mac', () => '{', () => 'VirtualMac2,1')).toBeNull();
    expect(readGuestPolicy('mac', () => { throw Error(); })).toBeNull();
});

it('rechecks revocation and account binding before launch', async () => {
    const { guestMatches } = await import('./sharedSimulator');
    const grant = guestCapability(rule);
    expect(guestMatches(rule, grant, 'p', 'acct')).toBe(true);
    for (const policy of [null, undefined, read({ userId: 'other' }), read({ companyId: 'other' })]) {
        expect(guestMatches(policy, grant, 'p', 'acct')).toBe(false);
    }
    expect(guestMatches(rule, grant, 'other', 'acct')).toBe(false);
    expect(guestMatches(rule, grant, 'p', 'other')).toBe(false);
});

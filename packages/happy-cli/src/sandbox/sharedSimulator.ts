import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';

const policyFile = '/private/etc/aplus/ios-simulator-guest.json';
type Guest = { machineId: string; projectId: string; userId: string; companyId: string; accountId: string };

function adminPolicy() {
    for (const path of ['/private', '/private/etc', '/private/etc/aplus', policyFile]) {
        const stat = lstatSync(path);
        if (stat.uid !== 0 || (stat.mode & 0o022) || !(path === policyFile ? stat.isFile() && stat.size <= 4096 : stat.isDirectory())) {
            throw Error('Untrusted simulator policy');
        }
    }
    return readFileSync(policyFile, 'utf8');
}

// undefined means no guest policy; a malformed or inaccessible policy must not fall back to personal access.
export function readGuestPolicy(machineId: string, read = adminPolicy, model = () =>
    execFileSync('/usr/sbin/sysctl', ['-n', 'hw.model'], { encoding: 'utf8', timeout: 2000, windowsHide: true,
        env: { PATH: '/usr/bin:/bin' } }).trim()): Guest | null | undefined {
    let raw: string;
    try { raw = read(); } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : null;
    }
    try {
        const rule = JSON.parse(raw) as Guest;
        return rule.machineId === machineId && [rule.machineId, rule.projectId, rule.userId, rule.companyId, rule.accountId]
            .every(id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id))
            && /^VirtualMac\d+,\d+$/.test(model()) ? rule : null;
    } catch { return null; }
}

export function guestCapability(rule: Guest | null | undefined) {
    if (!rule) return rule === undefined ? 1 : undefined;
    return 'vm:' + JSON.stringify([rule.companyId, rule.userId, rule.projectId]);
}

export function guestMatches(rule: Guest | null | undefined, capability: unknown, projectId: unknown, accountId: string) {
    return !!rule && rule.projectId === projectId && rule.accountId === accountId && guestCapability(rule) === capability;
}

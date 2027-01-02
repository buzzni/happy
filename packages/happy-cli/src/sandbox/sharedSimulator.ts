import { execFileSync } from 'node:child_process';
import { userInfo } from 'node:os';
import { lstatSync, readFileSync } from 'node:fs';

const policyFile = '/private/etc/aplus/ios-simulator-guest.json';
type Guest = { mode?: never; local?: true; machineId: string; projectId: string; userId: string; companyId: string; accountId: string };

function adminPolicy(file = policyFile) {
    for (const path of ['/private', '/private/etc', '/private/etc/aplus', file]) {
        const stat = lstatSync(path);
        if (stat.uid !== 0 || (stat.mode & 0o022) || !(path === file ? stat.isFile() && stat.size <= 4096 : stat.isDirectory())) {
            throw Error('Untrusted simulator policy');
        }
    }
    return readFileSync(file, 'utf8');
}

function valid(rule: Guest, machineId: string) {
    return rule.machineId === machineId && [rule.machineId, rule.projectId, rule.userId, rule.companyId, rule.accountId]
        .every(id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id));
}

type Identity = { uid: number; username: string; homedir: string; groups: number[] };
type Home = { uid: number; mode: number; isDirectory(): boolean };

// Dedicated and shared logins must never advertise the same capability.
export function readHostPolicy(machineId: string, user: Identity, inspect: (path: string) => Home = lstatSync,
    read = () => adminPolicy(`/private/etc/aplus/ios-simulator-${user.uid}.json`)): Guest | null {
    try {
        if (!/^sayios_[a-z0-9_]{1,24}$/.test(user.username) || !Number.isSafeInteger(user.uid) || user.uid < 501
            || user.groups.includes(80) || user.groups.includes(0) || user.homedir !== '/Users/' + user.username) return null;
        const home = inspect(user.homedir);
        if (!home.isDirectory() || home.uid !== user.uid || (home.mode & 0o777) !== 0o700) return null;
        const rule = JSON.parse(read());
        return rule.mode === undefined && valid(rule, machineId) && rule.uid === user.uid && rule.username === user.username
            ? { ...rule, local: true } : null;
    } catch { return null; }
}

// undefined means no guest policy; a malformed or inaccessible policy must not fall back to personal access.
export function readGuestPolicy(machineId: string, read = adminPolicy, model = () =>
    execFileSync('/usr/sbin/sysctl', ['-n', 'hw.model'], { encoding: 'utf8', timeout: 2000, windowsHide: true,
        env: { PATH: '/usr/bin:/bin' } }).trim()): Guest | null | undefined {
    if (read === adminPolicy && process.platform === 'darwin') {
        try {
            const user = userInfo();
            if (user.username.startsWith('sayios_')) {
                if (process.geteuid?.() !== user.uid || !process.getgroups) return null;
                return readHostPolicy(machineId, { ...user, groups: process.getgroups() });
            }
        } catch { return null; }
    }
    let raw: string;
    try { raw = read(); } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : null;
    }
    try {
        const rule = JSON.parse(raw) as Guest;
        return rule.mode === undefined && valid(rule, machineId) && !rule.local && /^VirtualMac\d+,\d+$/.test(model()) ? rule : null;
    } catch { return null; }
}

export function guestCapability(rule: Guest | null | undefined) {
    if (!rule) return rule === undefined ? 'studio' as const : undefined;
    return (rule.local ? 'mac:' : 'vm:') + JSON.stringify([rule.companyId, rule.userId, rule.projectId]);
}

export function guestMatches(rule: Guest | null | undefined, capability: unknown, projectId: unknown, accountId: string) {
    return !!rule && rule.projectId === projectId && rule.accountId === accountId && guestCapability(rule) === capability;
}

// Studio distinguishes owned from shared Macs. A caller cannot bypass the owner decision by claiming personal use.
export async function verifySharedCaller(machineId: string, projectId: string | null, requested: string,
    origin: string | null, token: string, grant?: string,
    request: (url: string, init: RequestInit) => Promise<Response> = fetch): Promise<boolean> {
    if (!origin || !grant || !token || !projectId) return false;
    try {
        const response = await request(origin + '/api/me/mcp-caller-grant/refresh', {
            method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
            headers: { Authorization: 'Bearer ' + token, 'X-Aplus-Caller-Grant': grant,
                'X-Aplus-Machine-Id': machineId, 'X-Aplus-Project-Id': projectId, 'X-Aplus-Ios-Simulator': '1' },
        });
        if (!response.ok) return false;
        const body = await response.json() as { grant: string; iosSimulatorAccess?: string | false };
        const { grant: renewed, iosSimulatorAccess } = body;
        // A Studio that predates owner decisions omits the key (an aware one always answers, false at least).
        // Keep its personal-Mac behavior; shared access still needs an explicit owner decision.
        const legacyPersonal = requested === 'studio' && !('iosSimulatorAccess' in body);
        if (iosSimulatorAccess !== requested && !legacyPersonal) return false;
        const claims = JSON.parse(Buffer.from(renewed.split('.')[0], 'base64url').toString('utf8'));
        if (!claims.userId || claims.projectId !== projectId || claims.machineId !== machineId || claims.automation) return false;
        if (requested === 'studio') return true;
        const [company, user, project] = JSON.parse(requested.slice('shared:'.length));
        return !!company && claims.userId === user && project === projectId;
    } catch { return false; }
}

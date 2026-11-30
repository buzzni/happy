import { execFileSync } from 'node:child_process';
import { chmod, chown, lstat, mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { createSandboxRelay } from './sandboxRelay';

/** Host-only installation inputs; never take root/groupId from model or RPC data. */
export async function startSandboxRelaySocket(input: { ports: readonly number[]; root?: string; groupId?: number }) {
    if (process.platform !== 'linux' || !process.getuid) throw new Error('pii-relay-socket');
    const root = input.root ?? '/run/abp-mcp', uid = process.getuid();
    const gid = input.groupId ?? Number(execFileSync('/usr/bin/id', ['-g', 'agent-sbx'], { encoding: 'utf8' }).trim());
    if (!Number.isSafeInteger(gid) || gid < 0 || resolve(root) !== root || await realpath(root) !== root) throw new Error('pii-relay-socket');
    const parent = await lstat(root);
    if (!parent.isDirectory() || parent.uid !== uid || parent.gid !== gid || (parent.mode & 0o777) !== 0o710) throw new Error('pii-relay-socket');
    const relay = createSandboxRelay({ ports: input.ports });
    const directory = await mkdtemp(join(root, 'pii-'));
    const path = join(directory, 'relay.sock');
    const server = createServer(relay.accept);
    let closing: Promise<void> | undefined;
    const close = () => closing ??= (async () => {
        relay.close();
        await new Promise<void>(resolveClose => server.close(() => resolveClose()));
        await rm(directory, { recursive: true, force: true });
    })();
    try {
        if (Buffer.byteLength(path) > 103) throw new Error('pii-relay-socket');
        await chown(directory, uid, gid);
        // Keep the directory owner-only until the socket's permissions are final.
        await new Promise<void>((resolveListen, reject) => { server.once('error', reject); server.listen(path, () => { server.off('error', reject); resolveListen(); }); });
        await chown(path, uid, gid); await chmod(path, 0o660); await chmod(directory, 0o710);
        const socket = await lstat(path);
        if (!socket.isSocket() || socket.uid !== uid || socket.gid !== gid || (socket.mode & 0o777) !== 0o660) throw new Error('pii-relay-socket');
        server.on('error', () => { void close().catch(() => {}); });
        return { path, directory, token: relay.token, close };
    } catch { await close(); throw new Error('pii-relay-socket'); }
}

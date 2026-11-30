import { afterEach, expect, it } from 'vitest';
import { mkdtemp, chmod, lstat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startSandboxRelaySocket } from './sandboxRelaySocket';
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const stop of cleanup.splice(0).reverse()) await stop(); });
it.skipIf(process.platform !== 'linux')('sets private group permissions and removes only its owned directory', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pii-socket-')); cleanup.push(() => rm(root, { recursive: true, force: true }));
    await chmod(root, 0o710);
    const relay = await startSandboxRelaySocket({ ports: [12345], root, groupId: process.getgid!() }); cleanup.push(relay.close);
    expect((await lstat(relay.path)).mode & 0o777).toBe(0o660);
    expect((await lstat(relay.directory)).mode & 0o777).toBe(0o710);
    await relay.close(); await relay.close();
    await expect(lstat(relay.directory)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await lstat(root)).isDirectory()).toBe(true);
});
it.skipIf(process.platform !== 'linux')('rejects a group-writable parent before opening a relay', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pii-socket-')); cleanup.push(() => rm(root, { recursive: true, force: true }));
    await chmod(root, 0o770);
    await expect(startSandboxRelaySocket({ ports: [12345], root, groupId: process.getgid!() })).rejects.toThrow('pii-relay-socket');
});

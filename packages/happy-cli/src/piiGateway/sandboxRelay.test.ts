import { createServer, createConnection, type Server, type Socket } from 'node:net';
import { afterEach, expect, it } from 'vitest';
import { createSandboxRelay } from './sandboxRelay';
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const stop of cleanup.splice(0).reverse()) await stop(); });
async function listen(server: Server) {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    cleanup.push(() => new Promise<void>(resolve => server.close(() => resolve())));
    return (server.address() as { port: number }).port;
}
async function fixture() {
    let connections = 0;
    const target = createServer(socket => { connections++; socket.on('error', () => {}); socket.pipe(socket); });
    const port = await listen(target);
    const relay = createSandboxRelay({ ports: [port], maxConnections: 1, handshakeMs: 30 });
    const entry = await listen(createServer(relay.accept));
    cleanup.push(relay.close);
    const connect = () => { const socket = createConnection({ host: '127.0.0.1', port: entry }); socket.on('error', () => {}); cleanup.push(() => { socket.destroy(); }); return socket; };
    return { relay, connect, connections: () => connections };
}
const ended = (socket: Socket) => new Promise<void>(resolve => socket.once('close', () => resolve()));
it('forwards a split authenticated header and payload only to the fixed channel', async () => {
    const f = await fixture(), socket = f.connect();
    const result = new Promise<string>(resolve => socket.once('data', data => resolve(data.toString())));
    socket.write(f.relay.token.subarray(0, 10));
    socket.write(Buffer.concat([f.relay.token.subarray(10), Buffer.from([0]), Buffer.from('synthetic')]));
    expect(await result).toBe('synthetic'); expect(f.connections()).toBe(1);
    const close = ended(socket); f.relay.close(); await close;
});
it.each(['token', 'channel', 'incomplete', 'closed'])('refuses %s without opening a target', async kind => {
    const f = await fixture(); if (kind === 'closed') f.relay.close();
    const socket = f.connect(), close = ended(socket);
    if (kind !== 'incomplete') socket.write(Buffer.concat([kind === 'token' ? Buffer.alloc(32) : f.relay.token, Buffer.from([kind === 'channel' ? 1 : 0])]));
    await close; expect(f.connections()).toBe(0);
});
it('bounds pending handshakes as well as authenticated connections', async () => {
    const f = await fixture(); f.connect();
    const second = f.connect(); await ended(second); expect(f.connections()).toBe(0);
});

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createConnection, type Socket } from 'node:net';

/** Transport only: the caller owns Unix socket permissions and sandbox admission.
 * Header is exactly 32 token bytes + one channel byte. No caller-selected address.
 */
export function createSandboxRelay(options: { ports: readonly number[]; maxConnections?: number; handshakeMs?: number }) {
    const ports = [...options.ports], limit = options.maxConnections ?? 128, handshakeMs = options.handshakeMs ?? 5000;
    if (!ports.length || ports.length > 3 || ports.some(port => !Number.isInteger(port) || port < 1 || port > 65535)
        || !Number.isInteger(limit) || limit < 1 || limit > 128 || !Number.isInteger(handshakeMs) || handshakeMs < 1 || handshakeMs > 5000) throw new Error('pii-relay-config');
    const token = randomBytes(32), clients = new Set<Socket>();
    let closed = false;
    const accept = (socket: Socket) => {
        socket.on('error', () => socket.destroy());
        if (closed || clients.size >= limit) { socket.destroy(); return; }
        clients.add(socket);
        let header = Buffer.alloc(0), remote: Socket | undefined;
        const deadline = setTimeout(() => socket.destroy(), handshakeMs);
        socket.once('close', () => { clearTimeout(deadline); clients.delete(socket); remote?.destroy(); });
        const authenticate = (chunk: Buffer) => {
            const needed = 33 - header.length;
            header = Buffer.concat([header, chunk.subarray(0, needed)]);
            if (header.length < 33) return;
            socket.pause(); socket.removeListener('data', authenticate); clearTimeout(deadline);
            if (closed || !timingSafeEqual(header.subarray(0, 32), token) || header[32] >= ports.length) { socket.destroy(); return; }
            remote = createConnection({ host: '127.0.0.1', port: ports[header[32]] });
            remote.on('error', () => socket.destroy());
            remote.once('close', () => socket.destroy());
            remote.setTimeout(5000, () => { socket.destroy(); remote?.destroy(); });
            remote.once('connect', () => {
                if (closed || socket.destroyed) { remote?.destroy(); return; }
                remote!.setTimeout(120000); socket.setTimeout(120000, () => socket.destroy());
                // unshift retains backpressure for payload arriving with the header.
                if (chunk.length > needed) socket.unshift(chunk.subarray(needed));
                socket.pipe(remote!).pipe(socket); socket.resume();
            });
        };
        socket.on('data', authenticate);
    };
    return { token: Buffer.from(token), accept, close() {
        closed = true;
        for (const socket of clients) socket.destroy();
    } };
}

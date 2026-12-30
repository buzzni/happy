import { createServer } from 'node:http';
import type { Socket as TcpSocket } from 'node:net';
import { io } from 'socket.io-client';
import { describe, expect, it, vi } from 'vitest';
import { createSocketDialCleanup } from './socketDialCleanup';

describe('socket dial cleanup', () => {
    it('reclaims failed WebSocket upgrade connections across ten retries', async () => {
        const sockets = new Set<TcpSocket>();
        const server = createServer((_req, res) => { res.writeHead(404); res.end(); });
        server.on('connection', socket => {
            sockets.add(socket);
            socket.once('close', () => sockets.delete(socket));
        });
        // Reproduce a dev proxy with no working websocket upgrade handler.
        server.on('upgrade', (_req, socket) => {
            socket.resume();
            socket.once('end', () => socket.destroy());
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const address = server.address() as { port: number };
        const socket = io('ws://127.0.0.1:' + address.port, {
            transports: ['websocket'], reconnection: false, timeout: 180,
            autoConnect: false, path: '/v1/updates',
        });
        const cleanup = createSocketDialCleanup();
        try {
            for (let i = 0; i < 10; i++) {
                await new Promise<void>(resolve => {
                    socket.once('connect_error', () => resolve());
                    socket.connect();
                    cleanup.arm(socket, 60);
                });
            }
            await vi.waitFor(() => expect(sockets.size).toBe(0), { timeout: 1500 });
        } finally {
            cleanup.abort();
            socket.close();
            for (const s of sockets) s.destroy();
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
    });

    it('does not terminate a connected socket and clears a pending deadline', () => {
        vi.useFakeTimers();
        const ws = { readyState: 1, terminate: vi.fn() };
        const socket = { connected: false, io: { engine: { transport: { ws } } } };
        const cleanup = createSocketDialCleanup();
        try {
            cleanup.arm(socket, 100);
            socket.connected = true;
            vi.advanceTimersByTime(100);
            expect(ws.terminate).not.toHaveBeenCalled();
            socket.connected = false;
            cleanup.arm(socket, 100);
            cleanup.clear();
            vi.advanceTimersByTime(100);
            expect(ws.terminate).not.toHaveBeenCalled();
        } finally { cleanup.clear(); vi.useRealTimers(); }
    });
});

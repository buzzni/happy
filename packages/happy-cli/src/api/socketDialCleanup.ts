/**
 * Socket.IO's opening timeout may detach the Engine.IO transport before the
 * underlying Node websocket closes. A proxy that stops handling upgrades can
 * then retain one TCP connection per retry. Arm a transport-level deadline
 * before the manager timeout and explicitly terminate only that failed dial.
 */
export const SOCKET_DIAL_CLEANUP_MS = 15_000;

type RawWebSocket = { terminate?: () => void; close?: () => void; readyState?: number };
type DialSocket = { connected: boolean; io?: { engine?: unknown } };

export function createSocketDialCleanup() {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let captured: RawWebSocket | undefined;
    function clear() {
        if (timer !== undefined) clearTimeout(timer);
        timer = undefined;
        captured = undefined;
    }
    function abort() {
        const ws = captured;
        clear();
        // Never terminate a live, authenticated Socket.IO connection.
        if (!ws || ws.readyState === 2 || ws.readyState === 3) return;
        try {
            if (typeof ws.terminate === 'function') ws.terminate();
            else ws.close?.();
        } catch { /* already closed */ }
    }
    return {
        arm(socket: DialSocket, timeoutMs = SOCKET_DIAL_CLEANUP_MS) {
            abort();
            if (socket.connected) return;
            const engine = socket.io?.engine as { transport?: { ws?: RawWebSocket } } | undefined;
            captured = engine?.transport?.ws;
            if (!captured) return;
            timer = setTimeout(() => {
                if (socket.connected) clear();
                else abort();
            }, timeoutMs);
            timer.unref?.();
        },
        clear,
        abort,
    };
}

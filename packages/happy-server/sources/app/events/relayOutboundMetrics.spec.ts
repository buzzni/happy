import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import { Server } from 'socket.io';
vi.mock('@/storage/db', () => ({ db: { session: { findFirst: vi.fn(async () => ({ piiProtection: false })) } } }));
import { register } from 'prom-client';
import { eventRouter } from './eventRouter';

/*
 * aplus-dev-studio specs/platform-speed-optimization V0-4(b) — the relay counted only what it received.
 * Each emit is now counted by event, kind and recipient filter, with the payload size of the emit
 * (once per emit, not per recipient).
 */

let io: Server;
beforeEach(() => {
    io = new Server(createServer());
    eventRouter.init(io);
    register.getSingleMetric('relay_outbound_emits_total')?.reset();
    register.getSingleMetric('relay_outbound_payload_bytes_total')?.reset();
});
afterEach(async () => {
    delete process.env.HAPPY_RELAY_OUTBOUND_BYTES;
    await new Promise<void>(resolve => io.close(() => resolve()));
});

async function value(name: string, labels: Record<string, string>) {
    const metric = await register.getSingleMetric(name)!.get();
    return metric.values.find(v => Object.entries(labels).every(([k, l]) => v.labels[k] === l))?.value ?? 0;
}

const frame = { type: 'stream' as const, id: 's1', time: 1, data: 'ciphertext' };

it('counts each emit by event, kind and recipient filter with its payload bytes', async () => {
    eventRouter.emitEphemeral({ userId: 'u1', payload: frame, sessionProtection: false, recipientFilter: { type: 'session-stream', sessionId: 's1' } });
    eventRouter.emitEphemeral({ userId: 'u1', payload: frame, sessionProtection: false, recipientFilter: { type: 'session-stream', sessionId: 's1' } });

    expect(await value('relay_outbound_emits_total', { event: 'ephemeral', kind: 'stream', filter: 'session-stream' })).toBe(2);
    expect(await value('relay_outbound_payload_bytes_total', { event: 'ephemeral', kind: 'stream' })).toBe(2 * Buffer.byteLength(JSON.stringify(frame)));
});

it('labels an update by its body type', async () => {
    eventRouter.emitUpdate({
        userId: 'u1', sessionProtection: false,
        payload: { id: 'x', seq: 1, body: { t: 'update-machine', machineId: 'm1' } as never, createdAt: 1 },
    });

    expect(await value('relay_outbound_emits_total', { event: 'update', kind: 'update-machine', filter: 'all-user-authenticated-connections' })).toBe(1);
});

it('still counts emits but skips the payload size when HAPPY_RELAY_OUTBOUND_BYTES=0', async () => {
    process.env.HAPPY_RELAY_OUTBOUND_BYTES = '0';
    eventRouter.emitEphemeral({ userId: 'u1', payload: frame, sessionProtection: false, recipientFilter: { type: 'session-stream', sessionId: 's1' } });

    expect(await value('relay_outbound_emits_total', { event: 'ephemeral', kind: 'stream', filter: 'session-stream' })).toBe(1);
    expect(await value('relay_outbound_payload_bytes_total', { event: 'ephemeral', kind: 'stream' })).toBe(0);
});

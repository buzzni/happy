import { afterEach, expect, it, vi } from "vitest";

const { activeRelayBinding } = vi.hoisted(() => ({ activeRelayBinding: vi.fn() }));
vi.mock("@/app/auth/enterpriseRelayAccess", () => ({
    activeRelayBinding,
    isRelayBindingActive: async () => false,
}));

import { checkRelayConnection } from "./enterpriseRelaySockets";

const binding = { subject: "user:유저", accountEpoch: 0, subjectEpoch: 0 };
// Slots are process state; a fresh module keeps one test's stalled queries out of the next.
const isolated = async () => { vi.resetModules(); return (await import("./enterpriseRelaySockets")).checkRelayConnection; };
afterEach(() => { vi.useRealTimers(); activeRelayBinding.mockReset(); });

it("coalesces a subject's concurrent and recent checks", async () => {
    activeRelayBinding.mockResolvedValue(binding);
    expect(await Promise.all(Array.from({ length: 100 }, () => checkRelayConnection("account", binding))))
        .toEqual(Array(100).fill("active"));
    expect(await checkRelayConnection("account", binding)).toBe("active");
    expect(activeRelayBinding).toHaveBeenCalledTimes(1);
});

it("limits outstanding queries and treats timeout as unknown until a retry confirms revocation", async () => {
    vi.useFakeTimers();
    let resolve!: (value: null) => void;
    activeRelayBinding.mockImplementation(() => new Promise(done => { resolve = done; }));
    const first = checkRelayConnection("timeout", binding);
    const checks = Array.from({ length: 40 }, (_, i) => checkRelayConnection(`account-${i}`, binding));
    await vi.advanceTimersByTimeAsync(2_100);
    expect(await first).toBe("unknown");
    expect(await Promise.all(checks)).toEqual(Array(40).fill("unknown"));
    expect(activeRelayBinding.mock.calls.length).toBeLessThanOrEqual(8);
    resolve(null);
});

it("queues a packet check for a free slot instead of answering unknown at once", async () => {
    vi.useFakeTimers();
    const checkRelayConnection = await isolated();
    const pending: Array<() => void> = [];
    activeRelayBinding.mockImplementation(() => new Promise(done => { pending.push(() => done(binding)); }));
    const busy = Array.from({ length: 6 }, (_, i) => checkRelayConnection(`queue-busy-${i}`, binding));
    let queued: string | undefined;
    void checkRelayConnection("queue-waiting", binding).then(decision => { queued = decision; });
    await vi.advanceTimersByTimeAsync(500);
    expect(queued).toBeUndefined();
    expect(activeRelayBinding).toHaveBeenCalledTimes(6);
    pending[0]();
    await vi.advanceTimersByTimeAsync(0);
    expect(activeRelayBinding).toHaveBeenCalledTimes(7);
    pending[6]();
    await vi.advanceTimersByTimeAsync(0);
    expect(queued).toBe("active");
    for (const done of pending.slice(1, 6)) done();
    expect(await Promise.all(busy)).toEqual(Array(6).fill("active"));
});

it("answers unknown when no slot frees in time and never runs the abandoned query", async () => {
    vi.useFakeTimers();
    const checkRelayConnection = await isolated();
    const pending: Array<() => void> = [];
    activeRelayBinding.mockImplementation(() => new Promise(done => { pending.push(() => done(binding)); }));
    const busy = Array.from({ length: 6 }, (_, i) => checkRelayConnection(`expire-busy-${i}`, binding));
    const queued = checkRelayConnection("expire-waiting", binding);
    await vi.advanceTimersByTimeAsync(2_100);
    expect(await queued).toBe("unknown");
    for (const done of pending) done();
    await Promise.all(busy);
    expect(activeRelayBinding).toHaveBeenCalledTimes(6);
});

it("keeps background checks on their own budget so packet checks still run", async () => {
    vi.useFakeTimers();
    const checkRelayConnection = await isolated();
    const pending: Array<() => void> = [];
    activeRelayBinding.mockImplementation(() => new Promise(done => { pending.push(() => done(binding)); }));
    const background = Array.from({ length: 20 }, (_, i) => checkRelayConnection(`sweep-${i}`, binding, true));
    await vi.advanceTimersByTimeAsync(0);
    expect(activeRelayBinding).toHaveBeenCalledTimes(2);
    const packet = checkRelayConnection("packet", binding);
    await vi.advanceTimersByTimeAsync(0);
    expect(activeRelayBinding).toHaveBeenCalledTimes(3);
    pending[2]();
    expect(await packet).toBe("active");
    await vi.advanceTimersByTimeAsync(2_100);
    for (const done of pending) done();
    expect(await Promise.all(background)).toEqual(Array(20).fill("unknown"));
});

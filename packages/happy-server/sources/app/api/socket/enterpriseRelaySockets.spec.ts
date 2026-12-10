import { afterEach, expect, it, vi } from "vitest";

const { activeRelayBinding } = vi.hoisted(() => ({ activeRelayBinding: vi.fn() }));
vi.mock("@/app/auth/enterpriseRelayAccess", () => ({
    activeRelayBinding,
    isRelayBindingActive: async () => false,
}));

import { checkRelayConnection } from "./enterpriseRelaySockets";

const binding = { subject: "user:유저", accountEpoch: 0, subjectEpoch: 0 };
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

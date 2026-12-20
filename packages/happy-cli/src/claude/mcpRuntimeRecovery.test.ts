import { describe, expect, it, vi } from 'vitest';
import { McpRuntimeRecovery, sanitizeMcpError } from './mcpRuntimeRecovery';

describe('McpRuntimeRecovery', () => {
    it('publishes disabled servers unchanged without reconnecting, including expected connectors', async () => {
        const reconnectMcpServer = vi.fn();
        const onStatus = vi.fn();
        const recovery = new McpRuntimeRecovery({
            mcpServerStatus: vi.fn(async () => [
                { name: 'plugin:example:gmail', status: 'disabled' as const },
                { name: 'gmail', status: 'disabled' as const },
            ]),
            reconnectMcpServer,
        }, { connectorNames: ['gmail'], onStatus, now: () => 123 });

        await recovery.recoverFailedServers();

        expect(onStatus.mock.calls.map(([status]) => status)).toEqual([
            { name: 'plugin:example:gmail', status: 'disabled', checkedAt: 123 },
            { name: 'gmail', status: 'disabled', checkedAt: 123 },
        ]);
        expect(reconnectMcpServer).not.toHaveBeenCalled();
    });

    it('stops recovery when the SDK reports disabled instead of overwriting it with failed', async () => {
        const reconnectMcpServer = vi.fn(async () => {});
        const onStatus = vi.fn();
        const recovery = new McpRuntimeRecovery({
            mcpServerStatus: vi.fn()
                .mockResolvedValueOnce([{ name: 'argos', status: 'failed' }])
                .mockResolvedValue([{ name: 'argos', status: 'disabled' }]),
            reconnectMcpServer,
        }, { onStatus, backoffMs: 0 });

        await recovery.recoverFailedServers();

        expect(reconnectMcpServer).toHaveBeenCalledTimes(1);
        expect(onStatus.mock.calls.map(([status]) => status.status)).toEqual(['failed', 'reconnecting', 'disabled']);
    });

    it('retries a failed server at most twice with backoff and reports recovery', async () => {
        const mcpServerStatus = vi.fn()
            .mockResolvedValueOnce([{ name: 'argos', status: 'failed', error: 'offline' }])
            .mockResolvedValueOnce([{ name: 'argos', status: 'failed', error: 'offline' }])
            .mockResolvedValueOnce([{ name: 'argos', status: 'connected' }]);
        const reconnectMcpServer = vi.fn(async () => {});
        const sleep = vi.fn(async () => {});
        const onStatus = vi.fn();
        const recovery = new McpRuntimeRecovery({ mcpServerStatus, reconnectMcpServer }, {
            backoffMs: 250,
            sleep,
            onStatus,
        });

        await recovery.recoverFailedServers();

        expect(reconnectMcpServer).toHaveBeenCalledTimes(2);
        expect(sleep).toHaveBeenCalledWith(250);
        expect(onStatus).toHaveBeenCalledWith(expect.objectContaining({ name: 'argos', status: 'reconnecting' }));
        expect(onStatus).toHaveBeenLastCalledWith(expect.objectContaining({ name: 'argos', status: 'connected' }));
    });

    it('does not reconnect a server that needs authentication', async () => {
        const reconnectMcpServer = vi.fn();
        const recovery = new McpRuntimeRecovery({
            mcpServerStatus: vi.fn(async () => [{ name: 'argos', status: 'needs-auth' as const }]),
            reconnectMcpServer,
        });

        await recovery.recoverFailedServers();

        expect(reconnectMcpServer).not.toHaveBeenCalled();
    });

    it('classifies expected connector runtime and authentication failures distinctly', async () => {
        const onStatus = vi.fn();
        const recovery = new McpRuntimeRecovery({
            mcpServerStatus: vi.fn(async () => [
                { name: 'gmail', status: 'failed' as const, error: 'connection refused' },
                { name: 'knoi', status: 'needs-auth' as const },
                { name: 'argos', status: 'failed' as const, error: 'offline' },
            ]),
            reconnectMcpServer: vi.fn(async () => {}),
        }, {
            connectorNames: ['gmail', 'knoi'],
            maxAttempts: 0,
            onStatus,
        });

        await recovery.recoverFailedServers();

        expect(onStatus).toHaveBeenCalledWith(expect.objectContaining({
            name: 'gmail', status: 'connector-runtime-failed',
        }));
        expect(onStatus).toHaveBeenCalledWith(expect.objectContaining({
            name: 'knoi', status: 'connector-needs-auth',
        }));
        expect(onStatus).toHaveBeenCalledWith(expect.objectContaining({
            name: 'argos', status: 'failed',
        }));
    });

    it('deduplicates concurrent recovery for the same server', async () => {
        let releaseReconnect!: () => void;
        const reconnectBlocked = new Promise<void>((resolve) => { releaseReconnect = resolve; });
        const reconnectMcpServer = vi.fn(() => reconnectBlocked);
        const mcpServerStatus = vi.fn(async () => [{ name: 'argos', status: 'failed' as const }]);
        const recovery = new McpRuntimeRecovery({ mcpServerStatus, reconnectMcpServer }, {
            maxAttempts: 1,
        });

        const first = recovery.recoverFailedServers();
        const second = recovery.recoverFailedServers();
        await vi.waitFor(() => expect(reconnectMcpServer).toHaveBeenCalledOnce());
        releaseReconnect();
        await Promise.all([first, second]);

        expect(reconnectMcpServer).toHaveBeenCalledOnce();
    });

    it('opens a cooldown after repeated failure', async () => {
        let now = 1_000;
        const reconnectMcpServer = vi.fn(async () => { throw new Error('still offline'); });
        const recovery = new McpRuntimeRecovery({
            mcpServerStatus: vi.fn(async () => [{ name: 'argos', status: 'failed' as const }]),
            reconnectMcpServer,
        }, {
            maxAttempts: 2,
            backoffMs: 0,
            cooldownMs: 5_000,
            now: () => now,
        });

        await recovery.recoverFailedServers();
        await recovery.recoverFailedServers();
        expect(reconnectMcpServer).toHaveBeenCalledTimes(2);

        now += 5_001;
        await recovery.recoverFailedServers();
        expect(reconnectMcpServer).toHaveBeenCalledTimes(4);
    });

    // aplus-dev-studio specs/platform-speed-optimization V1-4(b) — a server that stays broken was retried every 30 s,
    // and each pre-turn retry held the turn for its reconnect waits (measured 4.7 s every ~37 s in prod).
    it('doubles the cooldown for a server that keeps failing, up to the cap', async () => {
        let now = 1_000;
        const reconnectMcpServer = vi.fn(async () => { throw new Error('still offline'); });
        const recovery = new McpRuntimeRecovery({
            mcpServerStatus: vi.fn(async () => [{ name: 'argos', status: 'failed' as const }]),
            reconnectMcpServer,
        }, { maxAttempts: 1, backoffMs: 0, cooldownMs: 5_000, maxCooldownMs: 20_000, now: () => now });

        await recovery.recoverFailedServers();
        expect(reconnectMcpServer).toHaveBeenCalledTimes(1);
        now += 5_001;
        await recovery.recoverFailedServers();
        expect(reconnectMcpServer).toHaveBeenCalledTimes(2);
        now += 9_000;
        await recovery.recoverFailedServers();
        expect(reconnectMcpServer).toHaveBeenCalledTimes(2);
        now += 1_001;
        await recovery.recoverFailedServers();
        expect(reconnectMcpServer).toHaveBeenCalledTimes(3);
        now += 19_999;
        await recovery.recoverFailedServers();
        expect(reconnectMcpServer).toHaveBeenCalledTimes(3);
        now += 2;
        await recovery.recoverFailedServers();
        expect(reconnectMcpServer).toHaveBeenCalledTimes(4);
        now += 20_001;
        await recovery.recoverFailedServers();
        expect(reconnectMcpServer).toHaveBeenCalledTimes(5);
    });

    it('starts again from the base cooldown once the server has connected', async () => {
        let now = 1_000;
        let state: 'failed' | 'connected' = 'failed';
        const reconnectMcpServer = vi.fn(async () => { throw new Error('still offline'); });
        const recovery = new McpRuntimeRecovery({
            mcpServerStatus: vi.fn(async () => [{ name: 'argos', status: state }]),
            reconnectMcpServer,
        }, { maxAttempts: 1, backoffMs: 0, cooldownMs: 5_000, maxCooldownMs: 20_000, now: () => now });

        await recovery.recoverFailedServers();
        now += 5_001;
        await recovery.recoverFailedServers();
        state = 'connected';
        now += 1;
        await recovery.recoverFailedServers();
        state = 'failed';
        await recovery.recoverFailedServers();
        expect(reconnectMcpServer).toHaveBeenCalledTimes(3);
        now += 5_001;
        await recovery.recoverFailedServers();
        expect(reconnectMcpServer).toHaveBeenCalledTimes(4);
    });

    // A changed MCP config may have fixed the broken server: its next pre-turn check tries at once.
    it('tries a failing server again at once after its failures are forgotten', async () => {
        let now = 1_000;
        const reconnectMcpServer = vi.fn(async () => { throw new Error('still offline'); });
        const recovery = new McpRuntimeRecovery({
            mcpServerStatus: vi.fn(async () => [{ name: 'argos', status: 'failed' as const }]),
            reconnectMcpServer,
        }, { maxAttempts: 1, backoffMs: 0, cooldownMs: 5_000, maxCooldownMs: 20_000, now: () => now });

        await recovery.recoverFailedServers();
        now += 5_001;
        await recovery.recoverFailedServers();
        expect(reconnectMcpServer).toHaveBeenCalledTimes(2);

        recovery.forgetFailures();
        await recovery.recoverFailedServers();
        expect(reconnectMcpServer).toHaveBeenCalledTimes(3);
        now += 5_001;
        await recovery.recoverFailedServers();
        expect(reconnectMcpServer).toHaveBeenCalledTimes(4);
    });

    // aplus-dev-studio specs/platform-speed-optimization V1-4(b) — a server that keeps failing is retried between turns, not before one.
    it('reconnects a server that has just failed before the turn', async () => {
        const reconnectMcpServer = vi.fn(async () => { throw new Error('offline'); });
        const recovery = new McpRuntimeRecovery({
            mcpServerStatus: vi.fn(async () => [{ name: 'argos', status: 'failed' as const }]),
            reconnectMcpServer,
        }, { maxAttempts: 1, backoffMs: 0 });

        await recovery.recoverBeforeTurn();

        expect(reconnectMcpServer).toHaveBeenCalledOnce();
    });

    it('leaves a server that keeps failing to the retries between turns', async () => {
        let now = 1_000;
        const reconnectMcpServer = vi.fn(async () => { throw new Error('still offline'); });
        const recovery = new McpRuntimeRecovery({
            mcpServerStatus: vi.fn(async () => [{ name: 'argos', status: 'failed' as const }]),
            reconnectMcpServer,
        }, { maxAttempts: 1, backoffMs: 0, cooldownMs: 5_000, now: () => now });

        await recovery.recoverBeforeTurn();
        now += 5_001;
        await recovery.recoverBeforeTurn();
        expect(reconnectMcpServer).toHaveBeenCalledOnce();

        await recovery.recoverFailedServers();
        expect(reconnectMcpServer).toHaveBeenCalledTimes(2);
    });

    it('waits before the turn for a reconnect that is still running', async () => {
        let releaseReconnect!: () => void;
        const reconnectMcpServer = vi.fn(() => new Promise<void>((resolve) => { releaseReconnect = resolve; }));
        const recovery = new McpRuntimeRecovery({
            mcpServerStatus: vi.fn()
                .mockResolvedValueOnce([{ name: 'argos', status: 'failed' }])
                .mockResolvedValue([{ name: 'argos', status: 'connected' }]),
            reconnectMcpServer,
        }, { maxAttempts: 1 });

        const between = recovery.recoverFailedServers();
        await vi.waitFor(() => expect(reconnectMcpServer).toHaveBeenCalledOnce());
        let turnMayStart = false;
        const beforeTurn = recovery.recoverBeforeTurn().then(() => { turnMayStart = true; });
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(turnMayStart).toBe(false);

        releaseReconnect();
        await Promise.all([between, beforeTurn]);
        expect(turnMayStart).toBe(true);
    });

    it('retries a failing server again whenever its cooldown runs out while idle, until stopped', async () => {
        vi.useFakeTimers();
        try {
            const reconnectMcpServer = vi.fn(async () => { throw new Error('still offline'); });
            const recovery = new McpRuntimeRecovery({
                mcpServerStatus: vi.fn(async () => [{ name: 'argos', status: 'failed' as const }]),
                reconnectMcpServer,
            }, { maxAttempts: 1, backoffMs: 0, cooldownMs: 5_000, maxCooldownMs: 20_000 });

            const stop = recovery.retryWhileIdle(vi.fn());
            await vi.waitFor(() => expect(reconnectMcpServer).toHaveBeenCalledOnce());
            await vi.advanceTimersByTimeAsync(5_001);
            expect(reconnectMcpServer).toHaveBeenCalledTimes(2);
            await vi.advanceTimersByTimeAsync(10_001);
            expect(reconnectMcpServer).toHaveBeenCalledTimes(3);

            stop();
            await vi.advanceTimersByTimeAsync(60_000);
            expect(reconnectMcpServer).toHaveBeenCalledTimes(3);
        } finally {
            vi.useRealTimers();
        }
    });

    it.each([
        ['is reconnecting on its own', async () => [{ name: 'argos', status: 'pending' as const }]],
        ['is gone from the status list', async () => []],
        ['cannot be read because the status check throws', async () => { throw new Error('query closed'); }],
    ])('checks again only every base cooldown, never at 0 ms, once a cooldown has run out and the server %s', async (_case, laterStatus) => {
        vi.useFakeTimers();
        try {
            let stop = () => {};
            let statusChecks = 0;
            const mcpServerStatus = vi.fn(async () => {
                statusChecks++;
                // Guard: without it a 0 ms reschedule loop never yields to the test.
                if (statusChecks > 50) stop();
                return statusChecks === 1 ? [{ name: 'argos', status: 'failed' as const }] : laterStatus();
            });
            const recovery = new McpRuntimeRecovery({
                mcpServerStatus,
                reconnectMcpServer: vi.fn(async () => { throw new Error('still offline'); }),
            }, { maxAttempts: 1, backoffMs: 0, cooldownMs: 5_000 });

            stop = recovery.retryWhileIdle(vi.fn());
            await vi.advanceTimersByTimeAsync(5_001);
            await vi.advanceTimersByTimeAsync(60_000);

            // The check that fails the server, then one every 5 s from its cooldown's end (5 s to 65 s).
            expect(statusChecks).toBe(14);
            stop();
        } finally {
            vi.useRealTimers();
        }
    });

    it('still retries while idle a server that was reconnecting when its cooldown ran out and then failed again', async () => {
        vi.useFakeTimers();
        try {
            const reconnectMcpServer = vi.fn(async () => { throw new Error('still offline'); });
            const statuses = ['failed', 'pending', 'failed'] as const;
            let statusChecks = 0;
            const recovery = new McpRuntimeRecovery({
                mcpServerStatus: vi.fn(async () => [{ name: 'argos', status: statuses[Math.min(statusChecks++, 2)] }]),
                reconnectMcpServer,
            }, { maxAttempts: 1, backoffMs: 0, cooldownMs: 5_000 });

            const stop = recovery.retryWhileIdle(vi.fn());
            await vi.waitFor(() => expect(reconnectMcpServer).toHaveBeenCalledOnce());
            await vi.advanceTimersByTimeAsync(5_001);
            expect(reconnectMcpServer).toHaveBeenCalledOnce();
            await vi.advanceTimersByTimeAsync(5_001);
            expect(reconnectMcpServer).toHaveBeenCalledTimes(2);
            stop();
        } finally {
            vi.useRealTimers();
        }
    });

    it('deduplicates concurrent manual reconnect requests and returns a wire result', async () => {
        let releaseReconnect!: () => void;
        const blocked = new Promise<void>((resolve) => { releaseReconnect = resolve; });
        const reconnectMcpServer = vi.fn(() => blocked);
        const mcpServerStatus = vi.fn(async () => [{ name: 'argos', status: 'connected' as const }]);
        const recovery = new McpRuntimeRecovery({ mcpServerStatus, reconnectMcpServer }, {
            maxAttempts: 1,
        });

        const first = recovery.reconnectServer('argos');
        const second = recovery.reconnectServer('argos');
        await vi.waitFor(() => expect(reconnectMcpServer).toHaveBeenCalledOnce());
        releaseReconnect();

        await expect(Promise.all([first, second])).resolves.toEqual([
            { serverName: 'argos', status: 'success' },
            { serverName: 'argos', status: 'success' },
        ]);
    });

    it('returns not_available for an unknown manual reconnect target', async () => {
        const recovery = new McpRuntimeRecovery({
            mcpServerStatus: vi.fn(async () => []),
            reconnectMcpServer: vi.fn(),
        });

        await expect(recovery.reconnectServer('missing')).resolves.toEqual({
            serverName: 'missing',
            status: 'not_available',
        });
    });
});

describe('sanitizeMcpError', () => {
    it('redacts Authorization and bearer token values', () => {
        expect(sanitizeMcpError('Authorization: Bearer secret-token; Bearer another-secret')).toBe(
            'Authorization: [REDACTED]; Bearer [REDACTED]',
        );
        expect(sanitizeMcpError('{"Authorization":"Bearer json-secret"}')).toBe(
            '{"Authorization":"[REDACTED]"}',
        );
    });
});


it('reads healthy Claude SDK status without reconnecting and reports live changes', async () => {
    const mcpServerStatus = vi.fn().mockResolvedValue([{ name: 'qa', status: 'connected' }]);
    const reconnectMcpServer = vi.fn();
    const recovery = new McpRuntimeRecovery({ mcpServerStatus, reconnectMcpServer }, { now: () => 123 });
    expect(await recovery.readStatuses()).toEqual([{ name: 'qa', status: 'connected', error: undefined, checkedAt: 123 }]);
    mcpServerStatus.mockResolvedValue([{ name: 'qa', status: 'failed', error: 'Bearer secret' }]);
    expect(await recovery.readStatuses()).toEqual([{ name: 'qa', status: 'failed', error: 'Bearer [REDACTED]', checkedAt: 123 }]);
    expect(reconnectMcpServer).not.toHaveBeenCalled();
});

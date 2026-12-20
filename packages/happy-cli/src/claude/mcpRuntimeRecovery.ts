import type { McpReconnectResult, McpRuntimeServerStatus } from '@slopus/happy-wire';
import type { McpServerStatus, Query } from '@anthropic-ai/claude-agent-sdk';
import { readExpectedConnectors } from '@/aplus/fetchAplusMcpServers';

type McpQueryControl = Pick<Query, 'mcpServerStatus' | 'reconnectMcpServer'>;

type McpRuntimeRecoveryOptions = {
    maxAttempts?: number;
    backoffMs?: number;
    cooldownMs?: number;
    /** Longest wait a server that keeps failing gets; each consecutive failed recovery doubles `cooldownMs` up to it. */
    maxCooldownMs?: number;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
    onStatus?: (status: McpRuntimeServerStatus) => void;
    connectorNames?: string[];
};

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function sanitizeMcpError(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error);
    return message
        .replace(/(Authorization["']?\s*[:=]\s*["']?)(?:Bearer\s+)?[^"',;\s}]+/gi, '$1[REDACTED]')
        .replace(/\bBearer\s+[^"',;\s}]+/gi, 'Bearer [REDACTED]')
        .slice(0, 500);
}

export class McpRuntimeRecovery {
    private readonly maxAttempts: number;
    private readonly backoffMs: number;
    private readonly cooldownMs: number;
    private readonly maxCooldownMs: number;
    private readonly now: () => number;
    private readonly sleep: (ms: number) => Promise<void>;
    private readonly onStatus?: (status: McpRuntimeServerStatus) => void;
    private readonly connectorNames: Set<string>;
    private readonly inFlight = new Map<string, Promise<McpReconnectResult>>();
    private readonly cooldownUntil = new Map<string, number>();
    // aplus-dev-studio specs/platform-speed-optimization V1-4(b) — a server that stays broken was retried every
    // `cooldownMs`, and each pre-turn retry held the turn for its reconnect waits (4.7 s every ~37 s in prod).
    private readonly consecutiveFailures = new Map<string, number>();

    constructor(
        private readonly query: McpQueryControl,
        options: McpRuntimeRecoveryOptions = {},
    ) {
        this.maxAttempts = options.maxAttempts ?? 2;
        this.backoffMs = options.backoffMs ?? 1_000;
        this.cooldownMs = options.cooldownMs ?? 30_000;
        this.maxCooldownMs = Math.max(this.cooldownMs, options.maxCooldownMs ?? 10 * 60_000);
        this.now = options.now ?? Date.now;
        this.sleep = options.sleep ?? defaultSleep;
        this.onStatus = options.onStatus;
        this.connectorNames = new Set(options.connectorNames ?? readExpectedConnectors());
    }

    /** A changed MCP config may have fixed a broken server: the next check tries every failed server at once again. */
    forgetFailures(): void {
        this.cooldownUntil.clear();
        this.consecutiveFailures.clear();
    }

    async readStatuses(): Promise<McpRuntimeServerStatus[]> {
        const statuses = await this.query.mcpServerStatus();
        return statuses.map((status) => this.emit(status));
    }

    async recoverFailedServers(): Promise<void> {
        await this.recoverFailed(false);
    }

    /**
     * Before a turn: waits for reconnects already running, then reconnects only servers that had not failed yet.
     * A server that keeps failing is retried between turns (`recoverFailedServers`), so it no longer holds a turn.
     */
    async recoverBeforeTurn(): Promise<void> {
        await Promise.allSettled(this.inFlight.values());
        await this.recoverFailed(true);
    }

    /**
     * Between turns: retries failed servers now and again whenever a cooldown runs out, until the returned stop is called.
     * A server that came back while the session sat idle is connected before the next turn instead of one turn later.
     */
    retryWhileIdle(onError: (error: unknown) => void): () => void {
        let stopped = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const run = async (): Promise<void> => {
            await this.recoverFailedServers();
            const cooldowns = [...this.cooldownUntil.values()];
            if (stopped || cooldowns.length === 0) return;
            // A cooldown that ran out for a server no longer 'failed' (reconnecting, gone, or a status check that threw)
            // is never renewed: waiting on it would reschedule at 0 ms forever, so such a server is checked again after
            // the base cooldown in case it fails again.
            const now = this.now();
            const upcoming = cooldowns.filter((until) => until > now);
            const delay = upcoming.length > 0 ? Math.min(...upcoming) - now : this.cooldownMs;
            timer = setTimeout(() => { void run().catch(onError); }, delay);
            timer.unref?.();
        };
        void run().catch(onError);
        return () => {
            stopped = true;
            clearTimeout(timer);
        };
    }

    private async recoverFailed(skipKnownFailures: boolean): Promise<void> {
        let statuses: McpServerStatus[];
        try {
            statuses = await this.query.mcpServerStatus();
        } catch {
            return;
        }

        const recoveries: Promise<McpReconnectResult>[] = [];
        for (const status of statuses) {
            this.emit(status);
            if (status.status === 'connected') {
                this.cooldownUntil.delete(status.name);
                this.consecutiveFailures.delete(status.name);
            } else if (status.status === 'failed' && !(skipKnownFailures && this.consecutiveFailures.has(status.name))) {
                recoveries.push(this.recoverServer(status.name));
            }
        }
        await Promise.all(recoveries);
    }

    async reconnectServer(serverName: string): Promise<McpReconnectResult> {
        let statuses: McpServerStatus[];
        try {
            statuses = await this.query.mcpServerStatus();
        } catch (error) {
            return { serverName, status: 'failed', error: sanitizeMcpError(error) };
        }
        const target = statuses.find((status) => status.name === serverName);
        if (!target) {
            return { serverName, status: 'not_available' };
        }
        if (target.status === 'needs-auth') {
            return { serverName, status: 'failed', error: 'Authentication required' };
        }
        return this.recoverServer(serverName, true);
    }

    private recoverServer(serverName: string, bypassCooldown = false): Promise<McpReconnectResult> {
        const existing = this.inFlight.get(serverName);
        if (existing) {
            return existing;
        }

        const recovery = this.runRecovery(serverName, bypassCooldown).finally(() => {
            if (this.inFlight.get(serverName) === recovery) {
                this.inFlight.delete(serverName);
            }
        });
        this.inFlight.set(serverName, recovery);
        return recovery;
    }

    private async runRecovery(serverName: string, bypassCooldown: boolean): Promise<McpReconnectResult> {
        const cooldownUntil = this.cooldownUntil.get(serverName);
        if (!bypassCooldown && cooldownUntil && this.now() < cooldownUntil) {
            return { serverName, status: 'failed', error: 'MCP reconnect cooldown is active' };
        }
        this.cooldownUntil.delete(serverName);

        let lastError: string | undefined;
        for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
            if (attempt > 1 && this.backoffMs > 0) {
                await this.sleep(this.backoffMs);
            }
            this.emit({ name: serverName, status: 'pending' });

            try {
                await this.query.reconnectMcpServer(serverName);
            } catch (error) {
                lastError = sanitizeMcpError(error);
                continue;
            }

            try {
                const current = (await this.query.mcpServerStatus()).find((status) => status.name === serverName);
                if (current) {
                    this.emit(current);
                    // Disabled is an intentional state, not a failed recovery to retry.
                    if (current.status === 'disabled') {
                        return { serverName, status: 'not_available' };
                    }
                    if (current.status === 'connected' || current.status === 'needs-auth') {
                        this.cooldownUntil.delete(serverName);
                        this.consecutiveFailures.delete(serverName);
                        return current.status === 'connected'
                            ? { serverName, status: 'success' }
                            : { serverName, status: 'failed', error: 'Authentication required' };
                    }
                    lastError = current.error ? sanitizeMcpError(current.error) : lastError;
                }
            } catch (error) {
                lastError = sanitizeMcpError(error);
            }
        }

        const failures = (this.consecutiveFailures.get(serverName) ?? 0) + 1;
        this.consecutiveFailures.set(serverName, failures);
        this.cooldownUntil.set(serverName, this.now() + Math.min(this.cooldownMs * 2 ** (failures - 1), this.maxCooldownMs));
        this.emit({ name: serverName, status: 'failed', error: lastError });
        return { serverName, status: 'failed', error: lastError };
    }

    private emit(status: Pick<McpServerStatus, 'name' | 'status' | 'error'>): McpRuntimeServerStatus {
        let mappedStatus: McpRuntimeServerStatus['status'] = status.status === 'pending'
            ? 'reconnecting'
            : status.status;
        if (this.connectorNames.has(status.name)) {
            if (mappedStatus === 'failed') mappedStatus = 'connector-runtime-failed';
            if (mappedStatus === 'needs-auth') mappedStatus = 'connector-needs-auth';
        }
        const reported: McpRuntimeServerStatus = {
            name: status.name,
            status: mappedStatus,
            error: status.error ? sanitizeMcpError(status.error) : undefined,
            checkedAt: this.now(),
        };
        this.onStatus?.(reported);
        return reported;
    }
}

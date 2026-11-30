import type { Query } from '@anthropic-ai/claude-agent-sdk';
import type { McpRuntimeServerStatus } from '@slopus/happy-wire';
import type { AplusMcpServersFetchResult, AplusMcpServersMap } from '@/aplus/fetchAplusMcpServers';
import { deepEqual } from '@/utils/deterministicJson';
import { sanitizeMcpError } from './mcpRuntimeRecovery';
import { logger } from '@/ui/logger';

type McpConfigControl = Pick<Query, 'setMcpServers'>;

export type McpConfigMeasure = <T>(stage: 'mcp-grant' | 'mcp-fetch' | 'mcp-compare' | 'mcp-apply', action: () => T | Promise<T>) => Promise<T>;

export type McpConfigSource = {
    baseServers: Record<string, any>;
    initialAplusServers: AplusMcpServersMap;
    /**
     * 대화를 열 때 있던 조직 등록 MCP 의 이름. 이 세션 동안 설정에서 사라져도
     * 제거하지 않는다 — 조직 등록 MCP 는 외부 URL 직접 호출이라 조직이 사용을
     * 중단해도 호출 자체는 계속 되고, 중단은 다음 대화부터 적용하는 편이 낫다.
     *
     * 커넥터는 넣지 않는다. 사용 중단된 커넥터는 게이트웨이가 거부하므로
     * 유지해봐야 죽은 툴만 남는다.
     */
    floorServerNames?: string[];
    fetchAplusServers: (measure?: McpConfigMeasure) => Promise<AplusMcpServersFetchResult>;
    onApplied?: (servers: Record<string, any>, aplusServers: AplusMcpServersMap) => void;
    /**
     * An app-profile session's servers (claude/appProfile.ts): every apply keeps only these, as the
     * session's first options do. Without it a re-sync would hand the app session the happy MCP and
     * every organization server (aplus specs/agent-app-session-prewarm P1-1).
     */
    profileServers?: readonly string[];
};

type McpConfigSynchronizerOptions = McpConfigSource & {
    now?: () => number;
    onStatus?: (status: McpRuntimeServerStatus) => void;
};

export class McpConfigSynchronizer {
    private currentAplusServers: AplusMcpServersMap;
    private readonly floorServers: AplusMcpServersMap;
    private readonly now: () => number;

    constructor(
        private readonly query: McpConfigControl,
        private readonly options: McpConfigSynchronizerOptions,
    ) {
        this.currentAplusServers = this.onlyProfile(options.initialAplusServers);
        this.floorServers = Object.fromEntries(
            (options.floorServerNames ?? [])
                .filter((name) => options.initialAplusServers[name])
                .map((name) => [name, options.initialAplusServers[name]]),
        );
        this.now = options.now ?? Date.now;
    }

    private onlyProfile<T>(servers: Record<string, T>): Record<string, T> {
        const profile = this.options.profileServers;
        return profile ? Object.fromEntries(Object.entries(servers).filter(([name]) => profile.includes(name))) : servers;
    }

    /**
     * 바닥선을 조기 반환이 아니라 합집합으로 지킨다. 새 설정을 그대로 적용하되
     * 빠진 바닥선 항목만 되살린다 — 조기 반환하면 커넥터 capability 토큰 갱신
     * 같은 다른 변경까지 함께 멈춘다.
     */
    private withFloor(servers: AplusMcpServersMap): AplusMcpServersMap {
        const out = { ...servers };
        for (const [name, entry] of Object.entries(this.floorServers)) {
            if (!out[name]) out[name] = entry;
        }
        return out;
    }

    /** True when the session now runs the fetched config (applied, or already the same); false otherwise. */
    async sync(measure?: McpConfigMeasure): Promise<boolean> {
        let result: AplusMcpServersFetchResult;
        try {
            result = await this.options.fetchAplusServers(measure);
        } catch (error) {
            this.emitConfigFailure(sanitizeMcpError(error));
            return false;
        }
        if (!result.ok) {
            if (result.reason === 'not-configured' || result.reason === 'missing-machine-id') {
                return false;
            }
            if (result.reason === 'connector-config-missing') {
                for (const provider of result.missing) {
                    this.options.onStatus?.({
                        name: provider,
                        status: 'connector-config-missing',
                        error: sanitizeMcpError(result.error),
                        checkedAt: this.now(),
                    });
                }
                return false;
            }
            if (result.reason === 'mcp-config-missing') {
                for (const { name, reason } of result.missing) {
                    this.options.onStatus?.({
                        name,
                        status: reason === 'connector-config-missing'
                            ? 'connector-config-missing'
                            : 'mcp-config-missing',
                        error: sanitizeMcpError(result.error),
                        checkedAt: this.now(),
                    });
                }
                return false;
            }
            this.emitConfigFailure(result.error);
            return false;
        }
        const aplusServers = this.onlyProfile(this.withFloor(result.servers));
        const equal = measure ? await measure('mcp-compare', () => deepEqual(this.currentAplusServers, aplusServers)) : deepEqual(this.currentAplusServers, aplusServers);
        if (equal) {
            return true;
        }

        const servers = this.onlyProfile({ ...this.options.baseServers, ...aplusServers });
        try {
            const applied = await (measure ? measure('mcp-apply', () => this.query.setMcpServers(servers)) : this.query.setMcpServers(servers));
            this.currentAplusServers = aplusServers;
            this.options.onApplied?.(servers, aplusServers);
            const added = [...applied.added].sort().join(',') || '(none)';
            const removed = [...applied.removed].sort().join(',') || '(none)';
            logger.debug(`[MCP CONFIG] Applied server changes added=${added} removed=${removed}`);
            for (const [name, error] of Object.entries(applied.errors)) {
                this.options.onStatus?.({
                    name,
                    status: 'failed',
                    error: sanitizeMcpError(error),
                    checkedAt: this.now(),
                });
            }
            return true;
        } catch (error) {
            this.emitConfigFailure(sanitizeMcpError(error));
            return false;
        }
    }

    /**
     * A warm app session's switch to its turn's end user (aplus-dev-studio specs/agent-app-session-prewarm D7): the
     * gate its turn's tools run behind, so stricter than `sync`. No floor and no "already the same" skip — both could
     * leave a spawn entry, which names no end user, running. Every profile server must be in the config fetched with
     * the turn's grant and must have taken it; only then is it recorded as running. False otherwise.
     */
    async applyTurnIdentity(): Promise<boolean> {
        const profile = this.options.profileServers;
        if (!profile) return false;
        let result: AplusMcpServersFetchResult;
        try {
            result = await this.options.fetchAplusServers();
        } catch (error) {
            this.emitConfigFailure(sanitizeMcpError(error));
            return false;
        }
        if (!result.ok) {
            this.emitConfigFailure(result.error);
            return false;
        }
        const aplusServers = this.onlyProfile(result.servers);
        const servers = this.onlyProfile({ ...this.options.baseServers, ...aplusServers });
        const missing = profile.filter(name => !servers[name]);
        if (missing.length > 0) {
            logger.warn(`[MCP CONFIG] Turn config lacks app profile servers: ${missing.join(',')}`);
            for (const name of missing) this.options.onStatus?.({ name, status: 'mcp-config-missing', error: 'not in the turn config', checkedAt: this.now() });
            return false;
        }
        try {
            const applied = await this.query.setMcpServers(servers);
            for (const [name, error] of Object.entries(applied.errors)) {
                this.options.onStatus?.({ name, status: 'failed', error: sanitizeMcpError(error), checkedAt: this.now() });
            }
            const failed = Object.keys(applied.errors).filter(name => profile.includes(name));
            if (failed.length > 0) {
                logger.warn(`[MCP CONFIG] App profile servers did not take the turn config: ${failed.sort().join(',')}`);
                return false;
            }
            this.currentAplusServers = aplusServers;
            this.options.onApplied?.(servers, aplusServers);
            return true;
        } catch (error) {
            this.emitConfigFailure(sanitizeMcpError(error));
            return false;
        }
    }

    private emitConfigFailure(error: string): void {
        this.options.onStatus?.({
            name: 'aplus-config',
            status: 'config-fetch-failed',
            error: sanitizeMcpError(error),
            checkedAt: this.now(),
        });
    }
}

/**
 * Which of a person's own Claude plugins and MCP servers this launch turns off
 * (aplus-dev-studio-desktop specs/org-integration-control R12·R12a·R27).
 *
 * Read again at every launch — including a restart inside the same conversation — so a plugin or server
 * the agent added with `claude plugin install` or `claude mcp add` is judged before Claude can load it.
 * Only local files are read: no request waits on Studio here.
 */
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { LaunchMcpServer } from '@/aplus/launchMcpServers';
import { readClaudeHostServers } from '@/toolPolicy/hostToolCatalog';
import { launchMcpEntryAllowed, mcpServerKey, pluginKey } from './identity';
import { integrationAllowed, type IntegrationRule } from './rule';

export type BlockedIntegration = { kind: 'plugin' | 'mcp'; name: string; key: string };

export type ClaudeIntegrationFilter = { disabledPlugins: string[]; deniedMcpServers: string[]; blocked: BlockedIntegration[] };

function enabledPlugins(file: string): string[] {
    try {
        const settings = JSON.parse(readFileSync(file, 'utf8')) as { enabledPlugins?: unknown };
        const enabled = settings.enabledPlugins;
        if (!enabled || typeof enabled !== 'object' || Array.isArray(enabled)) return [];
        return Object.entries(enabled).filter(([, on]) => on === true).map(([id]) => id);
    } catch {
        return [];
    }
}

type ClaudeConfigDirs = {
    /** Where Claude's settings.json lives (`CLAUDE_CONFIG_DIR`, else `~/.claude`). */
    configDir: string;
    /** Where Claude's `.claude.json` lives (`CLAUDE_CONFIG_DIR`, else the home directory). */
    stateDir: string;
    cwd: string;
};

/** Every plugin and MCP server this launch would load from the person's own config, with its key. */
export async function readClaudeIntegrations(input: ClaudeConfigDirs): Promise<BlockedIntegration[]> {
    const plugins = [...new Set([
        ...enabledPlugins(join(input.configDir, 'settings.json')),
        ...enabledPlugins(join(input.cwd, '.claude', 'settings.json')),
        ...enabledPlugins(join(input.cwd, '.claude', 'settings.local.json')),
    ])].sort();
    const integrations: BlockedIntegration[] = plugins.map((id) => ({ kind: 'plugin', name: id, key: pluginKey(id) }));
    let servers: Record<string, unknown> = {};
    try {
        servers = await readClaudeHostServers(input.stateDir, input.cwd);
    } catch {
        // An unreadable `.claude.json` is one Claude cannot load servers from either.
    }
    for (const [name, raw] of Object.entries(servers).sort(([a], [b]) => a.localeCompare(b))) {
        if (raw && typeof raw === 'object' && (raw as { enabled?: unknown }).enabled === false) continue;
        integrations.push({ kind: 'mcp', name, key: mcpServerKey(raw) ?? `mcp:unknown:${name}` });
    }
    return integrations;
}

/** The ones the organization does not allow; a server whose key is unknown is never allowed. */
export function filterClaudeIntegrations(rule: IntegrationRule | null, integrations: readonly BlockedIntegration[]): ClaudeIntegrationFilter {
    if (!rule) return { disabledPlugins: [], deniedMcpServers: [], blocked: [] };
    const blocked = integrations.filter((item) => item.key.startsWith('mcp:unknown:') || !integrationAllowed(rule, item.key));
    return {
        disabledPlugins: blocked.filter((item) => item.kind === 'plugin').map((item) => item.name),
        deniedMcpServers: blocked.filter((item) => item.kind === 'mcp').map((item) => item.name),
        blocked,
    };
}

export async function claudeIntegrationFilter(rule: IntegrationRule | null, input: ClaudeConfigDirs): Promise<ClaudeIntegrationFilter> {
    return rule ? filterClaudeIntegrations(rule, await readClaudeIntegrations(input)) : filterClaudeIntegrations(null, []);
}

/**
 * R12c·R28 — a `mcp__<server>__*` call to one of the person's own configured servers, judged by what it
 * runs. Catches a server the running Claude picked up after launch, or one renamed to pass as another.
 * Saycode's servers are not judged here, and the config is reread only when one of its files changed.
 * R13 — a server a Desktop extension added (which stands aside for the person's own names) by its extension.
 */
export function createClaudeMcpCallCheck(input: {
    stateDir: string;
    cwd: string;
    rule: () => IntegrationRule | null;
    isSaycodeServer: (name: string) => boolean;
    launchServers?: () => Readonly<Record<string, LaunchMcpServer>>;
}): (serverName: string) => Promise<string | null> {
    const files = [join(input.stateDir, '.claude.json'), join(input.cwd, '.mcp.json')];
    let cached: { stamp: string; servers: Record<string, unknown> } | null = null;
    const stamp = () => files.map((file) => {
        try { return String(statSync(file).mtimeMs); } catch { return '-'; }
    }).join('|');
    const servers = async () => {
        const current = stamp();
        if (cached?.stamp !== current) {
            let read: Record<string, unknown> = {};
            try { read = await readClaudeHostServers(input.stateDir, input.cwd); } catch { /* unreadable: Claude cannot load it either */ }
            cached = { stamp: current, servers: read };
        }
        return cached.servers;
    };
    return async (serverName) => {
        const rule = input.rule();
        if (!rule || serverName === 'happy' || input.isSaycodeServer(serverName)) return null;
        const configured = await servers();
        if (!Object.hasOwn(configured, serverName)) {
            const launched = input.launchServers?.() ?? {};
            const injected = Object.hasOwn(launched, serverName) ? launched[serverName] : undefined;
            if (!injected || launchMcpEntryAllowed(rule, injected)) return null;
            if (injected.featureId) return `조직에서 허용하지 않은 연동입니다: 세이브라우저 (saycode:${injected.featureId})`;
            return `조직에서 허용하지 않은 연동입니다: ${serverName} (${injected.extensionId ? `extension:${injected.extensionId}` : mcpServerKey(injected) ?? '식별할 수 없는 서버'})`;
        }
        const key = mcpServerKey(configured[serverName]);
        if (key && integrationAllowed(rule, key)) return null;
        return `조직에서 허용하지 않은 연동입니다: ${serverName} (${key ?? '식별할 수 없는 서버'})`;
    };
}

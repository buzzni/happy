/**
 * The keys an organization allows integrations by (aplus-dev-studio-desktop specs/org-integration-control R12·R14).
 *
 * A person names an MCP server whatever they like, so the key is what the server runs or where it
 * connects: a remote server by host and path, a launched one by the package or script it runs. Keys
 * never carry arguments past that, env, headers or query strings — those can hold tokens, and the key
 * is reported to the organization's console.
 */
import { basename } from 'node:path';
import { integrationAllowed, type IntegrationRule } from './rule';

/** Package runners whose first positional argument is the server being run. */
const LAUNCHERS = new Set(['npx', 'pnpx', 'bunx', 'uvx', 'pipx', 'node', 'deno', 'bun', 'python', 'python3', 'uv', 'pnpm', 'npm', 'yarn']);
/** Subcommands of a package manager that precede the package (`pnpm dlx x`, `uv run x`). */
const RUN_VERBS = new Set(['dlx', 'exec', 'x', 'run', 'tool']);

/** An MCP entry the organization allows (any entry for an account under no control). */
export function mcpEntryAllowed(rule: IntegrationRule | null, raw: unknown): boolean {
    if (!rule) return true;
    const key = mcpServerKey(raw);
    return key !== null && integrationAllowed(rule, key);
}

export function pluginKey(id: string): string {
    return `plugin:${id}`;
}

function executableName(command: string): string {
    return basename(command.replace(/\\/g, '/')).replace(/\.(exe|cmd|bat|ps1)$/i, '').toLowerCase();
}

function runTarget(executable: string, args: readonly unknown[]): string | null {
    const positional = args.filter((arg): arg is string => typeof arg === 'string' && arg.length > 0 && !arg.startsWith('-'));
    let target = positional[0];
    if (target && RUN_VERBS.has(target) && (executable === 'pnpm' || executable === 'npm' || executable === 'yarn' || executable === 'uv')) target = positional[1];
    if (!target) return null;
    // A script path (not a scoped package such as `@scope/pkg`) is named by its file.
    if (/^(\.{0,2}\/|~|[A-Za-z]:[\\/])/.test(target) || target.includes('\\')) return basename(target.replace(/\\/g, '/'));
    // A requested version is not a different server: `pkg@latest`, `@scope/pkg@2`, `pkg==1.2`.
    return target.replace(/^(@[^/@]+\/[^@]+|[^@=]+)(?:@|==).*$/, '$1');
}

/** The key of one MCP server entry from a Claude or Codex config, or null when it cannot be told. */
export function mcpServerKey(raw: unknown): string | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const entry = raw as Record<string, unknown>;
    if (typeof entry.url === 'string') {
        try {
            const url = new URL(entry.url);
            return `mcp:url:${url.host.toLowerCase()}${url.pathname.replace(/\/+$/, '')}`;
        } catch {
            return null;
        }
    }
    if (typeof entry.command !== 'string' || entry.command.trim() === '') return null;
    const executable = executableName(entry.command.trim());
    const target = LAUNCHERS.has(executable) ? runTarget(executable, Array.isArray(entry.args) ? entry.args : []) : null;
    return target ? `mcp:cmd:${executable} ${target}` : `mcp:cmd:${executable}`;
}

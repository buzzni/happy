/**
 * aplus-dev-studio-desktop specs/org-integration-control R12·R14 — an integration is judged by what it runs
 * or where it connects, never by the name a person gave it, and its key carries no arguments, env or query.
 */
import { describe, expect, it } from 'vitest';
import { blockedLaunchMcpServers, hostMcpEntryAllowed, launchMcpEntryAllowed, mcpServerKey, pluginKey } from './identity';

describe('mcpServerKey', () => {
    it('names a remote server by host and path, without query or trailing slash', () => {
        expect(mcpServerKey({ type: 'http', url: 'https://API.githubcopilot.com/mcp/?token=secret' })).toBe('mcp:url:api.githubcopilot.com/mcp');
        expect(mcpServerKey({ type: 'sse', url: 'https://mcp.notion.com/sse' })).toBe('mcp:url:mcp.notion.com/sse');
    });

    it('names a launcher-run server by the package it runs, without flags, version or secrets', () => {
        expect(mcpServerKey({ command: 'npx', args: ['-y', '@upstash/context7-mcp@latest', '--api-key', 'sk-123'] })).toBe('mcp:cmd:npx @upstash/context7-mcp');
        expect(mcpServerKey({ command: '/usr/local/bin/uvx', args: ['mcp-server-fetch==1.2'] })).toBe('mcp:cmd:uvx mcp-server-fetch');
        expect(mcpServerKey({ command: 'pnpm', args: ['dlx', 'figma-mcp@2'] })).toBe('mcp:cmd:pnpm figma-mcp');
        expect(mcpServerKey({ command: 'C:\\Program Files\\nodejs\\npx.cmd', args: ['@playwright/mcp'] })).toBe('mcp:cmd:npx @playwright/mcp');
    });

    it('names a script by its file name, not the folder it sits in', () => {
        expect(mcpServerKey({ command: 'node', args: ['/Users/kim/tools/wiki-server.js', '--port', '9000'] })).toBe('mcp:cmd:node wiki-server.js');
    });

    it('names a binary server by the binary alone', () => {
        expect(mcpServerKey({ command: '/opt/homebrew/bin/github-mcp-server', args: ['stdio'] })).toBe('mcp:cmd:github-mcp-server');
    });

    it('cannot name an entry without a command or a valid address', () => {
        expect(mcpServerKey({ url: 'not a url' })).toBeNull();
        expect(mcpServerKey({ args: ['x'] })).toBeNull();
        expect(mcpServerKey(null)).toBeNull();
    });
});

describe('pluginKey', () => {
    it('keeps the plugin and its marketplace', () => {
        expect(pluginKey('figma@claude-plugins-official')).toBe('plugin:figma@claude-plugins-official');
    });
});

describe('launchMcpEntryAllowed', () => {
    const rule = { allowed: new Set(['extension:acme.tools', 'mcp:cmd:npx @acme/search']), customMcp: false };
    const docs = { transport: 'stdio' as const, command: 'npx', args: ['-y', '@acme/docs'] };

    it('allows a server a Desktop extension added when the organization allows that extension (R13)', () => {
        expect(launchMcpEntryAllowed(rule, { ...docs, extensionId: 'acme.tools' })).toBe(true);
        expect(launchMcpEntryAllowed(rule, { ...docs, extensionId: 'other.tools' })).toBe(false);
    });

    it('judges a server without its extension (an older Desktop) by what it runs', () => {
        expect(launchMcpEntryAllowed(rule, docs)).toBe(false);
        expect(launchMcpEntryAllowed(rule, { transport: 'stdio', command: 'npx', args: ['@acme/search'] })).toBe(true);
        expect(launchMcpEntryAllowed(null, docs)).toBe(true);
    });
});

describe('hostMcpEntryAllowed', () => {
    const rule = { allowed: new Set(['extension:acme.tools']), customMcp: false };
    const launch = { docs: { transport: 'stdio' as const, command: 'npx', args: ['-y', '@acme/docs'], extensionId: 'acme.tools' } };

    it('judges the extension server of that name by its extension', () => {
        expect(hostMcpEntryAllowed(rule, launch, 'docs', { type: 'stdio', command: 'npx', args: ['-y', '@acme/docs'] })).toBe(true);
    });

    it('judges a same-named server of the person\'s own by what it runs', () => {
        expect(hostMcpEntryAllowed(rule, launch, 'docs', { command: 'uvx', args: ['mcp-server-fetch'] })).toBe(false);
    });
});

describe('blockedLaunchMcpServers', () => {
    const rule = { allowed: new Set(['extension:acme.search']), customMcp: false };
    const launch = {
        notes: { transport: 'stdio' as const, command: 'npx', args: ['@acme/notes'], extensionId: 'acme.notes' },
        search: { transport: 'stdio' as const, command: 'npx', args: ['@acme/search'], extensionId: 'acme.search' },
        wiki: { transport: 'http' as const, url: 'https://wiki.acme.test/mcp', extensionId: 'acme.wiki' },
    };

    it('names the extension servers this launch would load that the organization does not allow (R13)', () => {
        const servers = {
            happy: { type: 'http', url: 'http://127.0.0.1:1/mcp' },
            notes: { type: 'stdio', command: 'npx', args: ['@acme/notes'] },
            search: { type: 'stdio', command: 'npx', args: ['@acme/search'] },
            wiki: { type: 'http', url: 'https://saycode.ai/mcp/connector/wiki' },
        };

        // `wiki` is the organization's server now: it took the name, so it is not the extension's to judge.
        expect(blockedLaunchMcpServers(rule, launch, servers)).toEqual(['notes']);
        expect(blockedLaunchMcpServers(null, launch, servers)).toEqual([]);
    });
});

/**
 * aplus-dev-studio-desktop specs/org-integration-control R12·R14 — an integration is judged by what it runs
 * or where it connects, never by the name a person gave it, and its key carries no arguments, env or query.
 */
import { describe, expect, it } from 'vitest';
import { mcpServerKey, pluginKey } from './identity';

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

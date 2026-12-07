import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { ORG_ENDPOINT_CLEARED_ENV_KEYS, orgEndpointRoutingSettingsEnv } from './orgEndpointEnvKeys';
import { buildHookSettings, cleanupHookSettingsFile, generateHookSettingsFile, toolPolicyHookCommands } from './generateHookSettings';
import { resolveMachineLockdownPolicy } from '@/daemon/machineLockdownPolicy';

const base = { hookCommand: 'node fwd 1234', broadKillGuardCommand: 'node guard', homeDir: '/home/trial' };

describe('buildHookSettings', () => {
    it('keeps only the broad-kill guard on an unrestricted machine', () => {
        const settings = buildHookSettings({ ...base, policy: resolveMachineLockdownPolicy({}) }) as {
            permissions: { deny: string[] };
            hooks: Record<string, unknown>;
        };
        expect(settings.permissions.deny).toEqual(['Bash(killall:*)']);
        expect(Object.keys(settings.hooks)).toEqual(['SessionStart', 'PreToolUse']);
    });

    it('adds credential-path and environment-dump deny rules under the trial lockdown', () => {
        const settings = buildHookSettings({
            ...base,
            policy: resolveMachineLockdownPolicy({ HAPPY_RPC_ALLOWED_ROOT: 'workspace' }),
        }) as { permissions: { deny: string[] } };
        expect(settings.permissions.deny).toContain('Bash(killall:*)');
        expect(settings.permissions.deny).toContain('Read(~/.happy/**)');
        expect(settings.permissions.deny).toContain('Read(///home/trial/.happy/**)');
        expect(settings.permissions.deny).toContain('Bash(env)');
    });

    it('adds the tool policy hooks only when the policy is on', () => {
        type Settings = { hooks: { PreToolUse: Array<{ matcher: string; hooks: Array<Record<string, unknown>> }> } };
        const off = buildHookSettings({ ...base, policy: resolveMachineLockdownPolicy({}) }) as Settings;
        expect(off.hooks.PreToolUse.map((entry) => entry.matcher)).toEqual(['Bash']);

        const on = buildHookSettings({
            ...base,
            policy: resolveMachineLockdownPolicy({}),
            toolPolicy: { forwarderCommand: { command: 'node policy 1234 /s' }, fileGuardCommand: { command: 'node guard-file /p' } },
        }) as Settings;
        const [kill, policy, fileGuard] = on.hooks.PreToolUse;
        expect(kill.matcher).toBe('Bash');
        expect(policy.hooks[0]).toMatchObject({ command: 'node policy 1234 /s', timeout: 1900, onFailure: 'block' });
        expect(fileGuard).toMatchObject({ matcher: 'Edit|Write|MultiEdit|NotebookEdit|Bash', hooks: [{ command: 'node guard-file /p' }] });

        const matcher = new RegExp(policy.matcher);
        expect(matcher.test('mcp__cua-driver__click')).toBe(true);
        expect(matcher.test('mcp__notion__notion-update-page')).toBe(true);
        expect(matcher.test('mcp__happy__change_title')).toBe(false);
        expect(matcher.test('mcp__saycode__x')).toBe(false);
        expect(matcher.test('mcp__happy-extra__x')).toBe(true);
        expect(matcher.test('Bash')).toBe(false);
    });

    // codexcli-org-requirements R10.10 (measured T11 ⑤, Claude 2.1.305: the TUI then cannot cycle into bypass).
    it('locks bypass mode out only under an organization ceiling, and is unchanged otherwise', () => {
        const plain = buildHookSettings({ ...base, policy: resolveMachineLockdownPolicy({}) });
        expect(buildHookSettings({ ...base, policy: resolveMachineLockdownPolicy({}), disableBypassPermissions: false })).toEqual(plain);
        const locked = buildHookSettings({ ...base, policy: resolveMachineLockdownPolicy({}), disableBypassPermissions: true }) as { permissions: Record<string, unknown> };
        expect(locked.permissions).toEqual({ deny: ['Bash(killall:*)'], disableBypassPermissionsMode: 'disable' });
    });

    it('passes protected directories and the skill lock file beside the policy file to the file guard', () => {
        const input = { execPath: '/n', scriptsDir: '/s', port: 1, secretFile: '/sec', policyFile: '/h/tool-policy.json' };
        const skillLocks = ' --skill-locks "/h/skill-locks.json" --hook 1 "/sec"';
        expect(toolPolicyHookCommands(input).fileGuardCommand.command).toBe(`"/n" "/s/tool_policy_file_guard.cjs" "/h/tool-policy.json"${skillLocks}`);
        expect(toolPolicyHookCommands({ ...input, protectedDirs: ['/h/org-requirements'] }).fileGuardCommand.command)
            .toBe(`"/n" "/s/tool_policy_file_guard.cjs" "/h/tool-policy.json" --dir "/h/org-requirements"${skillLocks}`);
    });

    // Without Git Bash, Claude on Windows runs a hook's command line in PowerShell, which rejects a
    // command that starts with a quoted path ("Unexpected token"); the blocking policy hook then
    // refuses every MCP call. Exec form (Claude 2.1.276+) spawns the executable with no shell.
    it('spawns the hooks without a shell on Windows, paths with spaces passed as plain arguments', () => {
        const input = { execPath: '/Program Files/Saycode/node.exe', scriptsDir: '/Saycode Trial/scripts', port: 61195, secretFile: '/h/policy-secret', policyFile: '/h/tool-policy.json', protectedDirs: ['/h/org'], platform: 'win32' as const };
        const { forwarderCommand, fileGuardCommand } = toolPolicyHookCommands(input);
        expect(forwarderCommand).toEqual({ command: input.execPath, args: ['/Saycode Trial/scripts/policy_hook_forwarder.cjs', '61195', '/h/policy-secret'] });
        expect(fileGuardCommand).toEqual({ command: input.execPath, args: ['/Saycode Trial/scripts/tool_policy_file_guard.cjs', '/h/tool-policy.json',
            '--dir', '/h/org', '--skill-locks', '/h/skill-locks.json', '--hook', '61195', '/h/policy-secret'] });
        expect(toolPolicyHookCommands({ ...input, platform: 'darwin' }).forwarderCommand.args).toBeUndefined();
    });

    // aplus specs/org-llm-endpoints r2 — the terminal's Claude reads settings files the daemon cannot pin live.
    it('puts an endpoint session routing above the settings files, without its token, and adds nothing otherwise', () => {
        const plain = buildHookSettings({ ...base, policy: resolveMachineLockdownPolicy({}) });
        expect(plain).not.toHaveProperty('env');
        const env = orgEndpointRoutingSettingsEnv({
            HAPPY_AI_AUTH_SOURCE: 'org-endpoint', ANTHROPIC_BASE_URL: 'https://llm.corp.example', ANTHROPIC_AUTH_TOKEN: 'corp-secret-token',
            ANTHROPIC_MODEL: 'corp-model', CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1', ANTHROPIC_API_KEY: '', UNRELATED: 'x',
        });
        expect(env).toMatchObject({ ANTHROPIC_BASE_URL: 'https://llm.corp.example', ANTHROPIC_MODEL: 'corp-model', CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1', ANTHROPIC_API_KEY: '' });
        expect(env).not.toHaveProperty('ANTHROPIC_AUTH_TOKEN');
        expect(env).not.toHaveProperty('UNRELATED');
        // A closed route is written empty whether or not the daemon's environment carried it (a daemon older than the key).
        for (const key of ORG_ENDPOINT_CLEARED_ENV_KEYS) expect(env?.[key], key).toBe('');
        const settings = buildHookSettings({ ...base, policy: resolveMachineLockdownPolicy({}), env });
        expect(settings).toMatchObject({ env, hooks: plain.hooks, permissions: plain.permissions });
        expect(JSON.stringify(settings)).not.toContain('corp-secret-token');
        expect(orgEndpointRoutingSettingsEnv({ HAPPY_AI_AUTH_SOURCE: 'org-bundle', ANTHROPIC_BASE_URL: 'https://x' })).toBeUndefined();
        expect(orgEndpointRoutingSettingsEnv({ ANTHROPIC_BASE_URL: 'https://api.z.ai/api/anthropic' })).toBeUndefined();
    });
});

// The unit setup points HAPPY_HOME_DIR at a temporary directory, so this writes nothing outside it.
describe('generateHookSettingsFile for an organization LLM endpoint session', () => {
    afterEach(() => { vi.unstubAllEnvs(); });

    it('writes the routing block from the session environment into the file Claude gets as --settings, without the token', () => {
        vi.stubEnv('HAPPY_AI_AUTH_SOURCE', 'org-endpoint');
        vi.stubEnv('ANTHROPIC_BASE_URL', 'https://llm.corp.example');
        vi.stubEnv('ANTHROPIC_AUTH_TOKEN', 'corp-secret-token');
        vi.stubEnv('ANTHROPIC_MODEL', 'corp-model');
        vi.stubEnv('CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST', '1');
        const path = generateHookSettingsFile(4321);
        try {
            const text = readFileSync(path, 'utf8');
            expect(JSON.parse(text).env).toMatchObject({ ANTHROPIC_BASE_URL: 'https://llm.corp.example', ANTHROPIC_MODEL: 'corp-model', CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1' });
            expect(text).not.toContain('corp-secret-token');
        } finally { cleanupHookSettingsFile(path); }
    });

    it('writes no env block for any other session', () => {
        vi.stubEnv('HAPPY_AI_AUTH_SOURCE', 'org-bundle');
        vi.stubEnv('ANTHROPIC_BASE_URL', 'https://api.z.ai/api/anthropic');
        const path = generateHookSettingsFile(4321);
        try { expect(JSON.parse(readFileSync(path, 'utf8'))).not.toHaveProperty('env'); } finally { cleanupHookSettingsFile(path); }
    });
});

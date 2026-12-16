/**
 * Generate temporary settings file with Claude hooks for session tracking
 * 
 * Creates a settings.json file that configures Claude's SessionStart hook
 * to notify our HTTP server when sessions change (new session, resume, compact, etc.)
 */

import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { writeFileSync, mkdirSync, unlinkSync, existsSync } from 'node:fs';
import { configuration } from '@/configuration';
import { logger } from '@/ui/logger';
import { projectPath } from '@/projectPath';
import {
    managedCredentialDenyRules,
    resolveMachineLockdownPolicy,
    type MachineLockdownPolicy,
} from '@/daemon/machineLockdownPolicy';
import { buildToolPolicyHookEntries, skillLocksFilePath, type HookCommand } from '@/toolPolicy/claudeHook';
import { orgEndpointRoutingSettingsEnv } from './orgEndpointEnvKeys';
import type { HookServerOptions } from './startHookServer';

// The terminal still needs the file command. Only the SDK in this very process
// can deliver the same notification without starting a shell and another Node.
let sdkForwarder: { path: string; entry: string; notify: HookServerOptions['onSessionHook'] } | undefined;

export function windowsSessionForwarder(path: string | undefined) {
    return sdkForwarder && path === sdkForwarder.path ? sdkForwarder : undefined;
}

/**
 * Pure settings document. `permissions.deny` always guards broad kills; under
 * the trial lockdown policy it also hides the daemon-managed credential files
 * and environment dumps from the agent (aplus-dev-studio
 * specs/trial-auto-onboarding-budget D7 — a mitigation, not a sandbox).
 */
export function buildHookSettings(input: {
    hookCommand: string;
    broadKillGuardCommand: string;
    policy: MachineLockdownPolicy;
    homeDir: string;
    /** aplus-dev-studio specs/agent-tool-policy — absent when `HAPPY_TOOL_POLICY=off`. */
    toolPolicy?: { forwarderCommand: HookCommand; fileGuardCommand: HookCommand };
    /**
     * An organization permission ceiling below bypass (aplus-dev-studio-desktop specs/codexcli-org-requirements
     * R10.10): Claude refuses bypass from the command line and from its own mode cycling in the terminal.
     */
    disableBypassPermissions?: boolean;
    /** An organization LLM endpoint session's routing (`orgEndpointRoutingSettingsEnv`), above the settings files. */
    env?: Record<string, string>;
}): Record<string, unknown> {
    return {
        ...(input.env ? { env: input.env } : {}),
        permissions: {
            deny: [
                "Bash(killall:*)",
                ...(input.policy.protectManagedCredentials ? managedCredentialDenyRules(input.homeDir) : []),
            ],
            ...(input.disableBypassPermissions ? { disableBypassPermissionsMode: 'disable' } : {}),
        },
        hooks: {
            SessionStart: [
                {
                    matcher: "*",
                    hooks: [
                        {
                            type: "command",
                            command: input.hookCommand
                        }
                    ]
                }
            ],
            PreToolUse: [
                {
                    matcher: "Bash",
                    hooks: [
                        {
                            type: "command",
                            command: input.broadKillGuardCommand
                        }
                    ]
                },
                ...(input.toolPolicy ? buildToolPolicyHookEntries(input.toolPolicy) : [])
            ]
        }
    };
}

/**
 * The tool policy hook commands, exactly as Claude runs them. The gate must not depend on `node`
 * being on the hook shell's PATH: a hook that cannot start is a non-blocking error to Claude, i.e.
 * the call runs unchecked — so the daemon's own executable is quoted in. On Windows the hooks use
 * exec form (no shell): without Git Bash Claude runs a command line in PowerShell, which rejects one
 * starting with a quoted path, and the blocking policy hook then refuses every call. The bundled Claude
 * has exec form (checked on 2.1.276); the terminal launcher refuses an older Windows Claude
 * (`execFormHooksUnsupported`), which would run the bare executable and skip the hooks.
 */
export function toolPolicyHookCommands(input: { execPath: string; scriptsDir: string; port: number; secretFile: string; policyFile: string; protectedDirs?: string[]; platform?: NodeJS.Platform }): { forwarderCommand: HookCommand; fileGuardCommand: HookCommand } {
    const forwarderScript = join(input.scriptsDir, 'policy_hook_forwarder.cjs'), fileGuardScript = join(input.scriptsDir, 'tool_policy_file_guard.cjs');
    // aplus-dev-studio-desktop specs/skill-lock: the lock file sits beside the policy file Desktop writes.
    const skillLocksFile = skillLocksFilePath(dirname(input.policyFile));
    if ((input.platform ?? process.platform) === 'win32') {
        return {
            forwarderCommand: { command: input.execPath, args: [forwarderScript, String(input.port), input.secretFile] },
            fileGuardCommand: { command: input.execPath, args: [fileGuardScript, input.policyFile, ...(input.protectedDirs ?? []).flatMap((dir) => ['--dir', dir]), '--skill-locks', skillLocksFile, '--hook', String(input.port), input.secretFile] },
        };
    }
    const dirs = (input.protectedDirs ?? []).map((dir) => ` --dir "${dir}"`).join('');
    const skillLocks = ` --skill-locks "${skillLocksFile}" --hook ${input.port} "${input.secretFile}"`;
    return {
        forwarderCommand: { command: `"${input.execPath}" "${forwarderScript}" ${input.port} "${input.secretFile}"` },
        fileGuardCommand: { command: `"${input.execPath}" "${fileGuardScript}" "${input.policyFile}"${dirs}${skillLocks}` },
    };
}

/**
 * Generate a temporary settings file with SessionStart hook configuration
 * 
 * @param port - The port where Happy server is listening
 * @returns Path to the generated settings file
 */
export function generateHookSettingsFile(
    port: number,
    toolPolicy?: { secretFile: string; policyFile: string; protectedDirs?: string[] },
    options: { disableBypassPermissions?: boolean; onSessionHook?: HookServerOptions['onSessionHook'] } = {},
): string {
    const hooksDir = join(configuration.happyHomeDir, 'tmp', 'hooks');
    mkdirSync(hooksDir, { recursive: true });

    // Unique filename per process to avoid conflicts
    const filename = `session-hook-${process.pid}.json`;
    const filepath = join(hooksDir, filename);

    // Path to the hook forwarder script
    const forwarderScript = resolve(projectPath(), 'scripts', 'session_hook_forwarder.cjs');
    const hookCommand = `node "${forwarderScript}" ${port}`;

    // Guard against broad kills (`killall node`, `pkill -f node`, ...) that
    // would take down the happy daemon and every agent session on the machine.
    const broadKillGuardScript = resolve(projectPath(), 'scripts', 'broad_kill_guard.cjs');
    const broadKillGuardCommand = `node "${broadKillGuardScript}"`;

    const endpointEnv = orgEndpointRoutingSettingsEnv(process.env);
    const settings = buildHookSettings({
        hookCommand,
        broadKillGuardCommand,
        policy: resolveMachineLockdownPolicy(process.env),
        homeDir: homedir(),
        ...(toolPolicy ? {
            toolPolicy: toolPolicyHookCommands({
                execPath: process.execPath,
                scriptsDir: resolve(projectPath(), 'scripts'),
                port,
                secretFile: toolPolicy.secretFile,
                policyFile: toolPolicy.policyFile,
                ...(toolPolicy.protectedDirs ? { protectedDirs: toolPolicy.protectedDirs } : {}),
            }),
        } : {}),
        ...(options.disableBypassPermissions ? { disableBypassPermissions: true } : {}),
        ...(endpointEnv ? { env: endpointEnv } : {}),
    });

    writeFileSync(filepath, JSON.stringify(settings, null, 2), { mode: 0o600 });
    sdkForwarder = process.platform === 'win32' && options.onSessionHook
        ? { path: filepath, entry: JSON.stringify((settings.hooks as Record<string, unknown>).SessionStart), notify: options.onSessionHook }
        : undefined;
    logger.debug(`[generateHookSettings] Created hook settings file: ${filepath}`);

    return filepath;
}

/**
 * Clean up the temporary hook settings file
 * 
 * @param filepath - Path to the settings file to remove
 */
export function cleanupHookSettingsFile(filepath: string): void {
    if (sdkForwarder?.path === filepath) sdkForwarder = undefined;
    try {
        if (existsSync(filepath)) {
            unlinkSync(filepath);
            logger.debug(`[generateHookSettings] Cleaned up hook settings file: ${filepath}`);
        }
    } catch (error) {
        logger.debug(`[generateHookSettings] Failed to cleanup hook settings file: ${error}`);
    }
}


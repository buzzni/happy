import { defineConfig } from 'vitest/config'
import { resolve } from 'node:path'

export default defineConfig({
    test: {
        globals: false,
        environment: 'node',
        globalSetup: ['./src/test-setup.ts'],
        projects: [
            {
                extends: true,
                test: {
                    name: 'integration-automation-context',
                    include: ['src/daemon/automations/automationContext.native.integration.test.ts',
                        'src/daemon/automations/automationContext.runtime.integration.test.ts'],
                    setupFiles: ['./src/testing/unit.setup.ts'],
                    fileParallelism: false,
                    maxWorkers: 1,
                    testTimeout: 180_000,
                    hookTimeout: 30_000,
                },
            },
            {
                extends: true,
                test: {
                    name: 'browser-native-host',
                    include: ['src/browserRuntime/**/*.native.test.ts'],
                    setupFiles: ['./src/testing/unit.setup.ts'],
                    fileParallelism: false,
                    maxWorkers: 1,
                    testTimeout: 15_000,
                },
            },
            {
                // Builds and runs the real Windows session launcher; skipped elsewhere.
                extends: true,
                test: {
                    name: 'windows-session-launcher-native',
                    include: ['src/daemon/windowsSessionLauncher.native.test.ts'],
                    fileParallelism: false,
                    maxWorkers: 1,
                    testTimeout: 60_000,
                },
            },
            {
                resolve: { alias: { '@': resolve('./src') } },
                test: {
                    name: 'integration-claude-auth-pin',
                    environment: 'node',
                    include: ['src/claude/sdk/credentialPin.integration.test.ts'],
                    setupFiles: ['./src/testing/unit.setup.ts'],
                    fileParallelism: false,
                    maxWorkers: 1,
                    testTimeout: 30_000,
                    hookTimeout: 10_000,
                },
            },
            {
                extends: true,
                test: {
                    name: 'integration-scheduled-tools',
                    include: ['src/daemon/scheduledTaskTools.integration.test.ts'],
                    setupFiles: ['./src/testing/unit.setup.ts'],
                    fileParallelism: false,
                    maxWorkers: 1,
                    testTimeout: 180_000,
                    hookTimeout: 60_000,
                },
            },
            {
                // aplus codexcli-daemon-restart-drain T11b — fake daemon restarts with real processes.
                extends: true,
                test: {
                    name: 'integration-daemon-restart',
                    include: ['src/daemon/restartDrain.integration.test.ts'],
                    setupFiles: ['./src/testing/unit.setup.ts'],
                    fileParallelism: false,
                    maxWorkers: 1,
                    testTimeout: 180_000,
                    hookTimeout: 60_000,
                },
            },
            {
                // aplus specs/terminal-survive-runner-restart HR9 — detached terminal workers, real processes.
                extends: true,
                test: {
                    name: 'integration-terminal-worker',
                    include: ['src/daemon/terminalWorker/*.integration.test.ts'],
                    setupFiles: ['./src/testing/unit.setup.ts'],
                    fileParallelism: false,
                    maxWorkers: 1,
                    testTimeout: 120_000,
                    hookTimeout: 60_000,
                },
            },
            {
                extends: true,
                test: {
                    name: 'integration-write-scope',
                    include: ['src/daemon/sessionWriteScope.integration.test.ts', 'src/daemon/workMachineNativeResume.integration.test.ts'],
                    setupFiles: ['./src/testing/unit.setup.ts'],
                    fileParallelism: false,
                    maxWorkers: 1,
                    testTimeout: 180_000,
                    hookTimeout: 60_000,
                },
            },
            {
                // aplus specs/work-machine-migration 5.5 — opt-in; scripts/work-machine-rehearsal-linux.sh runs it on Linux.
                extends: true,
                test: {
                    name: 'integration-work-machine-rehearsal',
                    include: ['src/daemon/workMachineRehearsal.integration.test.ts'],
                    setupFiles: ['./src/testing/unit.setup.ts'],
                    fileParallelism: false,
                    maxWorkers: 1,
                    testTimeout: 600_000,
                    hookTimeout: 120_000,
                },
            },
            {
                extends: true,
                test: {
                    name: 'integration-provider-usage',
                    include: ['src/usage/providerUsageFinal.integration.test.ts',
                        'src/usage/providerUsageRecovery.integration.test.ts'],
                    setupFiles: ['./src/testing/unit.setup.ts'],
                    fileParallelism: false,
                    maxWorkers: 1,
                    testTimeout: 180_000,
                    hookTimeout: 60_000,
                },
            },
            {
                extends: true,
                test: {
                    name: 'integration-provider-usage-live',
                    include: ['src/usage/providerUsageLive.integration.test.ts',
                        'src/codex/codexUsageLive.integration.test.ts'],
                    setupFiles: ['./src/testing/unit.setup.ts'],
                    fileParallelism: false,
                    maxWorkers: 1,
                    testTimeout: 180_000,
                    hookTimeout: 60_000,
                },
            },
            {
                extends: true,
                test: {
                    name: 'unit',
                    include: ['src/**/*.test.ts', 'scripts/**/*.test.ts'],
                    exclude: ['src/**/*.integration.test.ts', 'src/**/*.poc.test.ts', 'src/**/*.native.test.ts'],
                    setupFiles: ['./src/testing/unit.setup.ts'],
                    sequence: {
                        groupOrder: 0,
                    },
                },
            },
            {
                // Agent Browser PoC suites drive a real local Chrome.
                extends: true,
                test: {
                    name: 'browser-poc',
                    include: ['src/browserRuntime/**/*.poc.test.ts'],
                    fileParallelism: false,
                    maxWorkers: 1,
                    minWorkers: 1,
                    testTimeout: 120_000,
                    hookTimeout: 120_000,
                    sequence: {
                        groupOrder: 3,
                    },
                },
            },
            {
                extends: true,
                test: {
                    name: 'integration-empty',
                    fileParallelism: false,
                    hookTimeout: 120_000,
                    maxWorkers: 1,
                    minWorkers: 1,
                    testTimeout: 60_000,
                    include: [
                        'src/claude/claude.integration.test.ts',
                        'src/claude/mcpRuntimeRecovery.integration.test.ts',
                        'src/codex/codex.integration.test.ts',
                        'src/checkpoint/checkpointProvider.integration.test.ts',
                        'src/checkpoint/checkpointGitIsolation.integration.test.ts',
                        'src/sandbox/network.integration.test.ts',
                    ],
                    setupFiles: ['./src/testing/integration.setup.empty.ts'],
                    sequence: {
                        groupOrder: 1,
                    },
                },
            },
            {
                extends: true,
                test: {
                    name: 'integration-plan-mode',
                    fileParallelism: false,
                    hookTimeout: 120_000,
                    maxWorkers: 1,
                    minWorkers: 1,
                    testTimeout: 180_000,
                    include: [
                        'src/claude/planMode.integration.test.ts',
                        'src/toolPolicy/claudeHook.integration.test.ts',
                        'src/toolPolicy/codexShadow.integration.test.ts',
                        'src/claude/orgRequirements.integration.test.ts',
                    ],
                    sequence: {
                        groupOrder: 1,
                    },
                },
            },
            {
                extends: true,
                test: {
                    name: 'integration-authenticated',
                    fileParallelism: false,
                    hookTimeout: 120_000,
                    maxWorkers: 1,
                    minWorkers: 1,
                    testTimeout: 60_000,
                    include: [
                        'src/daemon/daemon.integration.test.ts',
                        'src/openclaw/openclaw.integration.test.ts',
                    ],
                    setupFiles: ['./src/testing/integration.setup.authenticated.ts'],
                    sequence: {
                        groupOrder: 2,
                    },
                },
            },
        ],
        coverage: {
            provider: 'v8',
            reporter: ['text', 'json', 'html'],
            exclude: [
                'node_modules/**',
                'dist/**',
                '**/*.d.ts',
                '**/*.config.*',
                '**/mockData/**',
            ],
        },
    },
    resolve: {
        alias: {
            '@': resolve('./src'),
        },
    },
})

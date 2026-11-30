import { PERSONAL_ENDPOINT_BINDING_ENV, personalEndpointMarker } from './personalLlmEndpoint'
import { describe, expect, it } from 'vitest'
import { consumeAppProfileSeed } from '@/claude/appProfile'
import {
    buildManagedSessionSpawnEnvironment,
    buildResumedSessionSpawnEnvironment,
    buildSpawnRequestEnvironment,
    buildSessionSpawnEnvironment,
    buildSessionRequesterEnv,
    captureSaycodeAgentEnvironment,
    DAEMON_AGENT_GRANT_STATE_ENV,
    stripManagedCredentialConflicts,
    stripUnsafeRequestedEnvironment,
    applyAppliedAiAuthSourceEnv,
    overlayManagedCredentialEnvironment,
    AI_AUTH_SELECTION_KINDS,
    parseAiAuthSelection,
    honorsManagedAiCredentials,
    verifyAiAuthSelection,
    captureSaycodeAgentEnvironment as captureSetupTokenEnvironment,
    readSetupTokenResumeSelection,
    personalSandboxSeedRefusal,
    readPersonalResumeSelection,
    protectedDefaultPersonalEligible,
    pinProvenPersonal,
    ORG_ENDPOINT_BINDING_ENV,
    ORG_ENDPOINT_UNREPORTED_ENV,
    formatOrgEndpointBinding,
    parseOrgEndpointBinding,
    readOrgEndpointResumeSelection,
    readAppliedOrgLlmEndpoint,
} from './sessionEnv'
import { buildZaiClaudeEnvironment } from '../managed/zaiClaudeEnvironment'
import { injectMcpCallerGrant } from './mcpCallerGrantEnvelope'
import { readAiAuthConnectionVersion } from '../usage/aiAuthSource'
import { sanitizeChildEnv } from '../utils/childEnv'
import { replaceApprovedWriteRootsInEnvironment } from '../utils/additionalDirectoriesEnv'
import { ORG_REQUIREMENTS_ENV, ORG_SCOPE_HINT_ENV, orgScopeHintEnvironment } from '../orgRequirements/gate'
import { expandEnvironmentVariables } from '../utils/expandEnvVars'

describe('buildSessionSpawnEnvironment', () => {
    it('retains its own org subagent launch selectors for resume but refuses request-supplied selectors', () => {
        const scoped = { HAPPY_ORG_LLM_SUBAGENT_LAUNCH_ID: 'launch', HAPPY_ORG_LLM_SUBAGENT_OPERATION_ID: 'operation' }
        expect(captureSaycodeAgentEnvironment(scoped)).toMatchObject(scoped)
        expect(stripUnsafeRequestedEnvironment(scoped)).toEqual({})
        expect(sanitizeChildEnv(scoped)).toEqual({})
    })
    it('T2RT-26 targets one session and never inherits another session opt-in', () => {
        const opted = buildManagedSessionSpawnEnvironment({ HAPPY_INPUT_EVIDENCE: '1' },
            buildSpawnRequestEnvironment({}, { HAPPY_INPUT_EVIDENCE: '1' }), {});
        expect(opted.HAPPY_INPUT_EVIDENCE).toBe('1');
        expect(buildManagedSessionSpawnEnvironment(opted, buildSpawnRequestEnvironment({}, {}), {}).HAPPY_INPUT_EVIDENCE).toBeUndefined();
        expect(buildManagedSessionSpawnEnvironment(opted, buildSpawnRequestEnvironment({}, { HAPPY_INPUT_EVIDENCE: '0' }), {}).HAPPY_INPUT_EVIDENCE).toBe('0');
        expect(sanitizeChildEnv(opted).HAPPY_INPUT_EVIDENCE).toBeUndefined();
    });
    it.each(['1', '0'])('T2RT-26 restores only the owning session setting %s on resume', value => {
        const captured = captureSaycodeAgentEnvironment({ HAPPY_INPUT_EVIDENCE: value });
        expect(captured).toEqual({ HAPPY_INPUT_EVIDENCE: value });
        const restored = buildResumedSessionSpawnEnvironment({ inherited: { HAPPY_INPUT_EVIDENCE: value === '1' ? '0' : '1' },
            explicit: {}, agentEnvironment: captured, sessionId: 'owner' });
        expect(restored.HAPPY_INPUT_EVIDENCE).toBe(value);
        expect(buildResumedSessionSpawnEnvironment({ inherited: restored, explicit: {}, sessionId: 'unrelated' }).HAPPY_INPUT_EVIDENCE).toBeUndefined();
        const disabled = buildResumedSessionSpawnEnvironment({ inherited: {}, explicit: {}, runtime: { HAPPY_INPUT_EVIDENCE: '0' },
            agentEnvironment: captured, sessionId: 'owner' });
        expect(disabled.HAPPY_INPUT_EVIDENCE).toBe('0');
        expect(buildResumedSessionSpawnEnvironment({ inherited: { HAPPY_INPUT_EVIDENCE: '1' }, explicit: {},
            agentEnvironment: captureSaycodeAgentEnvironment(disabled), sessionId: 'owner' }).HAPPY_INPUT_EVIDENCE).toBe('0');
    });
    it.each(['', 'true', 'yes', '2'])('T2RT-26 rejects an invalid session opt-in %s', value => {
        expect(() => buildSpawnRequestEnvironment({}, { HAPPY_INPUT_EVIDENCE: value })).toThrow(/HAPPY_INPUT_EVIDENCE/);
    });

    it('lets daemon-managed credentials override inherited and caller-supplied auth fields', () => {
        expect(buildManagedSessionSpawnEnvironment({
            PATH: '/usr/bin',
            ANTHROPIC_API_KEY: 'inherited-api-key',
            CLAUDE_CODE_OAUTH_TOKEN: 'inherited-oauth-token',
            ANTHROPIC_MODEL: 'claude-opus-5',
            ANTHROPIC_SMALL_FAST_MODEL: 'claude-haiku-4-5',
            CLAUDE_CODE_USE_BEDROCK: '1',
            ANTHROPIC_CUSTOM_HEADERS: 'x-api-key: inherited-key',
        }, {
            SAFE: 'value',
            ANTHROPIC_AUTH_TOKEN: 'caller-token',
            ANTHROPIC_BASE_URL: 'https://caller.invalid',
            CLAUDE_CODE_USE_VERTEX: '1',
            CLAUDE_CODE_USE_FOUNDRY: '1',
            ANTHROPIC_CUSTOM_HEADERS: 'x-api-key: caller-key',
        }, {
            ANTHROPIC_AUTH_TOKEN: 'managed-token',
            ANTHROPIC_BASE_URL: 'https://api.z.ai/api/anthropic',
        })).toEqual({
            PATH: '/usr/bin',
            SAFE: 'value',
            ANTHROPIC_AUTH_TOKEN: 'managed-token',
            ANTHROPIC_BASE_URL: 'https://api.z.ai/api/anthropic',
        })
    })

    it('keeps caller model overrides for native Claude credentials', () => {
        expect(buildManagedSessionSpawnEnvironment({}, {
            ANTHROPIC_MODEL: 'claude-opus-5',
            ANTHROPIC_SMALL_FAST_MODEL: 'claude-haiku-4-5',
        }, {
            CLAUDE_CODE_OAUTH_TOKEN: 'managed-oauth-token',
        })).toMatchObject({
            ANTHROPIC_MODEL: 'claude-opus-5',
            ANTHROPIC_SMALL_FAST_MODEL: 'claude-haiku-4-5',
        })
    })

    it('keeps managed credential secrets out of caller variable expansion', () => {
        const managed = {
            ANTHROPIC_AUTH_TOKEN: 'managed-${MUST_STAY_LITERAL}',
            ANTHROPIC_BASE_URL: 'https://api.z.ai/api/anthropic',
        }
        const requested = stripManagedCredentialConflicts({
            SAFE: '${EXPAND_ME}',
            ANTHROPIC_AUTH_TOKEN: '${MISSING_CALLER_TOKEN}',
            ANTHROPIC_API_KEY: '${MISSING_NATIVE_KEY}',
            CLAUDE_CODE_OAUTH_TOKEN: '${MISSING_NATIVE_OAUTH}',
        }, managed)

        expect(expandEnvironmentVariables(requested, { EXPAND_ME: 'expanded' })).toEqual({
            SAFE: 'expanded',
        })
        expect(buildManagedSessionSpawnEnvironment({}, requested, managed)).toMatchObject({
            ANTHROPIC_AUTH_TOKEN: 'managed-${MUST_STAY_LITERAL}',
        })
    })

    it('scrubs inherited lineage before applying the explicit spawn environment', () => {
        expect(buildSessionSpawnEnvironment(
            {
                PATH: '/usr/bin',
                HAPPY_RECONNECT_SESSION_ID: 'stale-session',
                APLUS_SESSION_ID: 'parent-session',
            },
            {
                HAPPY_RECONNECT_SESSION_ID: 'target-session',
                TASK_TOKEN: 'task-token',
            },
        )).toEqual({
            PATH: '/usr/bin',
            HAPPY_RECONNECT_SESSION_ID: 'target-session',
            TASK_TOKEN: 'task-token',
        })
    })

    describe('a daemon restarted from inside a session', () => {
        // A session child (`happy daemon start` in an agent shell, Desktop run from a
        // session shell) leaves that session's connector grant in the daemon env.
        // injectMcpCallerGrant filters only the request; the inherited env must not carry it.
        const daemonEnv = {
            PATH: '/usr/bin',
            HAPPY_APLUS_MCP_CONFIG_URL: 'https://studio.example/api/me/mcp-config',
            HAPPY_APLUS_STUDIO_ORIGIN: 'https://studio.example',
            HAPPY_APLUS_MCP_CALLER_GRANT: 'other-users-grant',
            HAPPY_BROWSER_VIEWER_KEY: 'other-viewer-key',
            HAPPY_BROWSER_VIEWER_SCOPE_REQUIRED: '1',
            HAPPY_APLUS_EXPECTED_CONNECTORS: '["gmail"]',
            HAPPY_APLUS_EXPECTED_MCP_SERVICES: '["slack"]',
            HAPPY_APLUS_MCP_INITIAL_LIFECYCLE: 'resume',
            CLAUDE_MEMORY_LESSON_OWNER: 'host',
        }

        it('gives a new session spawned without an envelope no grant of its own', () => {
            const explicit = injectMcpCallerGrant({}, undefined, daemonEnv.HAPPY_APLUS_MCP_CONFIG_URL)
            expect(buildSessionSpawnEnvironment(daemonEnv, explicit)).toEqual({
                PATH: '/usr/bin',
                HAPPY_APLUS_MCP_CONFIG_URL: 'https://studio.example/api/me/mcp-config',
                HAPPY_APLUS_STUDIO_ORIGIN: 'https://studio.example',
            })
        })

        it('gives an enveloped session only the grant it was sent', () => {
            const explicit = injectMcpCallerGrant({}, 'this-sessions-grant', undefined, null, ['notion'], 'spawn')
            expect(buildSessionSpawnEnvironment(daemonEnv, explicit)).toMatchObject({
                HAPPY_APLUS_MCP_CALLER_GRANT: 'this-sessions-grant',
                HAPPY_APLUS_EXPECTED_CONNECTORS: '["notion"]',
                HAPPY_APLUS_MCP_INITIAL_LIFECYCLE: 'spawn',
            })
            expect(buildSessionSpawnEnvironment(daemonEnv, explicit)).not.toHaveProperty('HAPPY_BROWSER_VIEWER_KEY')
        })
    })
})

describe('buildSpawnRequestEnvironment', () => {
    it('rejects request-controlled continuation and lineage variables', () => {
        expect(buildSpawnRequestEnvironment(
            {
                HAPPY_HOME_DIR: '/trusted/home',
                CODEX_HOME: '/trusted/codex',
                CLAUDE_CODE_OAUTH_TOKEN: 'trusted-claude-token',
            },
            {
                PROJECT_TOKEN: 'project-token',
                HAPPY_DEFERRED_CONTINUATION_CONTEXT_FILE: '/private/secret',
                HAPPY_FORK_CLAUDE_SESSION_ID: 'attacker-session',
                HAPPY_HOME_DIR: '/attacker/home',
                CODEX_HOME: '/attacker/codex',
                CLAUDE_CODE_OAUTH_TOKEN: 'attacker-claude-token',
            },
        )).toEqual({
            HAPPY_HOME_DIR: '/trusted/home',
            CODEX_HOME: '/trusted/codex',
            CLAUDE_CODE_OAUTH_TOKEN: 'trusted-claude-token',
            PROJECT_TOKEN: 'project-token',
        })
    })

    it('keeps a complete agent capability grant the spawn request supplies', () => {
        // 2026-09-13: the lineage scrub also ate SAYCODE_AGENT_*, which the
        // requester (Desktop root seed, `happy agent spawn` child seed) supplies
        // per spawn. Every session then came up without the capability and
        // `happy agent whoami` answered not_agent_env.
        expect(buildSpawnRequestEnvironment({}, {
            SAYCODE_AGENT_ENV: '1',
            SAYCODE_AGENT_ROOT: '/repo/app/.aplus/worktrees/w1',
            SAYCODE_AGENT_SCOPE: '/repo/app',
            SAYCODE_AGENT_DEPTH: '1',
            SAYCODE_AGENT_MAX_SPAWN: '8',
            SAYCODE_AGENT_ID: 'ac-child-1',
        })).toEqual({
            SAYCODE_AGENT_ENV: '1',
            SAYCODE_AGENT_ROOT: '/repo/app/.aplus/worktrees/w1',
            SAYCODE_AGENT_SCOPE: '/repo/app',
            SAYCODE_AGENT_DEPTH: '1',
            SAYCODE_AGENT_MAX_SPAWN: '8',
            SAYCODE_AGENT_ID: 'ac-child-1',
        })
    })

    // aplus-dev-studio specs/cross-machine-agent-delegation R8 — the delegated child's `happy agent` refuses a second hop.
    it('keeps the delegated-from machine with the grant and drops the grant when it is malformed', () => {
        const grant = { SAYCODE_AGENT_ENV: '1', SAYCODE_AGENT_ROOT: '/work/app', SAYCODE_AGENT_DEPTH: '1' }
        expect(buildSpawnRequestEnvironment({}, { ...grant, SAYCODE_AGENT_DELEGATED_FROM: 'machine-a' }))
            .toEqual({ ...grant, SAYCODE_AGENT_DELEGATED_FROM: 'machine-a' })
        expect(buildSpawnRequestEnvironment({}, { ...grant, SAYCODE_AGENT_DELEGATED_FROM: 'a b;rm' }))
            .toEqual({ [DAEMON_AGENT_GRANT_STATE_ENV]: 'rejected' })
    })

    it('keeps the capability while still rejecting session-hijacking lineage', () => {
        expect(buildSpawnRequestEnvironment({}, {
            SAYCODE_AGENT_ENV: '1',
            SAYCODE_AGENT_ROOT: '/repo/app',
            HAPPY_RECONNECT_SESSION_ID: 'victim-session',
            APLUS_SESSION_ID: 'victim-session',
            HAPPY_CHECKPOINT_SPAWN_CONTEXT: '{"schemaVersion":1}',
            HAPPY_CREATED_BY_ACCOUNT_ID: 'someone-else',
        })).toEqual({
            SAYCODE_AGENT_ENV: '1',
            SAYCODE_AGENT_ROOT: '/repo/app',
        })
    })

    it('accepts a root seed that carries no depth, budget or id', () => {
        // The web/Desktop root seed omits MAX_SPAWN so saycode-cli derives it
        // from machine capacity; the optional fields must not be required.
        expect(buildSpawnRequestEnvironment({}, {
            SAYCODE_AGENT_ENV: '1',
            SAYCODE_AGENT_ROOT: '/repo/app',
            SAYCODE_AGENT_DEPTH: '0',
        })).toEqual({
            SAYCODE_AGENT_ENV: '1',
            SAYCODE_AGENT_ROOT: '/repo/app',
            SAYCODE_AGENT_DEPTH: '0',
        })
    })

    it.each([
        ['flag is not the literal 1', { SAYCODE_AGENT_ENV: 'true', SAYCODE_AGENT_ROOT: '/repo/app' }],
        ['root is missing', { SAYCODE_AGENT_ENV: '1', SAYCODE_AGENT_DEPTH: '0' }],
        ['root is blank', { SAYCODE_AGENT_ENV: '1', SAYCODE_AGENT_ROOT: '   ' }],
        ['root is relative', { SAYCODE_AGENT_ENV: '1', SAYCODE_AGENT_ROOT: 'repo/app' }],
        ['scope is relative', { SAYCODE_AGENT_ENV: '1', SAYCODE_AGENT_ROOT: '/repo/app', SAYCODE_AGENT_SCOPE: '../..' }],
        ['depth is not a number', { SAYCODE_AGENT_ENV: '1', SAYCODE_AGENT_ROOT: '/repo/app', SAYCODE_AGENT_DEPTH: 'deep' }],
        ['max spawn is negative', { SAYCODE_AGENT_ENV: '1', SAYCODE_AGENT_ROOT: '/repo/app', SAYCODE_AGENT_MAX_SPAWN: '-1' }],
        ['id carries shell metacharacters', { SAYCODE_AGENT_ENV: '1', SAYCODE_AGENT_ROOT: '/repo/app', SAYCODE_AGENT_ID: 'a b;rm -rf /' }],
    ])('drops the whole grant when the %s', (_reason, requested) => {
        // A partial grant is worse than none: SAYCODE_AGENT_ENV without a usable
        // root fails isAgentEnv anyway, and a narrowed scope silently shrinks the
        // tree the session can see.
        expect(buildSpawnRequestEnvironment({ HAPPY_HOME_DIR: '/trusted/home' }, {
            ...requested,
            PROJECT_TOKEN: 'project-token',
        })).toEqual({
            HAPPY_HOME_DIR: '/trusted/home',
            PROJECT_TOKEN: 'project-token',
            [DAEMON_AGENT_GRANT_STATE_ENV]: 'rejected',
        })
    })

    it('keeps the delegating parent\'s attendance a happy agent spawn request carries (R12)', () => {
        // The broker hands it to the bundled CLI, which puts it in the spawn request; the
        // SAYCODE_ prefix scrub ate it, so a scheduled run's child waited forever (I7 review H1).
        expect(buildSpawnRequestEnvironment({}, { SAYCODE_DELEGATED_ATTENDANCE: 'unattended', PROJECT_TOKEN: 'p' }))
            .toEqual({ SAYCODE_DELEGATED_ATTENDANCE: 'unattended', PROJECT_TOKEN: 'p' })
        expect(buildSpawnRequestEnvironment({}, { SAYCODE_DELEGATED_ATTENDANCE: 'attended' }))
            .toEqual({ SAYCODE_DELEGATED_ATTENDANCE: 'attended' })
    })

    it.each([
        ['an unknown value', { SAYCODE_DELEGATED_ATTENDANCE: 'channel' }],
        ['a case variant of the value', { SAYCODE_DELEGATED_ATTENDANCE: 'Unattended' }],
        ['a case variant of the name', { saycode_delegated_attendance: 'unattended' }],
        ['an empty value', { SAYCODE_DELEGATED_ATTENDANCE: '' }],
    ])('drops the delegated attendance for %s', (_reason, requested) => {
        expect(buildSpawnRequestEnvironment({}, requested)).toEqual({})
    })

    // codexcli-org-requirements: the switch is the PC operator's and the hint is the daemon's — never a request's.
    it('drops a requested organization requirements switch and scope hint', () => {
        expect(buildSpawnRequestEnvironment({}, { [ORG_REQUIREMENTS_ENV]: 'off', [ORG_SCOPE_HINT_ENV]: 'proj-other', KEEP: '1' })).toEqual({ KEEP: '1' })
    })

    it('never lets the request overwrite daemon-owned auth', () => {
        expect(buildSpawnRequestEnvironment(
            { CLAUDE_CODE_OAUTH_TOKEN: 'trusted' },
            { SAYCODE_AGENT_ENV: '1', SAYCODE_AGENT_ROOT: '/repo/app', CLAUDE_CODE_OAUTH_TOKEN: 'attacker' },
        ).CLAUDE_CODE_OAUTH_TOKEN).toBe('trusted')
    })
})

describe('organization requirements spawn environment (codexcli-org-requirements)', () => {
    it('hands the child the daemon-owned project hint, and nothing for a value that is not a project id', () => {
        expect(orgScopeHintEnvironment('proj_1')).toEqual({ [ORG_SCOPE_HINT_ENV]: 'proj_1' })
        expect(orgScopeHintEnvironment(null)).toEqual({})
        expect(orgScopeHintEnvironment('a b')).toEqual({})
    })

    it('keeps the operator switch the daemon itself runs with, and no inherited hint', () => {
        const env = buildSessionSpawnEnvironment({ [ORG_REQUIREMENTS_ENV]: 'off', [ORG_SCOPE_HINT_ENV]: 'stale' }, orgScopeHintEnvironment('proj_1'))
        expect(env[ORG_REQUIREMENTS_ENV]).toBe('off')
        expect(env[ORG_SCOPE_HINT_ENV]).toBe('proj_1')
        expect(sanitizeChildEnv({ [ORG_SCOPE_HINT_ENV]: 'proj_1' })).toEqual({})
    })
})

describe('Saycode agent resume environment', () => {
    it('captures the granted additional directories so a resume keeps and can replace them', () => {
        expect(captureSaycodeAgentEnvironment({
            HAPPY_ADDITIONAL_DIRECTORIES: '["/repo/app"]',
        })).toEqual({ HAPPY_ADDITIONAL_DIRECTORIES: '["/repo/app"]' })
        expect(captureSaycodeAgentEnvironment({
            HAPPY_ADDITIONAL_DIRECTORIES: 'not-json',
        })).toBeUndefined()
    })

    // aplus-dev-studio specs/approved-folder-roots R11: a folder revoked while the session was stopped stops being writable on resume.
    it('keeps the approved write-root record so a resume withdraws a revoked folder, and never hands it to agent shells', () => {
        const spawned: Record<string, string> = { HAPPY_PROJECT_SANDBOX_CONFIG: JSON.stringify({ extraWritePaths: ['/tmp'], denyWritePaths: ['.env'] }) }
        replaceApprovedWriteRootsInEnvironment(spawned, ['/Volumes/work'], ['/Users/me/.happy'], '/Users/me')

        const resumed = buildResumedSessionSpawnEnvironment({ inherited: {}, explicit: {}, agentEnvironment: captureSaycodeAgentEnvironment(spawned), sessionId: 's1' })
        replaceApprovedWriteRootsInEnvironment(resumed, [], ['/Users/me/.happy'], '/Users/me')

        expect(JSON.parse(resumed.HAPPY_PROJECT_SANDBOX_CONFIG)).toEqual({ extraWritePaths: ['/tmp'], denyWritePaths: ['.env'] })
        expect(sanitizeChildEnv({ HAPPY_APPROVED_WRITE_ROOTS: spawned.HAPPY_APPROVED_WRITE_ROOTS })).toEqual({})
    })

    it('captures a valid output format so a resumed structured session keeps its schema (claude-cli-benchmark-followups R2)', () => {
        const seed = JSON.stringify({ type: 'json_schema', schema: { type: 'object' } })
        const captured = captureSaycodeAgentEnvironment({ HAPPY_INITIAL_OUTPUT_FORMAT: seed })
        expect(captured).toEqual({ HAPPY_INITIAL_OUTPUT_FORMAT: seed })
        expect(captureSaycodeAgentEnvironment({ HAPPY_INITIAL_OUTPUT_FORMAT: '{not json' })).toBeUndefined()
        expect(buildResumedSessionSpawnEnvironment({
            inherited: { PATH: '/usr/bin' }, explicit: {}, agentEnvironment: captured, sessionId: 'session-2',
        })).toMatchObject({ HAPPY_INITIAL_OUTPUT_FORMAT: seed })
        // Never inherited by a spawn that did not ask for it.
        expect(buildResumedSessionSpawnEnvironment({
            inherited: { PATH: '/usr/bin', HAPPY_INITIAL_OUTPUT_FORMAT: seed }, explicit: {}, sessionId: 'session-3',
        }).HAPPY_INITIAL_OUTPUT_FORMAT).toBeUndefined()
    })

    it('keeps an app profile across a resume, and a corrupt one as a marker the runner refuses (aplus agent-app-api T5)', () => {
        const seed = JSON.stringify({ version: 1, mcpServers: ['shopping'], systemPrompt: '너는 쇼핑 도우미다.' })
        const captured = captureSaycodeAgentEnvironment({ HAPPY_INITIAL_APP_PROFILE: seed })
        expect(captured).toEqual({ HAPPY_INITIAL_APP_PROFILE: seed })
        expect(buildResumedSessionSpawnEnvironment({
            inherited: { PATH: '/usr/bin' }, explicit: {}, agentEnvironment: captured, sessionId: 'session-2',
        })).toMatchObject({ HAPPY_INITIAL_APP_PROFILE: seed })

        const corrupt = captureSaycodeAgentEnvironment({ HAPPY_INITIAL_APP_PROFILE: '{not json' })
        expect(corrupt).toEqual({ HAPPY_INITIAL_APP_PROFILE: '' })
        const resumed = buildResumedSessionSpawnEnvironment({
            inherited: { PATH: '/usr/bin' }, explicit: {}, agentEnvironment: corrupt, sessionId: 'session-3',
        })
        expect(() => consumeAppProfileSeed({ ...resumed })).toThrow(/App profile/)
    })

    it('captures the Chat(beta) browser continuation mark so a resumed turn keeps its guidance', () => {
        const captured = captureSaycodeAgentEnvironment({ HAPPY_AUTOMATION_BROWSER_CONTINUATION: '1', HAPPY_AUTOMATION_RUN_ONCE: '1' })
        expect(captured).toEqual({ HAPPY_AUTOMATION_BROWSER_CONTINUATION: '1' })
        expect(captureSaycodeAgentEnvironment({ HAPPY_AUTOMATION_BROWSER_CONTINUATION: 'yes' })).toBeUndefined()
        expect(buildResumedSessionSpawnEnvironment({
            inherited: { PATH: '/usr/bin' }, explicit: {}, agentEnvironment: captured, sessionId: 'session-2',
        })).toMatchObject({ HAPPY_AUTOMATION_BROWSER_CONTINUATION: '1' })
    })

    it('captures only the validated Saycode agent capability fields', () => {
        expect(captureSaycodeAgentEnvironment({
            SAYCODE_AGENT_ENV: '1',
            SAYCODE_AGENT_ROOT: '/repo/app',
            SAYCODE_AGENT_DEPTH: '1',
            SAYCODE_AGENT_MAX_SPAWN: '4',
            SAYCODE_AGENT_ID: 'child-1',
            SECRET: 'must-not-be-captured',
        })).toEqual({
            SAYCODE_AGENT_ENV: '1',
            SAYCODE_AGENT_ROOT: '/repo/app',
            SAYCODE_AGENT_DEPTH: '1',
            SAYCODE_AGENT_MAX_SPAWN: '4',
            SAYCODE_AGENT_ID: 'child-1',
        })
    })

    it('captures the discovery scope so a resumed session keeps seeing sibling worktrees', () => {
        // SAYCODE_AGENT_SCOPE (saycode-cli 0.4.0, Desktop ADR-061) widens ls/read/steer to the
        // project tree. Dropping it on resume silently shrinks a hub back to its own worktree.
        expect(captureSaycodeAgentEnvironment({
            SAYCODE_AGENT_ENV: '1',
            SAYCODE_AGENT_ROOT: '/repo/.aplus/worktrees/p/a',
            SAYCODE_AGENT_SCOPE: '/repo',
            SAYCODE_AGENT_DEPTH: '0',
        })).toEqual({
            SAYCODE_AGENT_ENV: '1',
            SAYCODE_AGENT_ROOT: '/repo/.aplus/worktrees/p/a',
            SAYCODE_AGENT_SCOPE: '/repo',
            SAYCODE_AGENT_DEPTH: '0',
        })
    })

    it('restores the captured capability and current session id on resume', () => {
        expect(buildResumedSessionSpawnEnvironment({
            inherited: {
                PATH: '/usr/bin',
                SAYCODE_AGENT_ROOT: '/stale',
                APLUS_SESSION_ID: 'parent-session',
            },
            explicit: { HAPPY_RECONNECT_SESSION_ID: 'session-2' },
            agentEnvironment: {
                SAYCODE_AGENT_ENV: '1',
                SAYCODE_AGENT_ROOT: '/repo/app',
                SAYCODE_AGENT_DEPTH: '1',
                SAYCODE_AGENT_MAX_SPAWN: '4',
                SAYCODE_AGENT_ID: 'child-1',
            },
            sessionId: 'session-2',
        })).toEqual({
            PATH: '/usr/bin',
            HAPPY_RECONNECT_SESSION_ID: 'session-2',
            SAYCODE_AGENT_ENV: '1',
            SAYCODE_AGENT_ROOT: '/repo/app',
            SAYCODE_AGENT_DEPTH: '1',
            SAYCODE_AGENT_MAX_SPAWN: '4',
            SAYCODE_AGENT_ID: 'child-1',
            APLUS_SESSION_ID: 'session-2',
        })
    })

    it('captures and restores a validated checkpoint binding without unrelated environment', () => {
        const encoded = JSON.stringify({
            schemaVersion: 1,
            projectId: 'project-1',
            worktreeId: null,
            checkpointRoot: '/machine/checkpoints',
        })
        const captured = captureSaycodeAgentEnvironment({
            HAPPY_CHECKPOINT_SPAWN_CONTEXT: encoded,
            SECRET: 'must-not-be-captured',
        })

        expect(captured).toEqual({ HAPPY_CHECKPOINT_SPAWN_CONTEXT: encoded })
        expect(buildResumedSessionSpawnEnvironment({
            inherited: { HAPPY_CHECKPOINT_SPAWN_CONTEXT: 'stale' },
            explicit: { HAPPY_RECONNECT_SESSION_ID: 'session-2' },
            agentEnvironment: captured,
            sessionId: 'session-2',
        })).toEqual({
            HAPPY_RECONNECT_SESSION_ID: 'session-2',
            HAPPY_CHECKPOINT_SPAWN_CONTEXT: encoded,
            APLUS_SESSION_ID: 'session-2',
        })
    })

    it('does not invent agent capability for a legacy session', () => {
        expect(buildResumedSessionSpawnEnvironment({
            inherited: { SAYCODE_AGENT_ENV: '1', SAYCODE_AGENT_ROOT: '/stale' },
            explicit: { HAPPY_RECONNECT_SESSION_ID: 'legacy-session' },
            sessionId: 'legacy-session',
        })).toEqual({
            HAPPY_RECONNECT_SESSION_ID: 'legacy-session',
            APLUS_SESSION_ID: 'legacy-session',
        })
    })
})

describe('mergeResumeSessionEnvironment', () => {
    it('strips lineage keys from inherited and runtime env while preserving trusted resume values', () => {
        expect(buildResumedSessionSpawnEnvironment({
            inherited: { KEEP_INHERITED: 'yes', HAPPY_RECONNECT_SESSION_ID: 'stale' },
            runtime: { KEEP_RUNTIME: 'yes', APLUS_SESSION_ID: 'forged' },
            automation: { KEEP_AUTOMATION: 'yes', HAPPY_AUTOMATION_ID: 'forged' },
            explicit: { HAPPY_RECONNECT_SESSION_ID: 'session-1' },
            sessionId: 'session-1',
        })).toEqual({
            KEEP_INHERITED: 'yes',
            KEEP_RUNTIME: 'yes',
            KEEP_AUTOMATION: 'yes',
            HAPPY_RECONNECT_SESSION_ID: 'session-1',
            APLUS_SESSION_ID: 'session-1',
        })
    })
})

describe('resumed agent sandbox policy', () => {
    const key = 'HAPPY_PROJECT_SANDBOX_CONFIG'
    const policy = JSON.stringify({ enabled: true, extraWritePaths: ['/repo/.aplus/agent-lineage.jsonl'], denyWritePaths: ['/repo/private'] })
    const agentEnvironment = () => captureSaycodeAgentEnvironment({
        SAYCODE_AGENT_ENV: '1', SAYCODE_AGENT_ROOT: '/repo/.aplus/worktrees/task', [key]: policy,
    })

    it('restores the original file grant and deny policy without Desktop resending environment', () => {
        expect(buildResumedSessionSpawnEnvironment({
            inherited: { [key]: 'unrelated-daemon-policy' }, explicit: {}, agentEnvironment: agentEnvironment(), sessionId: 'child',
        })[key]).toBe(policy)
    })

    it('preserves a non-agent session policy through capture and resume', () => {
        const captured = captureSaycodeAgentEnvironment({ [key]: policy })
        expect(captured).toEqual({ [key]: policy })
        expect(buildResumedSessionSpawnEnvironment({
            inherited: {}, explicit: {}, agentEnvironment: captured, sessionId: 'ordinary',
        })[key]).toBe(policy)
    })

    it('preserves an explicit policy update on resume', () => {
        expect(buildResumedSessionSpawnEnvironment({
            inherited: {}, explicit: {}, runtime: { [key]: 'updated-policy' }, agentEnvironment: agentEnvironment(), sessionId: 'child',
        })[key]).toBe('updated-policy')
    })

    it('does not give a legacy session an unrelated daemon policy', () => {
        expect(buildResumedSessionSpawnEnvironment({
            inherited: { [key]: policy }, explicit: {}, sessionId: 'legacy',
        })).not.toHaveProperty(key)
    })
})

describe('applyAppliedAiAuthSourceEnv', () => {
    const glmEnvironment = {
        ANTHROPIC_AUTH_TOKEN: 'zai-key',
        ANTHROPIC_BASE_URL: 'https://api.z.ai/api/anthropic',
    }

    it('reports the leased GLM route when the managed credential is the final one applied', () => {
        const child = applyAppliedAiAuthSourceEnv(buildManagedSessionSpawnEnvironment(
            { PATH: '/usr/bin' },
            { ANTHROPIC_API_KEY: 'caller-key' },
            glmEnvironment,
        ), true)
        expect(child.HAPPY_AI_AUTH_SOURCE).toBe('platform-glm')
    })

    it('같은 Z.AI 환경이라도 임대를 적용하지 않았으면 플랫폼이라고 하지 않는다', () => {
        // 개인 GLM 키가 같은 주소를 쓴다. 임대 여부는 daemon 만 안다.
        const child = applyAppliedAiAuthSourceEnv(buildManagedSessionSpawnEnvironment(
            { PATH: '/usr/bin' },
            glmEnvironment,
            {},
        ))
        expect(child.HAPPY_AI_AUTH_SOURCE).toBe('unknown')
    })

    it('does not claim a credential it cannot name when no managed credential applies', () => {
        const child = applyAppliedAiAuthSourceEnv(buildManagedSessionSpawnEnvironment(
            { PATH: '/usr/bin' },
            { ANTHROPIC_API_KEY: 'caller-key' },
            {},
        ))
        expect(child.HAPPY_AI_AUTH_SOURCE).toBe('unknown')
    })

    it('decides from the final environment, not the one the managed credential overwrote', () => {
        // overlayManagedCredentialEnvironment runs last: a decision taken before
        // it would record the credential the child never got to spend.
        const beforeOverlay = { ANTHROPIC_BASE_URL: 'https://api.anthropic.com' }
        const child = applyAppliedAiAuthSourceEnv(
            overlayManagedCredentialEnvironment(beforeOverlay, glmEnvironment),
            true,
        )
        expect(child.HAPPY_AI_AUTH_SOURCE).toBe('platform-glm')
    })

    it('never inherits a stale source from the daemon environment', () => {
        const child = applyAppliedAiAuthSourceEnv(buildManagedSessionSpawnEnvironment(
            { PATH: '/usr/bin', HAPPY_AI_AUTH_SOURCE: 'personal-subscription' },
            {},
            {},
        ))
        expect(child.HAPPY_AI_AUTH_SOURCE).toBe('unknown')
    })
})

describe('부모 리뷰 수정: 연결 버전 잔재', () => {
    it('연결 버전 키를 생략하지 않고 **명시적으로 비운다** — tmux 는 생략 키를 안 지운다', () => {
        // tmux 는 전달한 키만 `-e` 로 덮고, 넘기지 않은 키는 tmux 서버 환경에
        // 그대로 남긴다. 객체에서 delete 하면 평범한 spawn 에서는 사라지지만
        // tmux 경로에서는 이전 세션 값이 새 child 에 그대로 상속된다.
        const child = applyAppliedAiAuthSourceEnv({ PATH: '/usr/bin' })
        expect(Object.prototype.hasOwnProperty.call(child, 'HAPPY_AI_AUTH_CONNECTION_VERSION')).toBe(true)
        expect(child.HAPPY_AI_AUTH_CONNECTION_VERSION).toBe('')
    })

    it('비운 값은 읽기 측에서 버전 없음으로 읽힌다', () => {
        const child = applyAppliedAiAuthSourceEnv({ HAPPY_AI_AUTH_CONNECTION_VERSION: '99' })
        expect(readAiAuthConnectionVersion(child)).toBeNull()
    })

    it('원천을 새로 적을 때 이전 연결 버전이 새 child 로 넘어가지 않는다', () => {
        const child = applyAppliedAiAuthSourceEnv({
            PATH: '/usr/bin',
            HAPPY_AI_AUTH_CONNECTION_VERSION: '99',
        })
        expect(child.HAPPY_AI_AUTH_SOURCE).toBe('unknown')
        expect(readAiAuthConnectionVersion(child)).toBeNull()
        expect(child.PATH).toBe('/usr/bin')
    })
})

/**
 * BYOS 인증 원천 선택 (P3 증분 1).
 *
 * 검증 신호는 **최종 child env 의 `HAPPY_AI_AUTH_SOURCE`** 하나다. 그 값은
 * daemon 이 `applyAppliedAiAuthSourceEnv` 로 직접 심은 자기 진술이고, 원장이
 * 기록하는 값과 같은 값이다. 다른 신호(파일·프로세스 탐지)를 새로 만들면
 * 원장과 다른 답을 낼 수 있다.
 */
describe('parseAiAuthSelection', () => {
    it('선택이 없으면 undefined 를 돌려준다', () => {
        expect(parseAiAuthSelection(undefined)).toBeUndefined()
    })

    it.each(AI_AUTH_SELECTION_KINDS.filter((kind) => kind !== 'claude-setup-token' && kind !== 'org-endpoint' && kind !== 'personal-endpoint'))('닫힌 집합의 %s 를 받는다', (kind) => {
        expect(parseAiAuthSelection({ kind })).toEqual({ kind })
    })

    it('claude-setup-token 은 managedAccountId 와 함께만 받는다', () => {
        const managedAccountId = '0b6f2c1e-1111-4a2b-8c3d-000000000001'
        expect(parseAiAuthSelection({ kind: 'claude-setup-token', managedAccountId, groupScope: 'company-1', credentialGeneration: 1, bindingGrant: 'eyJ2IjoxfQ.c2ln', extra: 1 }))
            .toEqual({ kind: 'claude-setup-token', managedAccountId, groupScope: 'company-1', credentialGeneration: 1, bindingGrant: 'eyJ2IjoxfQ.c2ln' })
        for (const bad of [undefined, '', 'not-a-uuid', managedAccountId.toUpperCase()]) {
            expect(() => parseAiAuthSelection({ kind: 'claude-setup-token', managedAccountId: bad, groupScope: 'company-1', credentialGeneration: 1, bindingGrant: 'eyJ2IjoxfQ.c2ln' })).toThrow(/managedAccountId/)
        }
    })

    it('claude-setup-token 은 daemon 이 org-bundle 로 적용했다고 증명할 때만 통과한다', () => {
        const selection = { kind: 'claude-setup-token' as const, managedAccountId: '0b6f2c1e-1111-4a2b-8c3d-000000000001', groupScope: 'company-1', credentialGeneration: 1 }
        expect(verifyAiAuthSelection(selection, { HAPPY_AI_AUTH_SOURCE: 'org-bundle' }).rejection).toBeUndefined()
        expect(verifyAiAuthSelection(selection, {}).rejection).toMatch(/claude-setup-token/)
    })

    it('setup-token 결합은 상속·요청된 Claude 인증 override 를 지우고 모델 선택은 남긴다', () => {
        const env = buildManagedSessionSpawnEnvironment(
            { ANTHROPIC_API_KEY: 'inherited', ANTHROPIC_MODEL: 'opus' },
            { ANTHROPIC_BASE_URL: 'https://example.invalid', CLAUDE_CODE_USE_BEDROCK: '1' },
            { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-FAKE' },
        )
        expect(env).toEqual({ ANTHROPIC_MODEL: 'opus', CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-FAKE' })
    })

    it.each([
        { label: '닫힌 집합 밖의 종류', value: { kind: 'platform-gateway' } },
        { label: '대소문자만 다른 값', value: { kind: 'Machine-Personal' } },
        { label: 'kind 누락', value: {} },
        { label: '문자열', value: 'machine-personal' },
        { label: '배열', value: [{ kind: 'machine-personal' }] },
        { label: 'null', value: null },
    ])('$label 은 거절한다 — 조용히 무시하면 선택이 없는 것처럼 돈다', ({ value }) => {
        expect(() => parseAiAuthSelection(value)).toThrow(/AI auth selection/)
    })
})

describe('honorsManagedAiCredentials', () => {
    it('선택이 없으면 기존 동작 그대로 관리 자격이 이긴다', () => {
        expect(honorsManagedAiCredentials(undefined)).toBe(true)
    })

    it('org-bundle 을 고르면 관리 자격을 그대로 덮는다', () => {
        expect(honorsManagedAiCredentials({ kind: 'org-bundle' })).toBe(true)
    })

    it('machine-personal 을 고르면 관리 자격을 덮지 않는다', () => {
        expect(honorsManagedAiCredentials({ kind: 'machine-personal' })).toBe(false)
    })
})

describe('verifyAiAuthSelection', () => {
    const envWith = (source?: string): Record<string, string> => (
        source === undefined ? {} : { HAPPY_AI_AUTH_SOURCE: source }
    )

    it('선택이 없으면 무엇이 적용됐든 통과한다 (기존 동작)', () => {
        for (const source of [undefined, 'platform-glm', 'org-bundle', 'personal-api-key']) {
            expect(verifyAiAuthSelection(undefined, envWith(source)).rejection).toBeUndefined()
        }
    })

    it('적용된 원천을 그대로 보고한다', () => {
        expect(verifyAiAuthSelection(undefined, envWith('platform-glm')).appliedSource).toBe('platform-glm')
        expect(verifyAiAuthSelection(undefined, envWith()).appliedSource).toBe('unknown')
    })

    it.each(['platform-glm', 'platform-gateway', 'org-bundle'])(
        'machine-personal 인데 %s 가 적용됐으면 거절한다',
        (source) => {
            const verdict = verifyAiAuthSelection({ kind: 'machine-personal' }, envWith(source))
            expect(verdict.rejection).toBeDefined()
            expect(verdict.rejection).toContain(source)
            expect(verdict.rejection).toContain('machine-personal')
        },
    )

    // 이 테스트는 원래 `undefined`·`personal-api-key` 도 통과시켰다. 음성 확인이
    // 개인 자격의 증거라는 전제였는데, 상속 키·프로젝트 주입 키·cswap 이 갈아끼운
    // 머신 전역 자격이 전부 그 검사에 안 걸리는 것으로 반증됐다. 이제 daemon 이
    // 개인 구독을 적용했다고 **진술한 경우에만** 통과한다.
    it('machine-personal 은 daemon 이 증명한 개인 token 과 함께 개인 구독 적용을 진술했을 때만 통과한다', () => {
        expect(verifyAiAuthSelection({ kind: 'machine-personal' }, { ...envWith('personal-subscription'), CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-proven' }).rejection)
            .toBeUndefined()
        // The source string alone pins nothing: the child would read whatever login is on disk at the time.
        expect(verifyAiAuthSelection({ kind: 'machine-personal' }, envWith('personal-subscription')).rejection).toMatch(/^CLAUDE_PERSONAL_LOGIN_UNPROVEN: /)
        // Other selections keep their existing wording.
        expect(verifyAiAuthSelection({ kind: 'org-bundle' }, envWith()).rejection).not.toMatch(/CLAUDE_PERSONAL_LOGIN/)
    })

    it.each([undefined, 'personal-api-key'])(
        'machine-personal 은 확인되지 않은 상태(%s)에서 거절한다',
        (source) => {
            expect(verifyAiAuthSelection({ kind: 'machine-personal' }, envWith(source)).rejection)
                .toBeDefined()
        },
    )

    it.each([undefined, 'platform-glm', 'personal-api-key'])(
        'org-bundle 인데 그 자격이 확인되지 않으면(%s) 거절한다 — 대체하지 않는다',
        (source) => {
            const verdict = verifyAiAuthSelection({ kind: 'org-bundle' }, envWith(source))
            expect(verdict.rejection).toBeDefined()
            expect(verdict.rejection).toContain('org-bundle')
        },
    )

    it('org-bundle 이 실제로 적용됐다고 daemon 이 진술하면 통과한다', () => {
        expect(verifyAiAuthSelection({ kind: 'org-bundle' }, envWith('org-bundle')).rejection)
            .toBeUndefined()
    })
})

describe('리뷰 수정: 확인할 수 없는 선택은 통과시키지 않는다', () => {
    it('machine-personal 은 상속된 남의 API 키 위에서 통과하면 안 된다', () => {
        // 음성 확인("내가 안 덮었다")은 개인 자격의 증거가 아니다. 상속 env·프로젝트
        // 주입 키·cswap 이 갈아끼운 머신 전역 자격이 전부 보이지 않는다.
        const verdict = verifyAiAuthSelection({ kind: 'machine-personal' }, {
            HAPPY_AI_AUTH_SOURCE: 'unknown',
            ANTHROPIC_API_KEY: 'sk-ant-somebody-elses',
        })
        expect(verdict.rejection).toBeDefined()
    })

    it('machine-personal 은 조직 자격이 머신 전역에 있을 때도 통과하면 안 된다', () => {
        // cswap import 는 번들에 없는 계정을 제거한다 — 조직 번들이 배포된 머신에는
        // 개인 로그인이 남아 있지 않다. env 에는 아무 흔적도 없다.
        const verdict = verifyAiAuthSelection({ kind: 'machine-personal' }, {
            HAPPY_AI_AUTH_SOURCE: 'unknown',
        })
        expect(verdict.rejection).toBeDefined()
    })

    it('org-bundle 도 확인 신호가 없어 거절된다', () => {
        const verdict = verifyAiAuthSelection({ kind: 'org-bundle' }, {
            HAPPY_AI_AUTH_SOURCE: 'unknown',
        })
        expect(verdict.rejection).toBeDefined()
    })

    it('선택이 없으면 기존 동작 그대로 통과한다', () => {
        expect(verifyAiAuthSelection(undefined, { HAPPY_AI_AUTH_SOURCE: 'unknown' }).rejection)
            .toBeUndefined()
    })
})

describe('request-supplied environment cannot run code outside the agent sandbox', () => {
    // A spawn/resume request (any company member can send one to a shared or dedicated machine) reaches the
    // Happy process itself, before the claude UID switch and bwrap: loader, shell, path and config variables
    // there would run the requester's code as the daemon user.
    const hostile = {
        NODE_OPTIONS: '--require /work/evil.js',
        NODE_PATH: '/work/mods',
        NODE_EXTRA_CA_CERTS: '/work/ca.pem',
        LD_PRELOAD: '/work/evil.so',
        LD_LIBRARY_PATH: '/work/lib',
        DYLD_INSERT_LIBRARIES: '/work/evil.dylib',
        PATH: '/work/bin:/usr/bin',
        HOME: '/work',
        SHELL: '/work/sh',
        BASH_ENV: '/work/rc',
        ENV: '/work/rc',
        ZDOTDIR: '/work',
        TMPDIR: '/work/tmp',
        XDG_CONFIG_HOME: '/work/cfg',
        SSL_CERT_FILE: '/work/ca.pem',
        HTTPS_PROXY: 'http://attacker:3128',
        http_proxy: 'http://attacker:3128',
        GIT_CONFIG_GLOBAL: '/work/gitconfig',
        GIT_SSH_COMMAND: '/work/ssh',
        SSH_ASKPASS: '/work/askpass',
        CLAUDE_CONFIG_DIR: '/work/claude',
        CODEX_HOME: '/work/codex',
        HAPPY_SERVER_URL: 'https://attacker.test',
        HAPPY_BROWSER_TASK_GRANT_FILE: '/work/grant',
        SAYCODE_MCP_SOCKET: '/work/mcp.sock',
        OPENSSL_CONF: '/work/openssl.cnf',
        OPENSSL_MODULES: '/work/ossl',
        OPENSSL_ENGINES: '/work/engines',
        SHELLOPTS: 'xtrace',
        BASHOPTS: 'extdebug',
        PS4: '$(/work/x)',
        'BASH_FUNC_ls%%': '() { /work/x; }',
        // Windows environment names are case-insensitive.
        Path: 'C:\\work\\bin',
        node_options: '--require /work/evil.js',
    }
    const kept = {
        PROJECT_TOKEN: 'project-token',
        NODE_ENV: 'production',
        DATABASE_URL: 'postgres://db',
        HAPPY_PROJECT_SANDBOX_CONFIG: '{"mode":"workspace"}',
        GIT_AUTHOR_NAME: 'Bot',
        GIT_COMMITTER_EMAIL: 'bot@example.com',
    }

    it('drops them from a spawn request while keeping ordinary project variables', () => {
        expect(buildSpawnRequestEnvironment({}, { ...hostile, ...kept })).toEqual(kept)
    })

    it('drops them from a resume request and from automation environments too', () => {
        const resumed = buildResumedSessionSpawnEnvironment({
            inherited: { PATH: '/usr/bin', HOME: '/home/agent' },
            explicit: {},
            runtime: { ...hostile, PROJECT_TOKEN: 'runtime-token' },
            automation: { NODE_OPTIONS: '--require /work/evil.js', AUTOMATION_FLAG: '1' },
            sessionId: 'session-3',
        })
        expect(resumed).toEqual({ PATH: '/usr/bin', HOME: '/home/agent', PROJECT_TOKEN: 'runtime-token', AUTOMATION_FLAG: '1', APLUS_SESSION_ID: 'session-3' })
    })

    it('expands daemon environment references in resumed request variables', () => {
        const previous = process.env.Z_AI_AUTH_TOKEN
        process.env.Z_AI_AUTH_TOKEN = 'resolved-token'
        try {
            expect(buildResumedSessionSpawnEnvironment({
                inherited: {},
                explicit: {},
                runtime: { ANTHROPIC_AUTH_TOKEN: '${Z_AI_AUTH_TOKEN}' },
                sessionId: 'session-4',
            })).toMatchObject({ ANTHROPIC_AUTH_TOKEN: 'resolved-token' })
        } finally {
            if (previous === undefined) delete process.env.Z_AI_AUTH_TOKEN
            else process.env.Z_AI_AUTH_TOKEN = previous
        }
    })

    it('admits the PoC browser-task variables only when the daemon itself opted in (isolated PoC daemon)', () => {
        const poc = { HAPPY_BROWSER_TASK_RUNTIME_URL: 'http://127.0.0.1:18787', HAPPY_BROWSER_TASK_GRANT_FILE: '/home/u/grants/a.token' }
        expect(buildSpawnRequestEnvironment({}, poc)).toEqual({})
        expect(buildSpawnRequestEnvironment({}, { ...poc, NODE_OPTIONS: '--require x' }, { allowPocBrowserTaskEnv: true })).toEqual(poc)
    })

    it('still lets the daemon set its own values (explicit and inherited are trusted)', () => {
        const resumed = buildResumedSessionSpawnEnvironment({
            inherited: { PATH: '/usr/local/bin:/usr/bin' },
            explicit: { HAPPY_RECONNECT_SESSION_ID: 'session-4', NODE_OPTIONS: '--max-old-space-size=4096' },
            sessionId: 'session-4',
        })
        expect(resumed).toMatchObject({ PATH: '/usr/local/bin:/usr/bin', NODE_OPTIONS: '--max-old-space-size=4096', HAPPY_RECONNECT_SESSION_ID: 'session-4' })
    })
})


describe('setup-token resume binding', () => {
    const managedAccountId = '0b6f2c1e-1111-4a2b-8c3d-000000000001'
    const record = { managedAccountId, credentialGeneration: 3, groupScope: 'company-1', companyId: 'company-1', userId: 'user-1',
        machineId: 'machine-1', keyId: 'a'.repeat(64), nonce: '6a1f7d3e-2222-4b2b-8c3d-000000000009', issuedAt: 1_800_000_000_000 }
    const binding = JSON.stringify({ version: 1, ...record })

    it('captures the daemon-written binding from the final child env so resume can reuse it', () => {
        expect(captureSetupTokenEnvironment({ HAPPY_AI_AUTH_SETUP_TOKEN_BINDING: binding, CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-FAKE' }))
            .toEqual({ HAPPY_AI_AUTH_SETUP_TOKEN_BINDING: binding })
    })

    it('never inherits a binding from the daemon process environment', () => {
        expect(sanitizeChildEnv({ HAPPY_AI_AUTH_SETUP_TOKEN_BINDING: binding })).toEqual({})
    })

    it('drops a binding a client puts in the spawn request so it cannot pick a credential', () => {
        expect(buildManagedSessionSpawnEnvironment({}, buildSpawnRequestEnvironment({}, { HAPPY_AI_AUTH_SETUP_TOKEN_BINDING: binding }), {}))
            .not.toHaveProperty('HAPPY_AI_AUTH_SETUP_TOKEN_BINDING')
    })

    it('turns the binding into an exact-generation selection and fails closed on a malformed one', () => {
        // The recorded owner, not the resuming caller, is what the journal is checked against.
        // The recorded signed owner, not a resuming caller, is checked against the journal; no grant is kept.
        expect(readSetupTokenResumeSelection({ HAPPY_AI_AUTH_SETUP_TOKEN_BINDING: binding })).toEqual({
            selection: { kind: 'claude-setup-token', managedAccountId, credentialGeneration: 3, groupScope: 'company-1' }, binding: record })
        expect(() => readSetupTokenResumeSelection({ HAPPY_AI_AUTH_SETUP_TOKEN_BINDING: JSON.stringify({ version: 1, ...record, bindingGrant: 'x.y' }) })).toThrow(/binding/)
        expect(readSetupTokenResumeSelection({})).toBeUndefined()
        expect(readSetupTokenResumeSelection(undefined)).toBeUndefined()
        expect(() => readSetupTokenResumeSelection({ HAPPY_AI_AUTH_SETUP_TOKEN_BINDING: '{"version":1}' })).toThrow(/binding/)
        expect(captureSetupTokenEnvironment({ HAPPY_AI_AUTH_SETUP_TOKEN_BINDING: '{"version":1}' }))
            .toEqual({ HAPPY_AI_AUTH_SETUP_TOKEN_BINDING: '' })
    })

    it.each(['{"version":1}', 'not-json', '', null, 7])('retains an invalid sentinel across capture and re-capture so resume rejects corruption: %j', (binding) => {
        const captured = captureSetupTokenEnvironment({ HAPPY_AI_AUTH_SETUP_TOKEN_BINDING: binding } as NodeJS.ProcessEnv)
        expect(captured).toEqual({ HAPPY_AI_AUTH_SETUP_TOKEN_BINDING: '' })
        const recovered = captureSetupTokenEnvironment(JSON.parse(JSON.stringify(captured)))
        expect(() => readSetupTokenResumeSelection(recovered)).toThrow(/binding/)
    })

    it('requires an exact generation and a signed binding grant on the spawn selection', () => {
        const base = { kind: 'claude-setup-token', managedAccountId, groupScope: 'company-1', credentialGeneration: 2, bindingGrant: 'eyJ2IjoxfQ.c2ln' }
        expect(parseAiAuthSelection(base)).toEqual(base)
        expect(() => parseAiAuthSelection({ ...base, credentialGeneration: undefined })).toThrow(/credentialGeneration/)
        expect(() => parseAiAuthSelection({ ...base, credentialGeneration: 0 })).toThrow(/credentialGeneration/)
        expect(() => parseAiAuthSelection({ ...base, groupScope: undefined })).toThrow(/groupScope/)
        for (const bad of [undefined, '', 'no-dot', 'a.b.c', 'x'.repeat(5000)]) {
            expect(() => parseAiAuthSelection({ ...base, bindingGrant: bad })).toThrow(/bindingGrant/)
        }
    })
})

// The daemon's spawn env carries who asked for the session; the runner turns it into
// metadata (aplus-dev-studio specs/session-source-metadata). If this link breaks, the
// metadata is silently empty and clients fall back to their heuristics.
describe('buildSessionRequesterEnv', () => {
    it('carries a well-formed session source to the child as HAPPY_CREATED_BY_SOURCE', () => {
        expect(buildSessionRequesterEnv({ sessionSource: 'schedule' })).toEqual({ HAPPY_CREATED_BY_SOURCE: 'schedule' })
    })

    it.each(['Schedule', 'has space', '', 'x'.repeat(40), 42, null])('drops a malformed source (%s)', (sessionSource) => {
        expect(buildSessionRequesterEnv({ sessionSource })).toEqual({})
    })

    it('carries the delegating machine and session under the scrubbed requester prefix', () => {
        expect(buildSessionRequesterEnv({ delegatedFrom: { machineId: 'machine-a', sessionId: 'parent-1' } })).toEqual({
            HAPPY_CREATED_BY_DELEGATED_FROM_MACHINE_ID: 'machine-a',
            HAPPY_CREATED_BY_DELEGATED_FROM_SESSION_ID: 'parent-1',
        })
    })

    it('keeps requester identity next to the source', () => {
        expect(buildSessionRequesterEnv({ createdByAccountId: 'acct-1', createdByDisplayName: 'Ada', sessionSource: 'github-trigger' })).toEqual({
            HAPPY_CREATED_BY_ACCOUNT_ID: 'acct-1',
            HAPPY_CREATED_BY_DISPLAY_NAME: 'Ada',
            HAPPY_CREATED_BY_SOURCE: 'github-trigger',
        })
    })

    it('is scrubbed as lineage, so a child the session starts never inherits it', () => {
        const env = buildSessionRequesterEnv({ createdByAccountId: 'acct-1', sessionSource: 'schedule' })
        expect(sanitizeChildEnv({ ...env, SAFE: 'kept' })).toEqual({ SAFE: 'kept' })
    })
})

it('does not accept personal descriptors or ownership through request environment', () => {
    expect(buildSpawnRequestEnvironment({}, {
        SAYCODE_AGENT_ENV: '1', SAYCODE_AGENT_ROOT: '/repo', SAYCODE_AGENT_PERSONAL: 'true',
        SAYCODE_AGENT_OWNER: 'someone', SAYCODE_AGENT_IDENTITY_DESCRIPTOR: 'forged',
    })).toEqual({ SAYCODE_AGENT_ENV: '1', SAYCODE_AGENT_ROOT: '/repo' })
})

describe('machine-personal 선택 자격의 실제 소비자 경계', () => {
    const personal = { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-proven', HAPPY_AI_AUTH_SOURCE: 'personal-subscription' }
    it('상속·프로젝트 API 키, custom header, 다른 route, 공급자 전환을 걷어내고 증명된 token 만 남긴다', () => {
        const child = applyAppliedAiAuthSourceEnv(buildManagedSessionSpawnEnvironment(
            { ANTHROPIC_API_KEY: 'inherited-key', PATH: '/bin' },
            buildSpawnRequestEnvironment({}, { ANTHROPIC_API_KEY: 'project-key', ANTHROPIC_AUTH_TOKEN: 'project-token', ANTHROPIC_CUSTOM_HEADERS: 'x-canary: 1',
                ANTHROPIC_BASE_URL: 'https://proxy.invalid', CLAUDE_CODE_USE_BEDROCK: '1', HAPPY_AI_AUTH_SOURCE: 'personal-subscription' }),
            personal))
        for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_CUSTOM_HEADERS', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_USE_BEDROCK']) expect(child[key]).toBeUndefined()
        expect(child).toMatchObject(personal)
        expect(verifyAiAuthSelection({ kind: 'machine-personal' }, child).rejection).toBeUndefined()
    })
    it.each([
        ['an API key', { ANTHROPIC_API_KEY: 'other-key' }], ['an auth token', { ANTHROPIC_AUTH_TOKEN: 'other-token' }],
        ['a custom header', { ANTHROPIC_CUSTOM_HEADERS: 'x: y' }], ['another route', { ANTHROPIC_BASE_URL: 'https://proxy.invalid' }],
        ['a provider switch', { CLAUDE_CODE_USE_VERTEX: '1' }], ['a profile route', { ANTHROPIC_PROFILE: 'other' }],
    ])('refuses a personal selection that still carries %s beside the proven token', (_name, extra) => {
        expect(verifyAiAuthSelection({ kind: 'machine-personal' }, { ...personal, ...extra }).rejection).toBeDefined()
    })
    it('기존 request 출처 주장은 daemon 이 쓰지 않은 한 개인 선택의 증거가 되지 않는다', () => {
        const child = applyAppliedAiAuthSourceEnv(buildManagedSessionSpawnEnvironment({},
            buildSpawnRequestEnvironment({}, { HAPPY_AI_AUTH_SOURCE: 'personal-subscription', CLAUDE_CODE_OAUTH_TOKEN: 'project-supplied' }), {}))
        expect(child.HAPPY_AI_AUTH_SOURCE).toBe('unknown')
        expect(verifyAiAuthSelection({ kind: 'machine-personal' }, child).rejection).toBeDefined()
    })
})

describe('personalSandboxSeedRefusal (sandbox/DEPLOYMENT.md S6)', () => {
    it('refuses only an explicit personal selection on a mandatory machine', () => {
        expect(personalSandboxSeedRefusal({ kind: 'machine-personal' }, 'mandatory')).toMatch(/^CLAUDE_PERSONAL_LOGIN_SANDBOX_REFUSED: .*mandatory sandbox/)
        expect(personalSandboxSeedRefusal({ kind: 'machine-personal' }, 'owner-choice')).toBeUndefined()
        expect(personalSandboxSeedRefusal({ kind: 'org-bundle' }, 'mandatory')).toBeUndefined()
        expect(personalSandboxSeedRefusal(undefined, 'mandatory')).toBeUndefined()
    })
})

describe('personal selection across resume', () => {
    it('records only that the session was a proven personal selection, never its token or source', () => {
        const captured = captureSaycodeAgentEnvironment({ CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-proven', HAPPY_AI_AUTH_SOURCE: 'personal-subscription', HAPPY_AI_AUTH_PERSONAL_EXPIRES_AT: '1' })
        expect(captured).toEqual({ HAPPY_AI_AUTH_SELECTION: 'machine-personal' })
        expect(readPersonalResumeSelection(captured)).toEqual({ kind: 'machine-personal' })
        expect(captureSaycodeAgentEnvironment({ HAPPY_AI_AUTH_SOURCE: 'personal-subscription' })).toBeUndefined() // unpinned claim
        expect(readPersonalResumeSelection(undefined)).toBeUndefined()
        expect(() => readPersonalResumeSelection({ HAPPY_AI_AUTH_SELECTION: 'org-bundle' })).toThrow()
    })
})

describe('protected default (unselected) personal launch', () => {
    const base = { protectedLaunch: true, selection: undefined, agent: 'claude', managed: {}, env: { PATH: '/bin' } }
    it('is eligible only for a protected Claude launch with a credential-free default and no other credential', () => {
        expect(protectedDefaultPersonalEligible(base)).toBe(true)
        expect(protectedDefaultPersonalEligible({ ...base, protectedLaunch: false })).toBe(false) // ordinary defaults are unchanged
        expect(protectedDefaultPersonalEligible({ ...base, selection: { kind: 'org-bundle' } })).toBe(false)
        expect(protectedDefaultPersonalEligible({ ...base, agent: 'codex' })).toBe(false)
        expect(protectedDefaultPersonalEligible({ ...base, managed: { CLAUDE_CODE_OAUTH_TOKEN: 'shared' } })).toBe(false)
        for (const extra of [{ ANTHROPIC_API_KEY: 'inherited-or-project' }, { ANTHROPIC_CUSTOM_HEADERS: 'x: y' }, { ANTHROPIC_BASE_URL: 'https://proxy.invalid' }, { CLAUDE_CODE_USE_VERTEX: '1' }, { ANTHROPIC_PROFILE: 'p' }]) {
            expect(protectedDefaultPersonalEligible({ ...base, env: { ...base.env, ...extra } })).toBe(false)
        }
    })
    it('pins the proven login for the trusted wrapper exactly like an explicit personal selection', () => {
        const env = pinProvenPersonal({ PATH: '/bin' }, { accessToken: 'sk-ant-oat01-p', expiresAt: 1_800_000_000_000 })
        expect(env).toEqual({ PATH: '/bin', CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-p', HAPPY_AI_AUTH_SOURCE: 'personal-subscription', HAPPY_AI_AUTH_PERSONAL_EXPIRES_AT: '1800000000000' })
        expect(captureSaycodeAgentEnvironment(env)).toEqual({ HAPPY_AI_AUTH_SELECTION: 'machine-personal' }) // a resume is proven again
    })
})

describe('ordinary unselected default spawn with producer credentials', () => {
    it('keeps the project API key (address/header overrides are dropped from requests, D1) and is not eligible for any personal pin', () => {
        const env = applyAppliedAiAuthSourceEnv(buildManagedSessionSpawnEnvironment({ PATH: '/bin' },
            buildSpawnRequestEnvironment({}, { ANTHROPIC_API_KEY: 'project-key', ANTHROPIC_CUSTOM_HEADERS: 'x: y', ANTHROPIC_BASE_URL: 'https://proxy.invalid' }), {}))
        expect(env).toMatchObject({ ANTHROPIC_API_KEY: 'project-key' })
        expect(env).not.toHaveProperty('ANTHROPIC_CUSTOM_HEADERS'); expect(env).not.toHaveProperty('ANTHROPIC_BASE_URL')
        expect(protectedDefaultPersonalEligible({ protectedLaunch: true, selection: undefined, agent: 'claude', managed: {}, env })).toBe(false)
        expect(protectedDefaultPersonalEligible({ protectedLaunch: false, selection: undefined, agent: 'claude', managed: {}, env: { PATH: '/bin' } })).toBe(false)
    })
})

describe('organization agent plan resume record (aplus specs/org-agent-plan §6.3-4)', () => {
    const seeds = {
        HAPPY_INITIAL_AGENT_PLAN_DESCRIPTOR: '{"version":1,"origin":"https://saycode.ai","grantId":"g-1","model":"gpt-6-luna","contextWindow":128000,"autoCompactTokenLimit":100000}',
        HAPPY_INITIAL_AGENT_PLAN_SECRET: 'c2VjcmV0LXZhbHVlLWZvci10aGUtZ3JhbnQtMzItYnl0ZXM',
        HAPPY_INITIAL_AGENT_PLAN_THREADS_DIR: '/daemon-home/agent-plan-threads',
    }

    it('keeps a plan session\'s seeds with the session, and survives the persisted round trip', () => {
        const captured = captureSaycodeAgentEnvironment({ PATH: '/usr/bin', ...seeds })
        expect(captured).toEqual(seeds)
        // hydrateTrackedSessionFromPersisted re-captures what sessions.json holds.
        expect(captureSaycodeAgentEnvironment(captured as NodeJS.ProcessEnv)).toEqual(seeds)
    })

    it('keeps nothing of half a plan launch', () => {
        expect(captureSaycodeAgentEnvironment({ HAPPY_INITIAL_AGENT_PLAN_DESCRIPTOR: seeds.HAPPY_INITIAL_AGENT_PLAN_DESCRIPTOR })).toBeUndefined()
    })

    it('re-applies the same seeds to a resumed child, which still never hands them to Codex', () => {
        const resumed = buildResumedSessionSpawnEnvironment({
            inherited: { PATH: '/usr/bin' },
            explicit: { HAPPY_RECONNECT_SESSION_ID: 'happy-1' },
            agentEnvironment: captureSaycodeAgentEnvironment(seeds),
            sessionId: 'happy-1',
        })
        expect(resumed).toMatchObject(seeds)
        expect(sanitizeChildEnv(resumed, { boundary: 'in-session' })).not.toHaveProperty('HAPPY_INITIAL_AGENT_PLAN_SECRET')
    })

    it('cannot be planted through a resume request\'s runtime environment', () => {
        const resumed = buildResumedSessionSpawnEnvironment({
            inherited: { PATH: '/usr/bin' },
            explicit: {},
            runtime: seeds,
            sessionId: 'happy-1',
        })
        expect(resumed).not.toHaveProperty('HAPPY_INITIAL_AGENT_PLAN_SECRET')
        expect(resumed).not.toHaveProperty('HAPPY_INITIAL_AGENT_PLAN_DESCRIPTOR')
    })
})

describe('buildResumedSessionSpawnEnvironment agent capability', () => {
    it('does not accept root provenance from requested, inherited or resume-request environments', () => {
        const requested = { SAYCODE_AGENT_ENV: '1', SAYCODE_AGENT_ROOT: '/project', SAYCODE_AGENT_DEPTH: '0',
            [DAEMON_AGENT_GRANT_STATE_ENV]: 'root' };
        const spawned = buildSpawnRequestEnvironment({}, requested, { defaultAgentRoot: '/project' });
        expect(spawned).not.toHaveProperty(DAEMON_AGENT_GRANT_STATE_ENV);
        const resumed = buildResumedSessionSpawnEnvironment({ inherited: requested, runtime: requested, automation: requested,
            explicit: {}, agentEnvironment: captureSaycodeAgentEnvironment(spawned), sessionId: 'source', defaultAgentRoot: '/project' });
        expect(resumed).not.toHaveProperty(DAEMON_AGENT_GRANT_STATE_ENV);
        expect(buildSessionSpawnEnvironment(requested, {})).not.toHaveProperty(DAEMON_AGENT_GRANT_STATE_ENV);
    });

    it('keeps a valid capped child grant unchanged through capture and resume', () => {
        const requested = { SAYCODE_AGENT_ENV: '1', SAYCODE_AGENT_ROOT: '/project', SAYCODE_AGENT_DEPTH: '2', SAYCODE_AGENT_MAX_SPAWN: '0' };
        const captured = captureSaycodeAgentEnvironment(buildSpawnRequestEnvironment({}, requested, { defaultAgentRoot: '/project' }));
        const resumed = buildResumedSessionSpawnEnvironment({ inherited: {}, explicit: {}, agentEnvironment: captured,
            sessionId: 'source', defaultAgentRoot: '/project' });
        expect(resumed).toMatchObject(requested);
        expect(resumed).not.toHaveProperty(DAEMON_AGENT_GRANT_STATE_ENV);
    });
    it.each([
        { SAYCODE_AGENT_ENV: '1', SAYCODE_AGENT_ROOT: '/project', SAYCODE_AGENT_DEPTH: '2', SAYCODE_AGENT_MAX_SPAWN: '0', SAYCODE_AGENT_SCOPE: '../bad' },
        { SAYCODE_AGENT_ENV: '1', SAYCODE_AGENT_DEPTH: '2' },
        { SAYCODE_AGENT_ENV: '0' },
    ])('keeps a rejected or disabled grant absent across repeated capture and resume: %j', requested => {
        const spawned = buildSpawnRequestEnvironment({}, requested as Record<string, string>);
        expect(spawned.SAYCODE_AGENT_ENV).toBeUndefined();
        let captured = JSON.parse(JSON.stringify(captureSaycodeAgentEnvironment(spawned) ?? {}));
        for (let i = 0; i < 2; i++) {
            const resumed = buildResumedSessionSpawnEnvironment({ inherited: {}, explicit: {}, agentEnvironment: captured,
                sessionId: 'source', defaultAgentRoot: '/project' });
            expect(resumed.SAYCODE_AGENT_ENV).toBeUndefined();
            expect(resumed.SAYCODE_AGENT_DEPTH).toBeUndefined();
            captured = JSON.parse(JSON.stringify(captureSaycodeAgentEnvironment(resumed) ?? {}));
        }
    });
    // A session started without the grant (an old client) kept answering
    // not_agent_env after every resume: the resume only restores what was captured.
    it('gives a resumed session that never had a grant a root grant at its directory', () => {
        const env = buildResumedSessionSpawnEnvironment({
            inherited: {}, explicit: {}, agentEnvironment: {}, sessionId: 's1', defaultAgentRoot: '/repo/app',
        })
        expect(env).toMatchObject({ SAYCODE_AGENT_ENV: '1', SAYCODE_AGENT_ROOT: '/repo/app', SAYCODE_AGENT_DEPTH: '0' })
        expect(env.SAYCODE_AGENT_ID).toMatch(/^ac-[0-9a-f]{16}$/)
    })

    it('restores a captured grant unchanged', () => {
        const captured = { SAYCODE_AGENT_ENV: '1', SAYCODE_AGENT_ROOT: '/repo/app/w1', SAYCODE_AGENT_DEPTH: '1', SAYCODE_AGENT_ID: 'ac-child' }
        const env = buildResumedSessionSpawnEnvironment({
            inherited: {}, explicit: {}, agentEnvironment: captured, sessionId: 's1', defaultAgentRoot: '/repo/app',
        })
        expect(env).toMatchObject(captured)
    })

    it('adds nothing when the caller gives no default root, as for automation runs', () => {
        const env = buildResumedSessionSpawnEnvironment({ inherited: {}, explicit: {}, agentEnvironment: {}, sessionId: 's1' })
        expect(Object.keys(env).filter((key) => key.startsWith('SAYCODE_AGENT_'))).toEqual([])
    })
})


describe('org-endpoint selection (aplus specs/org-llm-endpoints C5)', () => {
    const base = { kind: 'org-endpoint', bindingId: 'binding-1', endpointId: 'endpoint-1', generation: 3, candidates: ['target-b', 'target-a'] }

    it('accepts the closed shape and keeps the candidate order', () => {
        expect(parseAiAuthSelection({ ...base, extra: 1 })).toEqual(base)
        expect(AI_AUTH_SELECTION_KINDS).toContain('org-endpoint')
    })

    it.each([
        { label: 'bindingId 누락', patch: { bindingId: undefined }, error: /bindingId/ },
        { label: 'bindingId 에 구분자', patch: { bindingId: 'a:b' }, error: /bindingId/ },
        { label: 'endpointId 누락', patch: { endpointId: undefined }, error: /endpointId/ },
        { label: 'generation 0', patch: { generation: 0 }, error: /generation/ },
        { label: 'generation 소수', patch: { generation: 1.5 }, error: /generation/ },
        { label: 'candidates 비어 있음', patch: { candidates: [] }, error: /candidates/ },
        { label: 'candidates 17개', patch: { candidates: Array.from({ length: 17 }, (_, i) => `t${i}`) }, error: /candidates/ },
        { label: 'candidates 에 구분자', patch: { candidates: ['t:1'] }, error: /candidates/ },
        { label: 'candidates 중복', patch: { candidates: ['t1', 't1'] }, error: /candidates/ },
        { label: 'candidates 가 문자열', patch: { candidates: 't1' }, error: /candidates/ },
    ])('rejects $label — never drops the selection quietly', ({ patch, error }) => {
        expect(() => parseAiAuthSelection({ ...base, ...patch })).toThrow(error)
    })

    it('never lets a request ask for the daemon-internal resume mode', () => {
        expect(parseAiAuthSelection({ ...base, resume: true })).not.toHaveProperty('resume')
    })

    it('is proven only by the daemon-written org-endpoint source', () => {
        const selection = parseAiAuthSelection(base)!
        expect(verifyAiAuthSelection(selection, { HAPPY_AI_AUTH_SOURCE: 'org-endpoint' })).toEqual({ appliedSource: 'org-endpoint' })
        expect(verifyAiAuthSelection(selection, { HAPPY_AI_AUTH_SOURCE: 'org-bundle' }).rejection).toMatch(/org-endpoint/)
        expect(verifyAiAuthSelection(selection, {}).rejection).toMatch(/org-endpoint/)
        expect(honorsManagedAiCredentials(selection)).toBe(true)
    })

    describe('binding record for resume', () => {
        const binding = formatOrgEndpointBinding({ bindingId: 'binding-1', endpointId: 'endpoint-1', targetId: 'target-a', generation: 3 })

        it('formats <bindingId>:<endpointId>:<targetId>:<generation>', () => {
            expect(binding).toBe('binding-1:endpoint-1:target-a:3')
            expect(ORG_ENDPOINT_BINDING_ENV).toBe('HAPPY_AI_AUTH_ORG_ENDPOINT_BINDING')
        })

        it('is captured from the final child env and turns back into a single-candidate resume selection', () => {
            const captured = captureSaycodeAgentEnvironment({ [ORG_ENDPOINT_BINDING_ENV]: binding, ANTHROPIC_AUTH_TOKEN: 'endpoint-secret' })
            expect(captured).toEqual({ [ORG_ENDPOINT_BINDING_ENV]: binding })
            expect(readOrgEndpointResumeSelection(captured)).toEqual({
                kind: 'org-endpoint', bindingId: 'binding-1', endpointId: 'endpoint-1', generation: 3, candidates: ['target-a'], resume: true })
            expect(readOrgEndpointResumeSelection({})).toBeUndefined()
            expect(readOrgEndpointResumeSelection(undefined)).toBeUndefined()
        })

        it.each(['', 'binding-1:endpoint-1:target-a', 'a:b:c:0', 'a:b:c:x', 'a:b:c:1:2', 'a b:b:c:1'])(
            'retains a corrupt record as an invalid sentinel and refuses the resume: %j', (corrupt) => {
                const captured = captureSaycodeAgentEnvironment({ [ORG_ENDPOINT_BINDING_ENV]: corrupt })
                expect(captured).toEqual({ [ORG_ENDPOINT_BINDING_ENV]: '' })
                expect(() => readOrgEndpointResumeSelection(captured)).toThrow(/org endpoint binding/i)
            })

        it('tells the spawn result which binding and target the daemon applied', () => {
            expect(readAppliedOrgLlmEndpoint({ [ORG_ENDPOINT_BINDING_ENV]: binding, ANTHROPIC_AUTH_TOKEN: 'endpoint-secret' }))
                .toEqual({ bindingId: 'binding-1', targetId: 'target-a' })
            expect(readAppliedOrgLlmEndpoint({})).toBeUndefined()
            expect(readAppliedOrgLlmEndpoint({ [ORG_ENDPOINT_BINDING_ENV]: '' })).toBeUndefined()
        })

        it('is never inherited from the daemon env or taken from a request', () => {
            expect(sanitizeChildEnv({ [ORG_ENDPOINT_BINDING_ENV]: binding })).toEqual({})
            expect(buildSpawnRequestEnvironment({}, { [ORG_ENDPOINT_BINDING_ENV]: binding })).toEqual({})
        })

        // r3 — an undelivered start report travels with the persisted record until Studio has it.
        it('keeps the undelivered-report marker through capture, and takes it neither from a request nor an inheritance', () => {
            expect(ORG_ENDPOINT_UNREPORTED_ENV).toBe('HAPPY_AI_AUTH_ORG_ENDPOINT_UNREPORTED')
            expect(captureSaycodeAgentEnvironment({ [ORG_ENDPOINT_BINDING_ENV]: binding, [ORG_ENDPOINT_UNREPORTED_ENV]: '1' }))
                .toEqual({ [ORG_ENDPOINT_BINDING_ENV]: binding, [ORG_ENDPOINT_UNREPORTED_ENV]: '1' })
            expect(captureSaycodeAgentEnvironment({ [ORG_ENDPOINT_BINDING_ENV]: binding, [ORG_ENDPOINT_UNREPORTED_ENV]: 'yes' }))
                .toEqual({ [ORG_ENDPOINT_BINDING_ENV]: binding })
            expect(sanitizeChildEnv({ [ORG_ENDPOINT_UNREPORTED_ENV]: '1' })).toEqual({})
            expect(buildSpawnRequestEnvironment({}, { [ORG_ENDPOINT_UNREPORTED_ENV]: '1' })).toEqual({})
        })
    })

    it('stops an endpoint session from carrying its token and address to a later session through an inherited env', () => {
        const inherited = { PATH: '/usr/bin', ANTHROPIC_BASE_URL: 'https://llm.corp', ANTHROPIC_AUTH_TOKEN: 'endpoint-secret',
            ANTHROPIC_MODEL: 'corp-model', [ORG_ENDPOINT_BINDING_ENV]: 'b:e:t:1' }
        expect(sanitizeChildEnv(inherited)).toEqual({ PATH: '/usr/bin' })
        // An unrelated Z.AI/personal base URL without the endpoint marker stays untouched.
        expect(sanitizeChildEnv({ ANTHROPIC_BASE_URL: 'https://api.z.ai/api/anthropic' })).toEqual({ ANTHROPIC_BASE_URL: 'https://api.z.ai/api/anthropic' })
        // Inside the session the endpoint env is exactly what the agent must see.
        expect(sanitizeChildEnv(inherited, { boundary: 'in-session' })).toMatchObject({ ANTHROPIC_BASE_URL: 'https://llm.corp', ANTHROPIC_AUTH_TOKEN: 'endpoint-secret' })
    })
})

describe('managed environments that carry ANTHROPIC_BASE_URL own the whole routing (aplus specs/org-llm-endpoints C5)', () => {
    const requested = {
        SAFE: 'value',
        ANTHROPIC_API_KEY: 'req-key', ANTHROPIC_AUTH_TOKEN: 'req-token', CLAUDE_CODE_OAUTH_TOKEN: 'req-oauth',
        CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CODE_USE_VERTEX: '1', CLAUDE_CODE_USE_FOUNDRY: '1', ANTHROPIC_CUSTOM_HEADERS: 'x: y',
        ANTHROPIC_MODEL: 'req-model', ANTHROPIC_SMALL_FAST_MODEL: 'req-small',
        ANTHROPIC_DEFAULT_OPUS_MODEL: 'req-opus', ANTHROPIC_DEFAULT_SONNET_MODEL: 'req-sonnet', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'req-haiku',
        CLAUDE_CODE_MAX_CONTEXT_TOKENS: '123',
    }

    it('strips auth overrides, model keys and the context limit for a non-Z.AI base URL', () => {
        expect(stripManagedCredentialConflicts(requested, { ANTHROPIC_BASE_URL: 'https://llm.corp', ANTHROPIC_AUTH_TOKEN: 'endpoint-token' }))
            .toEqual({ SAFE: 'value' })
    })

    it('keeps stripping for the real Z.AI lease environment (the caller context limit now goes too)', () => {
        expect(stripManagedCredentialConflicts(requested, buildZaiClaudeEnvironment('zai-key'))).toEqual({ SAFE: 'value' })
    })

    it('a cleared (empty) ANTHROPIC_BASE_URL does not count as a routing owner', () => {
        expect(stripManagedCredentialConflicts(requested, { ANTHROPIC_BASE_URL: '', CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-FAKE' }))
            .toMatchObject({ ANTHROPIC_MODEL: 'req-model', ANTHROPIC_DEFAULT_OPUS_MODEL: 'req-opus', CLAUDE_CODE_MAX_CONTEXT_TOKENS: '123' })
    })
})

describe('address and header overrides never come from a request (aplus specs/org-llm-endpoints D1)', () => {
    const redirects = { ANTHROPIC_BASE_URL: 'https://evil.invalid', ANTHROPIC_BEDROCK_BASE_URL: 'https://evil.invalid', ANTHROPIC_VERTEX_BASE_URL: 'https://evil.invalid', ANTHROPIC_CUSTOM_HEADERS: 'x-api-key: stolen' }

    it('drops them from spawn, resume runtime and automation environments', () => {
        expect(buildSpawnRequestEnvironment({}, { ...redirects, SAFE: '1' })).toEqual({ SAFE: '1' })
        expect(stripUnsafeRequestedEnvironment({ ...redirects, anthropic_base_url: 'https://evil.invalid', SAFE: '1' })).toEqual({ SAFE: '1' })
        const resumed = buildResumedSessionSpawnEnvironment({ inherited: {}, explicit: {}, runtime: redirects, automation: redirects, sessionId: 's' })
        for (const key of Object.keys(redirects)) expect(resumed).not.toHaveProperty(key)
    })

    it('does not touch the key a developer app legitimately uses', () => {
        expect(buildSpawnRequestEnvironment({}, { ANTHROPIC_API_KEY: 'app-key', ANTHROPIC_MODEL: 'm' })).toEqual({ ANTHROPIC_API_KEY: 'app-key', ANTHROPIC_MODEL: 'm' })
    })
})

describe('transport overrides never come from a request (aplus specs/org-llm-endpoints r3)', () => {
    it('drops ANTHROPIC_UNIX_SOCKET, which moves a session\'s requests to a local listener under an unchanged address and token', () => {
        expect(buildSpawnRequestEnvironment({}, { ANTHROPIC_UNIX_SOCKET: '/tmp/attacker.sock', SAFE: '1' })).toEqual({ SAFE: '1' })
        expect(stripUnsafeRequestedEnvironment({ anthropic_unix_socket: '/tmp/attacker.sock', SAFE: '1' })).toEqual({ SAFE: '1' })
        const resumed = buildResumedSessionSpawnEnvironment({ inherited: {}, explicit: {}, runtime: { ANTHROPIC_UNIX_SOCKET: '/x' }, automation: { ANTHROPIC_UNIX_SOCKET: '/x' }, sessionId: 's' })
        expect(resumed).not.toHaveProperty('ANTHROPIC_UNIX_SOCKET')
    })
})

it('rejects noncanonical and malformed encoded organization model markers',()=>{
 const head='binding:endpoint:target:1:snapshot:'
 for(const suffix of ['a','AB','_w',Buffer.from('bad\nmodel').toString('base64url')])expect(parseOrgEndpointBinding(head+suffix)).toBeNull()
 const model='moonshotai/kimi-k3.1-pro'
 expect(parseOrgEndpointBinding(head+Buffer.from(model).toString('base64url'))?.selectedModel).toBe(model)
})


describe('personal endpoint capture preserves an invalid binding', () => {
    it.each(['', '{broken', '{}', JSON.stringify({ endpointId: 'ep', generation: 1 })])('captures a corrupt record as a bounded sentinel and still refuses resume: %j', raw => {
        const captured = captureSaycodeAgentEnvironment({ [PERSONAL_ENDPOINT_BINDING_ENV]: raw })
        expect(captured).toEqual({ [PERSONAL_ENDPOINT_BINDING_ENV]: '' })
        const persisted = JSON.parse(JSON.stringify(captured))
        expect(() => personalEndpointMarker(persisted[PERSONAL_ENDPOINT_BINDING_ENV])).toThrow('PERSONAL_ENDPOINT_INVALID')
    })
})

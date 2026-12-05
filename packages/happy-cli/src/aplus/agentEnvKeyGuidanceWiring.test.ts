/**
 * aplus-dev-studio specs/agent-harness-f1-cli-env-key-report R2·R5: each runner judges the env keys against the
 * environment it gives its agent and hands the facts to every prompt it builds. The runners are long closures,
 * so — like src/daemon/spawnCallerGrantOrder.test.ts — this pins the wiring in the source.
 */
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const source = (path: string) => readFile(fileURLToPath(new URL(path, import.meta.url)), 'utf8')
const count = (text: string, pattern: RegExp) => text.match(new RegExp(pattern.source, 'g'))?.length ?? 0

describe('runners hand the env key facts to the agent', () => {
    it('Claude: judges against what query() passes on, narrowed by the process sandbox when there is one', async () => {
        const remote = await source('../claude/claudeRemote.ts')
        expect(remote).toMatch(/const envKeyGuidance = buildAgentEnvKeyGuidance\(\{\s*report: readEnvKeyReport\(process\.env\),\s*agentEnv: processSandbox \? filterClaudeProcessEnv\(inSessionEnv\) : inSessionEnv,\s*sandboxed: Boolean\(processSandbox\),/)
        expect(remote).toMatch(/const inSessionEnv = sanitizeChildEnv\(process\.env, \{ boundary: 'in-session' \}\)/)
        expect(remote).toMatch(/buildClaudeSystemPromptOptions\(\{[\s\S]*?connectorGuidance,\s*envKeyGuidance,/)
    })

    it('Codex: every developer instructions build carries them, so a resumed thread gets the new process\'s facts', async () => {
        const run = await source('../codex/runCodex.ts')
        expect(run).toMatch(/const envKeyGuidance = buildAgentEnvKeyGuidance\(\{\s*report: readEnvKeyReport\(process\.env\),\s*agentEnv: sanitizeChildEnv\(process\.env, \{ boundary: 'in-session' \}\),\s*sandboxed: false,/)
        expect(count(run, /buildCodexDeveloperInstructions\(\{/)).toBe(2)
        expect(count(run, /buildCodexDeveloperInstructions\(\{\s*connectorGuidance: buildConnectorGuidance\([^)]*\),\s*envKeyGuidance,/)).toBe(2)
    })

    it('Gemini: the turn prompt of a new backend session carries them', async () => {
        const run = await source('../gemini/runGemini.ts')
        expect(run).toMatch(/const envKeyGuidance = buildAgentEnvKeyGuidance\(\{\s*report: readEnvKeyReport\(process\.env\),\s*agentEnv: sanitizeChildEnv\(process\.env, \{ boundary: 'in-session' \}\),\s*sandboxed: false,/)
        expect(run).toMatch(/buildGeminiTurnPrompt\(\{\s*userText: message\.message,\s*appendSystemPrompt: message\.mode\.appendSystemPrompt,\s*envKeyGuidance,/)
    })
})

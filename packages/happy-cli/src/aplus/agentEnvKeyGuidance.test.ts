import { describe, expect, it } from 'vitest'
import { buildAgentEnvKeyGuidance } from './agentEnvKeyGuidance'
import type { EnvKeyReport } from './envKeyReport'

const report = (overrides: Partial<EnvKeyReport> = {}): EnvKeyReport =>
    ({ passed: [], dropped: [], truncated: false, origin: 'spawn', ...overrides })

describe('buildAgentEnvKeyGuidance', () => {
    it('says which passed keys the agent has, which are empty and which did not reach it, without values', () => {
        const guidance = buildAgentEnvKeyGuidance({
            report: report({ passed: ['API_KEY', 'EMPTY_ONE', 'GONE'], dropped: [{ key: 'LD_PRELOAD', reason: 'unsafe' }, { key: 'OTHER', reason: 'filtered' }] }),
            agentEnv: { API_KEY: 'sk-live-value', EMPTY_ONE: '' },
            sandboxed: false,
        })!
        expect(guidance).toContain('- Set: `API_KEY`')
        expect(guidance).toContain('- Set but empty: `EMPTY_ONE`')
        expect(guidance).toContain('`GONE` (not passed to this process)')
        expect(guidance).toContain('`LD_PRELOAD` (Saycode never passes this name)')
        expect(guidance).toContain('`OTHER` (not passed to this process)')
        expect(guidance).toContain('.env')
        expect(guidance).toContain("which variables this session's request asked for")
        expect(guidance).not.toContain('sk-live-value')
    })

    it('blames the sandbox for passed keys a sandboxed agent does not get', () => {
        const guidance = buildAgentEnvKeyGuidance({ report: report({ passed: ['API_KEY'] }), agentEnv: {}, sandboxed: true })!
        expect(guidance).toContain('`API_KEY` (this sandboxed session gets no project variables)')
        expect(guidance).not.toContain('- Set:')
    })

    it('says a dropped name the agent has anyway holds a value from Saycode or the machine, not the requested one', () => {
        // The machine's LD_LIBRARY_PATH, or the model Saycode's managed credentials set over the requested one.
        const guidance = buildAgentEnvKeyGuidance({
            report: report({ dropped: [{ key: 'LD_LIBRARY_PATH', reason: 'unsafe' }, { key: 'ANTHROPIC_MODEL', reason: 'filtered' }] }),
            agentEnv: { LD_LIBRARY_PATH: '/usr/lib', ANTHROPIC_MODEL: 'managed-model' },
            sandboxed: false,
        })!
        expect(guidance).not.toContain('- Set:')
        expect(guidance).toContain('- Set, but not to the requested value (Saycode or this machine sets it): `ANTHROPIC_MODEL`, `LD_LIBRARY_PATH`')
        expect(guidance).not.toContain('Not in this process')
        expect(guidance).not.toContain('managed-model')
    })

    it('tells a resumed process that received no project variables so', () => {
        const guidance = buildAgentEnvKeyGuidance({ report: report({ origin: 'resume' }), agentEnv: {}, sandboxed: false })!
        expect(guidance).toContain('No project environment variables were passed to this resumed process')
    })

    it('says nothing for a new session that asked for no keys, or when no report came (an older daemon)', () => {
        expect(buildAgentEnvKeyGuidance({ report: report(), agentEnv: {}, sandboxed: false })).toBeUndefined()
        expect(buildAgentEnvKeyGuidance({ report: null, agentEnv: { A: 'v' }, sandboxed: false })).toBeUndefined()
    })

    it('notes that the list is cut short', () => {
        expect(buildAgentEnvKeyGuidance({ report: report({ passed: ['A'], truncated: true }), agentEnv: { A: 'v' }, sandboxed: false }))
            .toContain('More project variables were requested than are listed here')
    })
})

import { describe, expect, it } from 'vitest'
import { buildEnvKeyReport, encodeEnvKeyReport, ENV_KEY_REPORT_ENV, readEnvKeyReport } from './envKeyReport'
import { sanitizeChildEnv } from '@/utils/childEnv'

const isUnsafe = (key: string) => key === 'NODE_OPTIONS' || key.startsWith('LD_')

describe('buildEnvKeyReport', () => {
    it('lists the project keys the request asked for and which of them the daemon dropped, by name only', () => {
        const report = buildEnvKeyReport({
            requested: { API_KEY: 'secret-1', DB_URL: 'secret-2', NODE_OPTIONS: '--require x', APLUS_INTERNAL_NAME: 'n' },
            forwarded: { API_KEY: 'secret-1', DB_URL: 'secret-2', APLUS_INTERNAL_NAME: 'n' },
            isUnsafe,
        })
        expect(report).toEqual({
            passed: ['API_KEY', 'APLUS_INTERNAL_NAME', 'DB_URL'],
            dropped: [{ key: 'NODE_OPTIONS', reason: 'unsafe' }],
            truncated: false,
        })
        expect(encodeEnvKeyReport(report)).not.toMatch(/secret|--require/)
    })

    it('counts an unsafe name as dropped even when the forwarded environment has one of its own', () => {
        // A resume forwards the daemon's inherited environment too: its LD_LIBRARY_PATH is not the project's.
        expect(buildEnvKeyReport({ requested: { LD_LIBRARY_PATH: '/p' }, forwarded: { LD_LIBRARY_PATH: '/daemon' }, isUnsafe }))
            .toEqual({ passed: [], dropped: [{ key: 'LD_LIBRARY_PATH', reason: 'unsafe' }], truncated: false })
    })

    it('names a key the daemon dropped for another reason as filtered', () => {
        expect(buildEnvKeyReport({ requested: { CODE_KEY: 'v' }, forwarded: {}, isUnsafe }).dropped)
            .toEqual([{ key: 'CODE_KEY', reason: 'filtered' }])
    })

    it('leaves out Saycode protocol keys, which are not project variables', () => {
        const report = buildEnvKeyReport({
            requested: { HAPPY_PROJECT_SANDBOX_CONFIG: '{}', SAYCODE_AGENT_ENV: '1', saycode_agent_root: '/r', APLUS_SESSION_ID: 's', CODEX_THREAD_ID: 't', PROJECT: 'p' },
            forwarded: { HAPPY_PROJECT_SANDBOX_CONFIG: '{}', SAYCODE_AGENT_ENV: '1', PROJECT: 'p' },
            isUnsafe,
        })
        expect(report).toEqual({ passed: ['PROJECT'], dropped: [], truncated: false })
    })

    it('reports nothing for names a shell cannot use, so the report never carries a ${ reference', () => {
        // The daemon expands ${VAR} in every value it passes and refuses a spawn with one left unresolved.
        const report = buildEnvKeyReport({ requested: { 'A${B}': 'v', 'has space': 'v', '1ST': 'v', OK: 'v' }, forwarded: { OK: 'v' }, isUnsafe })
        expect(report).toEqual({ passed: ['OK'], dropped: [], truncated: false })
        expect(encodeEnvKeyReport(report)).not.toContain('${')
    })

    it('reports an empty request as an empty report, not as no report', () => {
        // A resume or checkpoint restart that carried no project keys: the runner must say so, not fall back.
        expect(buildEnvKeyReport({ requested: undefined, forwarded: {}, isUnsafe })).toEqual({ passed: [], dropped: [], truncated: false })
    })

    it('caps the number of names and says it did', () => {
        const requested = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`K${String(i).padStart(3, '0')}`, 'v']))
        const report = buildEnvKeyReport({ requested, forwarded: requested, isUnsafe })
        expect(report.passed).toHaveLength(256)
        expect(report.truncated).toBe(true)
    })
})

describe('readEnvKeyReport', () => {
    it('reads back what the daemon encoded', () => {
        const report = { passed: ['A'], dropped: [{ key: 'LD_PRELOAD', reason: 'unsafe' as const }], truncated: false }
        expect(readEnvKeyReport({ [ENV_KEY_REPORT_ENV]: encodeEnvKeyReport(report) })).toEqual(report)
    })

    it.each([
        ['absent (an older daemon)', undefined],
        ['not JSON', '{'],
        ['another version', JSON.stringify({ v: 2, passed: [], dropped: [] })],
        ['a bad name', JSON.stringify({ v: 1, passed: ['A${B}'], dropped: [] })],
        ['a bad reason', JSON.stringify({ v: 1, passed: [], dropped: [{ key: 'A', reason: 'other' }] })],
    ])('returns null when the report is %s', (_, value) => {
        expect(readEnvKeyReport(value === undefined ? {} : { [ENV_KEY_REPORT_ENV]: value })).toBeNull()
    })
})

describe('the report variable', () => {
    it('stays with the runner: neither the agent nor another session inherits it', () => {
        const env = { [ENV_KEY_REPORT_ENV]: encodeEnvKeyReport({ passed: ['A'], dropped: [], truncated: false }), A: 'v' }
        expect(sanitizeChildEnv(env, { boundary: 'in-session' })).toEqual({ A: 'v' })
        expect(sanitizeChildEnv(env)).toEqual({ A: 'v' })
    })
})

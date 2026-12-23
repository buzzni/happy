import { describe, expect, it } from 'vitest'
import { createChatAttachmentExecutions } from './chatAttachmentExecutions'
import type { TrackedSession } from './types'

function child(overrides: Partial<TrackedSession> = {}): TrackedSession {
    return { pid: 101, happySessionId: 'session-1', startedBy: 'daemon', sharedSetupTokenAccount: 'fixture-account-1', ...overrides }
}

function fixture() {
    const original = child()
    let sessions = [original]
    let alive = true
    let revision = 'credential-1'
    const authority = createChatAttachmentExecutions({
        children: () => sessions,
        isAlive: () => alive,
        credentialRevision: () => revision,
    })
    return {
        authority, original,
        replace: (next: TrackedSession[]) => { sessions = next },
        end: () => { alive = false },
        changeCredential: (next: string) => { revision = next },
    }
}

describe('chat attachment execution evidence', () => {
    it('reports the actual launch source for one live process without exposing its account or path', () => {
        const { authority, original } = fixture()
        original.directory = 'C:/Users/한글 & QA/workspace'
        authority.record('session-1', 'claude', 'personal-subscription')
        const evidence = authority.read('session-1')
        expect(evidence).toEqual({
            version: 1, sessionId: 'session-1', executionId: expect.any(String),
            agent: 'claude', appliedAiAuthSource: 'personal-subscription',
        })
        expect(authority.read('session-1')).toEqual(evidence)
        expect(authority.read('other-session')).toBeNull()
    })

    it('retires evidence on a credential change even if the previous credential is restored', () => {
        const { authority, changeCredential } = fixture()
        authority.record('session-1', 'codex', 'platform-gateway')
        changeCredential('credential-2')
        expect(authority.read('session-1')).toBeNull()
        changeCredential('credential-1')
        expect(authority.read('session-1')).toBeNull()
    })

    it('does not associate evidence with a detached or replacement PID or an unknown source', () => {
        const { authority, original, replace, end } = fixture()
        authority.record('session-1', 'codex', 'unknown')
        expect(authority.read('session-1')).toBeNull()
        authority.record('session-1', 'codex', 'org-bundle')
        const first = authority.read('session-1')
        expect(first).not.toBeNull()
        replace([original, child({ pid: 202 })])
        expect(authority.read('session-1')).toBeNull()
        replace([child()])
        expect(authority.read('session-1')).toBeNull()
        authority.record('session-1', 'codex', 'org-bundle')
        expect(authority.read('session-1')?.executionId).not.toBe(first?.executionId)
        end()
        expect(authority.read('session-1')).toBeNull()
    })

    it('does not accept adopted processes or use an execution after explicit account revocation', () => {
        const { authority, original, replace } = fixture()
        replace([child({ startedBy: 'persisted' })])
        authority.record('session-1', 'claude', 'personal-subscription')
        expect(authority.read('session-1')).toBeNull()
        replace([original])
        authority.record('session-1', 'claude', 'personal-subscription')
        expect(authority.read('session-1')).not.toBeNull()
        authority.revoke(original)
        expect(authority.read('session-1')).toBeNull()
    })
})

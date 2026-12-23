import { randomUUID } from 'node:crypto'
import type { AiAuthSource } from '@/usage/aiAuthSource'
import type { TrackedSession } from './types'

export type ChatAttachmentExecution = Readonly<{
    version: 1
    sessionId: string
    executionId: string
    agent: 'claude' | 'codex'
    appliedAiAuthSource: Exclude<AiAuthSource, 'unknown'>
}>

/** In-memory evidence for this daemon's child, never reconstructed from a saved session. */
export function createChatAttachmentExecutions(deps: {
    children: () => Iterable<TrackedSession>
    isAlive: (session: TrackedSession) => boolean
    credentialRevision: (session: TrackedSession) => string
}) {
    const records = new WeakMap<TrackedSession, { evidence: ChatAttachmentExecution; revision: string } | null>()
    const revoke = (session: TrackedSession) => { records.set(session, null) }

    function liveChild(sessionId: string): TrackedSession | null {
        const children = [...deps.children()].filter(session => session.happySessionId === sessionId)
        const child = children[0]
        if (children.length === 1 && child.startedBy === 'daemon' && deps.isAlive(child)) return child
        for (const session of children) revoke(session)
        return null
    }

    return {
        record(sessionId: string, agent: string, appliedAiAuthSource: AiAuthSource | undefined) {
            if ((agent !== 'claude' && agent !== 'codex') || !appliedAiAuthSource || appliedAiAuthSource === 'unknown') return
            const session = liveChild(sessionId)
            if (!session || records.has(session)) return
            records.set(session, {
                evidence: { version: 1, sessionId, executionId: randomUUID(), agent, appliedAiAuthSource },
                revision: deps.credentialRevision(session),
            })
        },
        read(sessionId: string): ChatAttachmentExecution | null {
            const session = liveChild(sessionId)
            if (!session) return null
            const record = records.get(session)
            if (!record) return null
            if (record.evidence.sessionId !== sessionId || record.revision !== deps.credentialRevision(session)) {
                revoke(session)
                return null
            }
            return { ...record.evidence }
        },
        revoke,
    }
}

import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import type { AiAuthSource } from '@/usage/aiAuthSource'
import type { ChatAttachmentLaunchBinding } from './chatAttachmentLaunch'
import type { TrackedSession } from './types'

export type ChatAttachmentExecution = Readonly<{
    version: 2
    sessionId: string
    executionId: string
    agent: 'claude' | 'codex'
    appliedAiAuthSource: Exclude<AiAuthSource, 'unknown'>
    workspaceRoot: string
    launchRef?: string
}>

/** In-memory evidence for this daemon's child, never reconstructed from a saved session. */
export function createChatAttachmentExecutions(deps: {
    children: () => Iterable<TrackedSession>
    isAlive: (session: TrackedSession) => boolean
    credentialRevision: (session: TrackedSession) => string
}) {
    const records = new WeakMap<TrackedSession, { evidence: ChatAttachmentExecution; revision: string; uploadedWords: Set<string>; launch?: ChatAttachmentLaunchBinding } | null>()
    const revoke = (session: TrackedSession) => { records.set(session, null) }

    function liveChild(sessionId: string): TrackedSession | null {
        const children = [...deps.children()].filter(session => session.happySessionId === sessionId)
        const child = children[0]
        if (children.length === 1 && child.startedBy === 'daemon' && deps.isAlive(child)) return child
        for (const session of children) revoke(session)
        return null
    }

    function currentRecord(sessionId: string) {
        const session = liveChild(sessionId)
        if (!session) return null
        const record = records.get(session)
        if (!record) return null
        if (record.evidence.sessionId !== sessionId || record.evidence.workspaceRoot !== session.directory
            || record.revision !== deps.credentialRevision(session)) {
            revoke(session)
            return null
        }
        return record
    }

    return {
        record(sessionId: string, agent: string, appliedAiAuthSource: AiAuthSource | undefined, launch?: ChatAttachmentLaunchBinding) {
            if ((agent !== 'claude' && agent !== 'codex') || !appliedAiAuthSource || appliedAiAuthSource === 'unknown') return
            const session = liveChild(sessionId)
            if (!session || records.has(session)) return
            const workspaceRoot = session.directory
            if (!workspaceRoot || workspaceRoot.length > 32_767 || !isAbsolute(workspaceRoot) || workspaceRoot.includes('\0')) {
                revoke(session)
                return
            }
            records.set(session, {
                evidence: { version: 2, sessionId, executionId: randomUUID(), agent, appliedAiAuthSource, workspaceRoot, ...(launch && { launchRef: launch.ref }) },
                launch,
                revision: deps.credentialRevision(session),
                uploadedWords: new Set(),
            })
        },
        read(sessionId: string): ChatAttachmentExecution | null {
            const record = currentRecord(sessionId)
            return record ? { ...record.evidence } : null
        },
        rememberUpload(sessionId: string, executionId: string, documentSha256: string): boolean {
            const record = currentRecord(sessionId)
            if (!record || record.evidence.executionId !== executionId) return false
            if (!record.uploadedWords.has(documentSha256) && record.uploadedWords.size >= 512) return false
            record.uploadedWords.add(documentSha256)
            return true
        },
        readForApproval(sessionId: string, executionId: string, documentSha256: string,
            scope?: Omit<ChatAttachmentLaunchBinding, 'ref'>): ChatAttachmentExecution | null {
            const record = currentRecord(sessionId)
            if (scope && (scope.companyId !== record?.launch?.companyId || scope.targetKind !== record.launch?.targetKind
                || scope.targetId !== record.launch?.targetId)) return null
            return record?.evidence.executionId === executionId && record.uploadedWords.has(documentSha256)
                ? { ...record.evidence } : null
        },
        revoke,
    }
}

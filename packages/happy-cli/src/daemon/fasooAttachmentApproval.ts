import { z } from 'zod'
import type { BrowserNativeDeviceSigner } from './browserNativeDeviceProof'
import type { ChatAttachmentExecution } from './chatAttachmentExecutions'

const path = '/api/me/fasoo-read-approval'
const id = z.string().min(1).max(256).refine(value => !/[^A-Za-z0-9._:-]/.test(value))
const hex = z.string().length(64).regex(/^[0-9A-F]{64}$/)
export const fasooApprovalRequest = z.object({
    companyId: id, targetKind: z.enum(['personal', 'project']), targetId: id, sessionId: id,
    executionId: z.string().uuid(), challenge: hex, documentSha256: hex,
}).strict()
export type FasooApprovalRequest = z.infer<typeof fasooApprovalRequest>
const envelope = z.object({ version: z.literal(1), approval: z.object({ payload: z.string(), signature: z.string() }).strict() }).strict()

/** Only the daemon can ask Studio to approve a Word upload bound to its current child process. */
export function createFasooAttachmentApproval(deps: {
    machineId: string; studioOrigin: string; bearer(): string; proof: BrowserNativeDeviceSigner;
    readExecution(input: FasooApprovalRequest): ChatAttachmentExecution | null;
    request?: typeof fetch;
}) {
    return async (input: FasooApprovalRequest) => {
        const execution = deps.readExecution(input)
        if (!execution) return null
        const body = JSON.stringify({
            version: 1, ...input, machineId: deps.machineId, agent: execution.agent, appliedAiAuthSource: execution.appliedAiAuthSource,
        })
        try {
            const proof = await deps.proof({ studioOrigin: deps.studioOrigin, machineId: deps.machineId, workspaceId: input.companyId, path, body })
            if (!deps.readExecution(input)) return null
            const response = await (deps.request ?? fetch)(deps.studioOrigin + path, {
                method: 'POST', redirect: 'error', signal: AbortSignal.timeout(7000),
                headers: { Authorization: `Bearer ${deps.bearer()}`, 'Content-Type': 'application/json',
                    'Cache-Control': 'no-store', 'x-saycode-fasoo-device-proof': proof },
                body,
            })
            if (!response.ok) { await response.body?.cancel(); return null }
            const raw = await response.text()
            if (raw.length > 64 * 1024 || !deps.readExecution(input)) return null
            return envelope.parse(JSON.parse(raw)).approval
        } catch {
            return null
        }
    }
}

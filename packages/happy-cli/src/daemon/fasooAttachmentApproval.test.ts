import { describe, expect, it, vi } from 'vitest'
import { createFasooAttachmentApproval, type FasooApprovalRequest } from './fasooAttachmentApproval'
import type { ChatAttachmentExecution } from './chatAttachmentExecutions'

const input: FasooApprovalRequest = {
    companyId: 'wshop-fixture', targetKind: 'project', targetId: 'project-1', sessionId: 'session-1',
    executionId: '318f6281-0753-473d-8c45-8a153952b29a', challenge: 'A'.repeat(64), documentSha256: 'B'.repeat(64),
}
const execution: ChatAttachmentExecution = {
    version: 2, sessionId: input.sessionId, executionId: input.executionId, workspaceRoot: 'C:/한글 & 프로젝트',
    agent: 'codex', appliedAiAuthSource: 'personal-subscription',
}

function fixture() {
    const proof = vi.fn(async () => 'device-proof')
    const readExecution = vi.fn<() => ChatAttachmentExecution | null>(() => execution)
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json({ version: 1, approval: { payload: 'payload', signature: 'signature' } }))
    const approve = createFasooAttachmentApproval({ machineId: 'windows-pc', studioOrigin: 'https://studio.example.invalid',
        bearer: () => 'fixture-only', proof, readExecution, request: fetch })
    return { approve, proof, readExecution, fetch }
}

describe('Fasoo read request from the Windows daemon', () => {
    it('uses the actual execution route and sends only the scope, challenge and digest to Studio', async () => {
        const { approve, proof, fetch } = fixture()
        await expect(approve(input)).resolves.toEqual({ payload: 'payload', signature: 'signature' })
        const body = JSON.stringify({ version: 1, ...input, machineId: 'windows-pc', agent: 'codex', appliedAiAuthSource: 'personal-subscription' })
        expect(proof).toHaveBeenCalledWith({
            path: '/api/me/fasoo-read-approval', studioOrigin: 'https://studio.example.invalid',
            machineId: 'windows-pc', workspaceId: 'wshop-fixture', body,
        })
        expect(fetch).toHaveBeenCalledWith('https://studio.example.invalid/api/me/fasoo-read-approval', expect.objectContaining({
            headers: expect.objectContaining({ 'x-saycode-fasoo-device-proof': 'device-proof' }), body, redirect: 'error',
        }))
        expect(body).not.toContain(execution.workspaceRoot)
    })

    it('does not sign an unregistered upload or return an approval after the execution ends', async () => {
        const { approve, proof, readExecution, fetch } = fixture()
        readExecution.mockReturnValueOnce(null)
        await expect(approve(input)).resolves.toBeNull()
        expect(proof).not.toHaveBeenCalled()
        fetch.mockImplementationOnce(async () => {
            readExecution.mockReturnValue(null)
            return Response.json({ version: 1, approval: { payload: 'payload', signature: 'signature' } })
        })
        await expect(approve(input)).resolves.toBeNull()
    })
})

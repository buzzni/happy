import { describe, expect, it } from 'vitest'
import { CHAT_ATTACHMENT_MCP_NAME, chatAttachmentLaunchSchema, createChatAttachmentLaunches } from './chatAttachmentLaunch'
import type { LaunchMcpRequest } from '@/aplus/launchMcpServers'

const scope = { companyId: 'org-1', targetKind: 'personal', targetId: 'chat-1', agent: 'claude' } as const
const url = 'http://127.0.0.1:32123/mcp'
const authorization = 'Bearer ' + 'a'.repeat(43)

function request(id: string, requestedUrl = url): LaunchMcpRequest {
    return {
        servers: {
            [CHAT_ATTACHMENT_MCP_NAME]: { transport: 'http', url: requestedUrl, headers: { Authorization: 'Saycode-Local ' + id } },
            other: { transport: 'stdio', command: 'other' },
        },
        dropped: [],
    }
}

describe('Windows chat attachment MCP handoff', () => {
    it('keeps broker credentials on loopback and rejects other URLs and header shapes', () => {
        expect(chatAttachmentLaunchSchema.safeParse({ ...scope, url, authorization }).success).toBe(true)
        for (const bad of ['https://outside.example/mcp', 'http://127.0.0.1:32123/other', 'http://127.0.0.1:70000/mcp']) {
            expect(chatAttachmentLaunchSchema.safeParse({ ...scope, url: bad, authorization }).success).toBe(false)
        }
        expect(chatAttachmentLaunchSchema.safeParse({ ...scope, url, authorization: authorization + '\n' }).success).toBe(false)
    })

    it('redeems a prepared server only for the same agent and conversation and only once', () => {
        const registry = createChatAttachmentLaunches()
        const id = registry.stage({ ...scope, url, authorization })!
        const launch = request(id)
        expect(JSON.stringify(launch)).not.toContain(authorization)
        expect(registry.apply(launch, { ...scope, targetId: 'other-chat' })?.dropped).toContainEqual({ name: CHAT_ATTACHMENT_MCP_NAME, reason: 'invalid' })
        expect(registry.apply(launch, { ...scope, agent: 'codex' })?.servers).not.toHaveProperty(CHAT_ATTACHMENT_MCP_NAME)
        expect(registry.apply(request(id, 'http://127.0.0.1:38123/mcp'), scope)?.servers).not.toHaveProperty(CHAT_ATTACHMENT_MCP_NAME)
        const prepared = registry.apply(launch, scope)
        expect(prepared?.servers[CHAT_ATTACHMENT_MCP_NAME]).toEqual({ transport: 'http', url, headers: { Authorization: authorization } })
        expect(prepared?.servers.other).toEqual(launch.servers.other)
        expect(registry.apply(launch, scope)?.servers).not.toHaveProperty(CHAT_ATTACHMENT_MCP_NAME)
    })

    it('drops an expired or incomplete handoff without changing ordinary MCP servers', () => {
        let now = 1_000
        const registry = createChatAttachmentLaunches(() => now)
        const id = registry.stage({ ...scope, url, authorization })!
        now += 5 * 60_000
        expect(registry.apply(request(id), scope)?.servers).toEqual({ other: { transport: 'stdio', command: 'other' } })
        expect(registry.apply(request(id), null)?.servers).not.toHaveProperty(CHAT_ATTACHMENT_MCP_NAME)
        const other: LaunchMcpRequest = { servers: { other: { transport: 'stdio', command: 'other' } }, dropped: [] }
        expect(registry.apply(other, scope)).toBe(other)
    })
})

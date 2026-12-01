import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import { codexSkillRefSchema } from '../codex/codexSkillCatalog'

const machineId = z.string().min(1).max(192)
const cwd = z.string().min(1).max(4096)
const selection = { machineId, cwd, sessionId: z.string().min(1).max(192), ref: codexSkillRefSchema, turnHash: codexSkillRefSchema }
const request = z.discriminatedUnion('action', [
    z.object({ action: z.literal('list'), machineId, cwd: cwd.nullable() }).strict(),
    z.object({ action: z.literal('authorize'), ...selection }).strict(),
    z.object({ action: z.literal('consume'), ...selection, permit: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).strict(),
])
const catalog = z.object({ status: z.literal('ready'), skills: z.array(z.object({ ref: codexSkillRefSchema })) })
const PERMIT_TTL_MS = 60_000
const MAX_PERMITS = 256

/** Called only by the authenticated loopback control server. A permit is bound to one live session and one exact selection. */
export function createLocalCodexSkillControl(deps: {
    machineId: string
    permitsUse: () => Promise<boolean>
    sessionActive: (sessionId: string) => boolean
    list: (input: { cwd: string | null }) => Promise<unknown>
    verifySelection: (input: { cwd: string }) => Promise<unknown>
    directory: (cwd: string) => Promise<string | null>
    now?: () => number
}) {
    const permits = new Map<string, { sessionId: string; cwd: string; ref: string; turnHash: string; expiresAt: number }>()
    const now = deps.now ?? Date.now
    return async (raw: unknown): Promise<Record<string, unknown>> => {
        const parsed = request.safeParse(raw)
        if (!parsed.success || parsed.data.machineId !== deps.machineId || !await deps.permitsUse().catch(() => false)) return { status: 'unavailable' }
        const input = parsed.data
        if (input.action === 'list') return await deps.list({ cwd: input.cwd }) as Record<string, unknown>
        if (!deps.sessionActive(input.sessionId)) return { status: 'unavailable' }
        if (input.action === 'consume') {
            const permit = permits.get(input.permit)
            if (!permit || permit.expiresAt <= now() || permit.sessionId !== input.sessionId || permit.cwd !== input.cwd
                || permit.ref !== input.ref || permit.turnHash !== input.turnHash) return { status: 'unavailable' }
            permits.delete(input.permit)
            return { status: 'consumed' }
        }
        const canonical = await deps.directory(input.cwd)
        if (!canonical) return { status: 'unavailable' }
        const reply = await deps.verifySelection({ cwd: canonical })
        const current = catalog.safeParse(reply)
        if (!current.success) return reply as Record<string, unknown>
        if (!current.data.skills.some(skill => skill.ref === input.ref)) return { status: 'changed' }
        if (!deps.sessionActive(input.sessionId) || !await deps.permitsUse().catch(() => false)) return { status: 'unavailable' }
        const issuedAt = now()
        for (const [permit, value] of permits) if (value.expiresAt <= issuedAt) permits.delete(permit)
        if (permits.size >= MAX_PERMITS) return { status: 'failed' }
        const permit = randomBytes(32).toString('base64url')
        permits.set(permit, { sessionId: input.sessionId, cwd: canonical, ref: input.ref, turnHash: input.turnHash, expiresAt: issuedAt + PERMIT_TTL_MS })
        return { status: 'authorized', permit }
    }
}

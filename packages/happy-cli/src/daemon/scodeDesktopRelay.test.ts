import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ScodeRelayRequestSchema, type DaemonState } from '@/api/types'
import { createScodeDesktopRelay } from './scodeDesktopRelay'

afterEach(() => { vi.useRealTimers() })

const openRequest = {
    request: { v: 1 as const, type: 'open' as const, agent: 'codex' as const, cwd: '/home/홍길동/프로젝트', terminal: { program: 'vscode' } },
    inspection: { realPath: '/home/홍길동/프로젝트', homeDirs: ['/home/홍길동'], repository: null },
}

function relay(options: { seenWaitMs?: number; timeoutMs?: number } = {}) {
    let state: DaemonState | null = { status: 'running' }
    const states: (DaemonState | null)[] = []
    const subject = createScodeDesktopRelay({
        updateDaemonState: async (handler) => { state = handler(state); states.push(state) },
        ...options,
    })
    return { subject, published: () => state?.scodeRequests, states }
}

describe('scode desktop relay (Desktop specs/terminal-remote-work-pc)', () => {
    it('advertisesItselfWithAnEmptyListSoTheDesktopKnowsThisDaemonServesIt', async () => {
        const { subject, published } = relay()
        await subject.advertise()
        expect(published()).toEqual([])
    })

    it('waitsInDaemonStateUntilTheDesktopThatClaimedItAnswersThenLeaves', async () => {
        const { subject, published } = relay()
        const outcome = subject.request(openRequest)
        await vi.waitFor(() => expect(published()).toHaveLength(1))
        const [entry] = published()!
        expect(entry).toMatchObject({ v: 1, request: openRequest.request, inspection: openRequest.inspection })
        expect(await subject.rpc({ op: 'seen', id: entry.id })).toEqual({ ok: true })
        const claim = await subject.rpc({ op: 'claim', id: entry.id })
        expect(claim).toEqual({ ok: true, claimToken: expect.any(String) })
        const token = (claim as { claimToken: string }).claimToken
        expect(await subject.rpc({ op: 'answer', id: entry.id, claimToken: token, result: { type: 'ready', sessionId: 'cm-1', agent: 'codex' } })).toEqual({ ok: true })
        expect(await outcome).toEqual({ type: 'ready', sessionId: 'cm-1', agent: 'codex' })
        await vi.waitFor(() => expect(published()).toEqual([]))
    })

    it('letsOnlyTheFirstDesktopClaimAndTakesNoAnswerWithoutItsToken', async () => {
        const { subject, published } = relay()
        const outcome = subject.request(openRequest)
        await vi.waitFor(() => expect(published()).toHaveLength(1))
        const { id } = published()![0]
        const first = await subject.rpc({ op: 'claim', id }) as { claimToken: string }
        expect(await subject.rpc({ op: 'claim', id })).toEqual({ ok: false, reason: 'claimed' })
        expect(await subject.rpc({ op: 'answer', id, claimToken: 'not-the-token', result: { type: 'refused', reason: 'denied' } })).toEqual({ ok: false, reason: 'claimed' })
        expect(await subject.rpc({ op: 'answer', id, claimToken: first.claimToken, result: { type: 'refused', reason: 'denied' } })).toEqual({ ok: true })
        expect(await outcome).toEqual({ type: 'refused', reason: 'denied' })
        expect(await subject.rpc({ op: 'claim', id })).toEqual({ ok: false, reason: 'gone' })
    })

    it('refusesAnswersItCannotRead', async () => {
        const { subject, published } = relay()
        void subject.request(openRequest)
        await vi.waitFor(() => expect(published()).toHaveLength(1))
        const { id } = published()![0]
        const { claimToken } = await subject.rpc({ op: 'claim', id }) as { claimToken: string }
        expect(await subject.rpc({ op: 'answer', id, claimToken, result: { type: 'ready', sessionId: '../x', agent: 'codex' } })).toEqual({ ok: false, reason: 'malformed' })
        expect(await subject.rpc({ op: 'answer', id, claimToken, result: { type: 'refused', reason: 'made-up' } })).toEqual({ ok: false, reason: 'malformed' })
        expect(await subject.rpc({ op: 'shell', id })).toEqual({ ok: false, reason: 'malformed' })
        expect(await subject.rpc(null)).toEqual({ ok: false, reason: 'malformed' })
    })

    it('endsSoonWhenNoDesktopOfThePersonSeesIt', async () => {
        vi.useFakeTimers()
        const { subject, published } = relay({ seenWaitMs: 20_000 })
        const outcome = subject.request(openRequest)
        await vi.advanceTimersByTimeAsync(20_001)
        expect(await outcome).toEqual({ type: 'no-desktop' })
        expect(published()).toEqual([])
    })

    it('waitsTheWholeTimeOnceADesktopHasSeenIt', async () => {
        vi.useFakeTimers()
        const { subject, published } = relay({ seenWaitMs: 20_000, timeoutMs: 360_000 })
        const outcome = subject.request(openRequest)
        await vi.advanceTimersByTimeAsync(1)
        await subject.rpc({ op: 'seen', id: published()![0].id })
        await vi.advanceTimersByTimeAsync(300_000)
        expect(published()).toHaveLength(1)
        await vi.advanceTimersByTimeAsync(60_001)
        expect(await outcome).toEqual({ type: 'timeout' })
        expect(published()).toEqual([])
    })

    it('dropsTheRequestWhenTheTerminalGoesAway', async () => {
        const { subject, published } = relay()
        const controller = new AbortController()
        const outcome = subject.request(openRequest, controller.signal)
        await vi.waitFor(() => expect(published()).toHaveLength(1))
        controller.abort()
        expect(await outcome).toEqual({ type: 'cancelled' })
        await vi.waitFor(() => expect(published()).toEqual([]))
    })

    it('holdsAtMostFourRequests', async () => {
        const { subject, published } = relay()
        for (let index = 0; index < 4; index++) void subject.request(openRequest)
        await vi.waitFor(() => expect(published()).toHaveLength(4))
        expect(await subject.request(openRequest)).toEqual({ type: 'busy' })
    })

    it('readsTheContractTheDesktopShares', async () => {
        const fixture = JSON.parse(readFileSync(join(__dirname, '../commands/scode/__fixtures__/terminal-broker-relay-v1.json'), 'utf8')) as { requests: unknown[]; invalidRequests: unknown[]; rpc: unknown[] }
        for (const request of fixture.requests) expect(ScodeRelayRequestSchema.safeParse(request).success).toBe(true)
        for (const request of fixture.invalidRequests) expect(ScodeRelayRequestSchema.safeParse(request).success).toBe(false)
        const { subject, published } = relay()
        void subject.request(openRequest)
        await vi.waitFor(() => expect(published()).toHaveLength(1))
        const { id } = published()![0]
        const replies = []
        for (const call of fixture.rpc as { op: string; claimToken?: string }[]) {
            const reply = await subject.rpc({ ...call, id, ...(call.claimToken ? { claimToken: (replies[1] as { claimToken: string }).claimToken } : {}) })
            replies.push(reply)
        }
        expect(replies.slice(0, 3)).toEqual([{ ok: true }, { ok: true, claimToken: expect.any(String) }, { ok: true }])
    })
})

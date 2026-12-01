import { describe, expect, it, vi } from 'vitest'
import { createLocalCodexSkillControl } from './localCodexSkills'
import { startDaemonControlServer } from './controlServer'

const ref = 'a'.repeat(64)
const selection = { action: 'authorize', machineId: 'machine', sessionId: 'conversation', cwd: '/workspace/project', ref, turnHash: 'c'.repeat(64) }

function controls() {
    let clock = 1_000
    const list = vi.fn(async () => ({ status: 'ready', skills: [{ ref }] }))
    const verifySelection = vi.fn(async () => ({ status: 'ready', skills: [{ ref }] }))
    const directory = vi.fn(async (cwd: string | null) => cwd ? `/real${cwd}` : '/real/workspace')
    const permitsUse = vi.fn(async () => true)
    const local = createLocalCodexSkillControl({ machineId: 'machine', list, verifySelection, directory, permitsUse, sessionActive: id => id === 'conversation', now: () => clock })
    return { local, list, verifySelection, permitsUse, advance(ms: number) { clock += ms } }
}

describe('local dedicated Codex skills', () => {
    it.each([true, false])('serves the catalog only over authenticated native loopback when enabled (%s)', async enabled => {
        const { local, list } = controls()
        const control = await startDaemonControlServer({ ...(enabled ? { localCodexSkills: local } : {}), getChildren: () => [],
            stopSession: () => ({ stopped: false, reason: 'not-found' }), spawnSession: async () => ({ type: 'error', errorMessage: 'unused' }),
            requestShutdown() {}, onHappySessionWebhook() {},
            portRegistry: { allocate: async () => ({ port: 30000, reused: false }), release: async () => false, readAll: async () => ({}) },
        })
        const request = (authorization?: string, origin?: string) => fetch(`http://127.0.0.1:${control.port}/codex-skills/local-v1`, {
            method: 'POST', headers: { 'Content-Type': 'application/json', ...(authorization ? { Authorization: authorization } : {}), ...(origin ? { Origin: origin } : {}) },
            body: JSON.stringify({ action: 'list', machineId: 'machine', cwd: null }),
        })
        try {
            expect((await request()).status).toBe(401)
            expect((await request(`Bearer ${control.controlSecret}`, 'http://127.0.0.1')).status).toBe(403)
            expect(list).not.toHaveBeenCalled()
            const authorized = await request(`Bearer ${control.controlSecret}`)
            expect(authorized.status).toBe(enabled ? 200 : 403)
            if (enabled) expect(await authorized.json()).toEqual({ status: 'ready', skills: [{ ref }] })
            else expect(list).not.toHaveBeenCalled()
        } finally { await control.stop() }
    })

    it('checks the machine before revealing the catalog and limits the returned data to the catalog', async () => {
        const { local, list } = controls()
        await expect(local({ action: 'list', machineId: 'other', cwd: null })).resolves.toEqual({ status: 'unavailable' })
        expect(list).not.toHaveBeenCalled()
        await expect(local({ action: 'list', machineId: 'machine', cwd: null })).resolves.toEqual({ status: 'ready', skills: [{ ref }] })
        expect(list).toHaveBeenCalledWith({ cwd: null })
    })

    it('authorizes the selection while catalog browsing is still in flight', async () => {
        const { local, list, verifySelection } = controls()
        const catalog = { status: 'ready', skills: [{ ref }] }
        let finishList!: () => void
        const browsing = new Promise<void>(resolve => { finishList = resolve })
        list.mockImplementationOnce(async () => { await browsing; return catalog })
        list.mockResolvedValueOnce({ status: 'failed', skills: [] })
        const listing = local({ action: 'list', machineId: 'machine', cwd: null })
        try {
            await vi.waitFor(() => expect(list).toHaveBeenCalledOnce())
            await expect(local(selection)).resolves.toMatchObject({ status: 'authorized' })
            expect(verifySelection).toHaveBeenCalledWith({ cwd: '/real/workspace/project' })
        } finally {
            finishList()
            await expect(listing).resolves.toEqual(catalog)
        }
    })

    it('issues an execution permit for the exact session, ref and canonical directory, and consumes it once', async () => {
        const { local } = controls()
        const authorized = await local(selection)
        expect(authorized).toMatchObject({ status: 'authorized', permit: expect.stringMatching(/^[\w-]{43}$/) })
        const packet = { ...selection, permit: authorized.permit, action: 'consume', cwd: '/real/workspace/project' }
        for (const mismatch of [{ sessionId: 'another' }, { ref: 'b'.repeat(64) }, { cwd: '/real/workspace/another' }, { turnHash: 'd'.repeat(64) }]) {
            await expect(local({ ...packet, ...mismatch })).resolves.toEqual({ status: 'unavailable' })
        }
        await expect(local(packet)).resolves.toEqual({ status: 'consumed' })
        await expect(local(packet)).resolves.toEqual({ status: 'unavailable' })
    })

    it('refuses a permit after the machine loses eligibility', async () => {
        const { local, permitsUse } = controls()
        const authorized = await local(selection)
        permitsUse.mockResolvedValue(false)
        await expect(local({ ...selection, action: 'consume', permit: authorized.permit, cwd: '/real/workspace/project' })).resolves.toEqual({ status: 'unavailable' })
    })

    it('rejects a removed skill and an expired permit', async () => {
        const { local, verifySelection, advance } = controls()
        verifySelection.mockResolvedValueOnce({ status: 'ready', skills: [] })
        await expect(local(selection)).resolves.toEqual({ status: 'changed' })
        const authorized = await local(selection)
        advance(60_001)
        await expect(local({ ...selection, action: 'consume', permit: authorized.permit, cwd: '/real/workspace/project' })).resolves.toEqual({ status: 'unavailable' })
    })
})

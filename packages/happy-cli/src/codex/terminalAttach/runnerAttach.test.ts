import { afterEach, describe, expect, it, vi } from 'vitest'

const { server, startCodexAttachServer } = vi.hoisted(() => {
    const server = { notify: vi.fn(), permissionRaised: vi.fn(), permissionSettled: vi.fn(), close: vi.fn(async () => {}) }
    return { server, startCodexAttachServer: vi.fn(async () => server) }
})
vi.mock('./attachServer', () => ({ startCodexAttachServer }))

import { createRunnerTerminalAttach } from './runnerAttach'

afterEach(() => vi.clearAllMocks())

function runner(screenAttached = vi.fn()) {
    let notify: (method: string, params: unknown) => void = () => {}
    let request: (method: string, params: unknown) => void = () => {}
    let observer: { raised(callId: string): void; settled(callId: string): void } | null = null
    const attach = createRunnerTerminalAttach({
        happyHomeDir: '/tmp/h',
        sessionId: () => 'cm-1',
        client: {
            threadId: 'th-1',
            terminalAttachSeed: { initializeResult: {}, threadStartResult: null },
            forwardForTerminal: vi.fn(),
            observeNotifications: (listener) => { notify = listener; return () => {} },
            observeServerRequests: (listener) => { request = listener; return () => {} },
        },
        permissions: { setTerminalObserver: (next) => { observer = next }, answerPermission: vi.fn() },
        submitTurn: vi.fn(), steer: vi.fn(), interrupt: vi.fn(), screenAttached, log: vi.fn(),
    })
    return { attach, notify: (m: string, p: unknown) => notify(m, p), request: (m: string, p: unknown) => request(m, p), observer: () => observer! }
}

const approval = (itemId: string) => ({ threadId: 'th-1', turnId: 't-1', itemId, command: 'ls' })

describe('runner terminal attach (specs/terminal-native-agent T12)', () => {
    it('raisesAnApprovalThePolicyHandsToAPerson', async () => {
        const r = runner()
        r.attach.ensureStarted('th-1')
        await vi.waitFor(() => expect(startCodexAttachServer).toHaveBeenCalled())
        r.request('item/commandExecution/requestApproval', approval('c1'))
        r.observer().raised('c1')
        expect(server.permissionRaised).toHaveBeenCalledWith('c1', { method: 'item/commandExecution/requestApproval', params: approval('c1') })
        await r.attach.close()
    })

    it('forgetsAnApprovalThePolicyDecidedOnceItsItemOrTurnIsOver', async () => {
        const r = runner()
        r.attach.ensureStarted('th-1')
        await vi.waitFor(() => expect(startCodexAttachServer).toHaveBeenCalled())
        r.request('item/commandExecution/requestApproval', approval('c1'))
        r.notify('item/completed', { threadId: 'th-1', turnId: 't-1', item: { id: 'c1', type: 'commandExecution' } })
        r.request('item/fileChange/requestApproval', approval('c2'))
        r.notify('turn/completed', { threadId: 'th-1', turn: { id: 't-1' } })
        // Nothing is left to raise: neither record outlived its item or turn.
        r.observer().raised('c1')
        r.observer().raised('c2')
        expect(server.permissionRaised).not.toHaveBeenCalled()
        await r.attach.close()
    })

    it('tellsTheRunnerWhetherAScreenIsAttached', async () => {
        const screenAttached = vi.fn()
        const r = runner(screenAttached)
        r.attach.ensureStarted('th-1')
        await vi.waitFor(() => expect(startCodexAttachServer).toHaveBeenCalled())
        const { onScreens } = (startCodexAttachServer.mock.calls[0] as any[])[0]
        onScreens(1); onScreens(2); onScreens(0)
        expect(screenAttached.mock.calls).toEqual([[true], [true], [false]])
        await r.attach.close()
    })

    it('remembersWhatThePersonWroteForTheInputsItComposes', async () => {
        const r = runner()
        r.attach.ensureStarted('th-1')
        await vi.waitFor(() => expect(startCodexAttachServer).toHaveBeenCalled())
        const deps = (startCodexAttachServer.mock.calls[0] as any[])[0].deps
        r.attach.noteTurnInput('[Saycode guidance]\n\n일본어로 써줘.', '일본어로 써줘.')
        expect(deps.displayInput('[Saycode guidance]\n\n일본어로 써줘.')).toBe('일본어로 써줘.')
        expect(deps.displayInput('모르는 입력')).toBe('모르는 입력')
        await r.attach.close()
    })
})

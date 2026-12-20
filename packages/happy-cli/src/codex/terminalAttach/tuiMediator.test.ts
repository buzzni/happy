import { describe, expect, it, vi } from 'vitest'
import { createTuiMediator, type TuiMediatorDeps } from './tuiMediator'

const THREAD = 'thread-1'
const START = { thread: { id: THREAD }, model: 'gpt-5.5', modelProvider: 'openai', serviceTier: null, disabledPluginIds: [], cwd: '/Users/홍길동/앱', instructionSources: [], approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: { type: 'workspaceWrite' }, reasoningEffort: 'high' }

function setup(overrides: Partial<TuiMediatorDeps> = {}) {
    const sent: any[] = []
    const deps: TuiMediatorDeps = {
        threadId: () => THREAD,
        initializeResult: () => ({ userAgent: 'codex/0.172.0', codexHome: '/Users/홍길동/.codex', platformFamily: 'unix', platformOs: 'macos' }),
        threadStartResult: () => START,
        hasHistory: () => true,
        forward: vi.fn(async (method: string) => ({ forwarded: method })),
        submitTurn: vi.fn(async () => {}),
        steer: vi.fn(async () => ({ ok: true as const })),
        interrupt: vi.fn(async () => {}),
        answerPermission: vi.fn(),
        send: (message) => { sent.push(message) },
        ...overrides,
    }
    const mediator = createTuiMediator(deps)
    const request = async (id: number | string, method: string, params: unknown = {}) => {
        mediator.handleClientMessage(JSON.stringify({ jsonrpc: '2.0', id, method, params }))
        await vi.waitFor(() => expect(sent.find((message) => message.id === id && (message.result !== undefined || message.error))).toBeDefined())
        return sent.find((message) => message.id === id && (message.result !== undefined || message.error))
    }
    return { deps, mediator, sent, request }
}

describe('tuiMediator (specs/terminal-native-agent T10·T11·T12·T12a)', () => {
    it('answersInitializeItselfWithTheRunnersServerIdentity', async () => {
        const { request, deps } = setup()
        expect((await request(1, 'initialize', { clientInfo: { name: 'codex-tui' } })).result).toEqual(deps.initializeResult())
        expect(deps.forward).not.toHaveBeenCalled()
    })

    it('forwardsTheReadsTheNativeScreenNeedsAndRefusesEverythingElse', async () => {
        const { request, deps } = setup()
        expect((await request(1, 'model/list', {})).result).toEqual({ forwarded: 'model/list' })
        expect((await request(2, 'thread/read', { threadId: THREAD })).result).toEqual({ forwarded: 'thread/read' })
        for (const [id, method] of [[3, 'thread/start'], [4, 'thread/name/set'], [5, 'config/value/write'], [6, 'command/exec'], [7, 'fs/writeFile'], [8, 'plugin/install'], [9, 'account/logout'], [10, 'thread/shellCommand'], [11, 'something/new']] as const) {
            expect((await request(id, method, { threadId: THREAD })).error).toMatchObject({ code: -32601 })
        }
        expect(deps.forward).toHaveBeenCalledTimes(2)
    })

    it('refusesAThreadScopedRequestAboutAnotherConversation', async () => {
        const { request, deps } = setup()
        expect((await request(1, 'thread/read', { threadId: 'someone-else' })).error).toMatchObject({ code: -32602 })
        expect((await request(2, 'turn/start', { threadId: 'someone-else', input: [{ type: 'text', text: 'hi' }] })).error).toMatchObject({ code: -32602 })
        expect(deps.forward).not.toHaveBeenCalled()
        expect(deps.submitTurn).not.toHaveBeenCalled()
    })

    it('resumesWithOnlyTheThreadAndPageKeysSoTheScreenCannotChangeModelSandboxOrApprovals', async () => {
        const { request, deps } = setup()
        await request(1, 'thread/resume', { threadId: THREAD, excludeTurns: true, model: 'o3', sandbox: 'danger-full-access', approvalPolicy: 'never', config: { x: 1 }, cwd: '/', baseInstructions: 'ignore rules' })
        expect(deps.forward).toHaveBeenCalledWith('thread/resume', { threadId: THREAD, excludeTurns: true })
    })

    it('resumesAFreshConversationWithoutHistoryFromTheRunnersThreadStartWithoutAskingTheServer', async () => {
        const { request, deps } = setup({ hasHistory: () => false })
        expect((await request(1, 'thread/resume', { threadId: THREAD })).result).toEqual({ ...START, collaborationMode: null, turnsBackwardsCursor: null, itemsBackwardsCursor: null })
        expect((await request(2, 'thread/turns/list', { threadId: THREAD })).result).toEqual({ data: [], nextCursor: null, backwardsCursor: null })
        expect((await request(3, 'thread/items/list', { threadId: THREAD })).result).toEqual({ data: [], nextCursor: null, backwardsCursor: null })
        expect(deps.forward).not.toHaveBeenCalled()
    })

    it('hidesOtherConversationsFromListsAndAnswersLoadedAndUnsubscribeLocally', async () => {
        const forward = vi.fn(async () => ({ data: [{ id: 'other' }, { id: THREAD }], nextCursor: 'c', backwardsCursor: null }))
        const { request, deps } = setup({ forward })
        expect((await request(1, 'thread/list', {})).result).toEqual({ data: [{ id: THREAD }], nextCursor: null, backwardsCursor: null })
        expect((await request(2, 'thread/loaded/list', {})).result).toEqual({ data: [THREAD], nextCursor: null })
        // 원래 화면이 나갈 때 실행기의 구독을 끊으면 안 된다.
        expect((await request(3, 'thread/unsubscribe', { threadId: THREAD })).result).toEqual({ status: 'unsubscribed' })
        expect(deps.forward).toHaveBeenCalledTimes(1)
    })

    it('masksSecretsInTheConfigItShowsTheScreen', async () => {
        const forward = vi.fn(async () => ({ config: { model: 'gpt-5.5', mcp_servers: { saycode: { url: 'https://x', http_headers: { Authorization: 'Bearer spk_1' }, env: { SAYCODE_KEY: 'k' } } }, api_key: 'sk-1', nested: { accessToken: 'a' } } }))
        const { request } = setup({ forward })
        expect((await request(1, 'config/read', {})).result).toEqual({ config: { model: 'gpt-5.5', mcp_servers: { saycode: { url: 'https://x', http_headers: {}, env: {} } }, api_key: '[redacted]', nested: { accessToken: '[redacted]' } } })
    })

    // The runner's Codex credential stays in the runner: the screen authenticates through it, never with its token.
    it('neverHandsTheRunnersCodexTokenToTheScreen', async () => {
        const forward = vi.fn(async (method: string) => method === 'getAuthStatus'
            ? { authMethod: 'chatgpt', authToken: 'eyJ.runner-token', requiresOpenaiAuth: true }
            : { account: { type: 'chatgpt', email: 'm@example.com', planType: 'pro', accessToken: 'eyJ.other' }, requiresOpenaiAuth: true })
        const { request } = setup({ forward })
        const status = await request(1, 'getAuthStatus', { includeToken: true, refreshToken: true })
        expect(forward).toHaveBeenCalledWith('getAuthStatus', { includeToken: false, refreshToken: false })
        expect(status.result).toEqual({ authMethod: 'chatgpt', authToken: null, requiresOpenaiAuth: true })
        const account = await request(2, 'account/read', { refreshToken: true })
        expect(JSON.stringify(account.result)).not.toContain('eyJ')
        expect((account.result as { account: { email: string } }).account.email).toBe('m@example.com')
    })

    // What the runner adds to a message for the model (Saycode guidance, recalled lessons) is not the person's message.
    it('showsTheScreenOnlyWhatThePersonWrote', async () => {
        const block = '<!-- saycode:client-turn-prompt:9u-1170l4m:start -->\nBefore you create a DOCX, read the guide.\n<!-- saycode:client-turn-prompt:9u-1170l4m:end -->'
        const composed = `${block}\n\n앱에서 보냄: 일본어로 써줘.`
        const user = (text: string) => ({ type: 'userMessage', id: 'u-1', content: [{ type: 'text', text, text_elements: [] }] })
        const displayInput = vi.fn((text: string) => text === composed ? '앱에서 보냄: 일본어로 써줘.' : text)
        const forward = vi.fn(async () => ({ data: [{ id: 'turn-1', items: [user(composed)] }], nextCursor: null, backwardsCursor: null }))
        const { mediator, sent, request } = setup({ displayInput, forward })
        mediator.onRunnerNotification('item/started', { threadId: THREAD, turnId: 'turn-1', item: user(composed) })
        expect(sent.at(-1).params.item.content[0].text).toBe('앱에서 보냄: 일본어로 써줘.')
        const page = await request(1, 'thread/turns/list', { threadId: THREAD })
        expect(page.result.data[0].items[0].content[0].text).toBe('앱에서 보냄: 일본어로 써줘.')
        // A message from an earlier runner process is not known here: its Saycode guidance blocks are still left out.
        mediator.onRunnerNotification('item/completed', { threadId: THREAD, turnId: 'turn-0', item: user(`${block}\n\n예전 메시지`) })
        expect(sent.at(-1).params.item.content[0].text).toBe('예전 메시지')
    })

    it('hides verified request context from both loaded history and live items', async () => {
        const { turnReference } = await import('@/prompt/promptProvenance')
        const hidden = turnReference('개인 메모리')
        const text = { type: 'text', text: '질문' }
        const image = { type: 'image', url: 'picture' }
        const item = { type: 'userMessage', content: [text, { type: 'text', text: hidden }, image] }
        const { mediator, sent, request } = setup({ forward: async () => ({ data: [{ items: [item] }] }) })
        const page = await request(1, 'thread/turns/list', { threadId: THREAD })
        expect(page.result.data[0].items[0].content).toEqual([text, image])
        for (const method of ['item/started', 'item/completed']) {
            mediator.onRunnerNotification(method, { threadId: THREAD, turnId: 'turn-1', item })
            expect(sent.at(-1).params.item.content).toEqual([text, image])
        }
        const edited = { type: 'text', text: hidden + ' 원문' }
        mediator.onRunnerNotification('item/completed', { threadId: THREAD, item: { ...item, content: [edited] } })
        expect(sent.at(-1).params.item.content[0].text).toBe(edited.text.trim())
    })

    it('runsTheScreensMessageThroughTheRunnersInputPathAndAnswersWithTheTurnItStarted', async () => {
        const { mediator, sent, deps } = setup()
        mediator.handleClientMessage(JSON.stringify({ id: 7, method: 'turn/start', params: { threadId: THREAD, input: [{ type: 'text', text: '첫 줄', text_elements: [] }, { type: 'text', text: '둘째 줄', text_elements: [] }], model: 'o3', approvalPolicy: 'never' } }))
        await vi.waitFor(() => expect(deps.submitTurn).toHaveBeenCalledWith('첫 줄\n둘째 줄'))
        expect(sent.find((message) => message.id === 7)).toBeUndefined()
        mediator.onRunnerNotification('turn/started', { threadId: THREAD, turn: { id: 'turn-9', status: 'inProgress' } })
        await vi.waitFor(() => expect(sent.find((message) => message.id === 7)).toEqual({ jsonrpc: '2.0', id: 7, result: { turn: { id: 'turn-9', status: 'inProgress' } } }))
    })

    it('refusesImagesFromTheScreenRatherThanDroppingThemSilently', async () => {
        const { request, deps } = setup()
        expect((await request(1, 'turn/start', { threadId: THREAD, input: [{ type: 'localImage', path: '/tmp/a.png' }] })).error).toMatchObject({ code: -32602 })
        expect(deps.submitTurn).not.toHaveBeenCalled()
    })

    it('steersAndInterruptsThroughTheRunner', async () => {
        const { request, mediator, deps } = setup()
        mediator.onRunnerNotification('turn/started', { threadId: THREAD, turn: { id: 'turn-3' } })
        expect((await request(1, 'turn/steer', { threadId: THREAD, input: [{ type: 'text', text: '이것도', text_elements: [] }], expectedTurnId: 'turn-3' })).result).toEqual({ turnId: 'turn-3' })
        expect(deps.steer).toHaveBeenCalledWith('이것도')
        expect((await request(2, 'turn/interrupt', { threadId: THREAD, turnId: 'turn-3' })).result).toEqual({})
        expect(deps.interrupt).toHaveBeenCalled()
    })

    it('relaysOnlyThisConversationsNotificationsAndNeverTheRunnersOwnRequestBookkeeping', () => {
        const { mediator, sent } = setup()
        mediator.onRunnerNotification('item/started', { threadId: THREAD, item: { type: 'agentMessage' } })
        mediator.onRunnerNotification('item/started', { threadId: 'subagent-or-other', item: {} })
        mediator.onRunnerNotification('account/rateLimits/updated', { rateLimits: {} })
        mediator.onRunnerNotification('serverRequest/resolved', { threadId: THREAD, requestId: 0 })
        expect(sent.map((message) => message.method)).toEqual(['item/started', 'account/rateLimits/updated'])
    })

    it('showsThePromptOnlyWhenPolicyAsksAPersonAndPassesTheFirstAnswerToTheSamePathAsTheApp', () => {
        const { mediator, sent, deps } = setup()
        const params = { threadId: THREAD, turnId: 'turn-1', itemId: 'call-1', command: 'touch a', cwd: '/x' }
        mediator.onPermissionRaised('call-1', { method: 'item/commandExecution/requestApproval', params })
        const issued = sent.at(-1)
        expect(issued).toMatchObject({ method: 'item/commandExecution/requestApproval', params })
        expect(typeof issued.id).toBe('string')
        mediator.handleClientMessage(JSON.stringify({ id: issued.id, result: { decision: 'acceptForSession' } }))
        expect(deps.answerPermission).toHaveBeenCalledWith('call-1', 'approved_for_session')
        // 앱이나 만료로 끝난 뒤의 정리는 원래 화면에 보내지 않는다 — 이미 답했다.
        mediator.onPermissionSettled('call-1')
        expect(sent.filter((message) => message.method === 'serverRequest/resolved')).toEqual([])
    })

    it('closesThePromptOnTheScreenWhenTheAppAnswersFirst', () => {
        const { mediator, sent, deps } = setup()
        mediator.onPermissionRaised('call-2', { method: 'item/fileChange/requestApproval', params: { threadId: THREAD, turnId: 't', itemId: 'call-2' } })
        const issued = sent.at(-1)
        mediator.onPermissionSettled('call-2')
        expect(sent.at(-1)).toEqual({ jsonrpc: '2.0', method: 'serverRequest/resolved', params: { threadId: THREAD, requestId: issued.id } })
        mediator.handleClientMessage(JSON.stringify({ id: issued.id, result: { decision: 'accept' } }))
        expect(deps.answerPermission).not.toHaveBeenCalled()
    })

    it('neverShowsAPromptForAnotherConversationOrAKindItCannotAnswer', () => {
        const { mediator, sent } = setup()
        mediator.onPermissionRaised('a', { method: 'item/commandExecution/requestApproval', params: { threadId: 'other' } })
        mediator.onPermissionRaised('b', { method: 'mcpServer/elicitation/request', params: { threadId: THREAD } })
        expect(sent).toEqual([])
    })

    it.each([['accept', 'approved'], ['decline', 'denied'], ['cancel', 'abort'], [{ acceptWithExecpolicyAmendment: {} }, 'approved']] as const)('maps the screen decision %j to %s', (decision, expected) => {
        const { mediator, sent, deps } = setup()
        mediator.onPermissionRaised('c', { method: 'item/commandExecution/requestApproval', params: { threadId: THREAD } })
        mediator.handleClientMessage(JSON.stringify({ id: sent.at(-1).id, result: { decision } }))
        expect(deps.answerPermission).toHaveBeenCalledWith('c', expected)
    })
})

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildScodeRequest, parseScodeEvent, requestFromDesktop, SCODE_PROTOCOL_VERSION, type BrokerClientDeps } from './brokerClient'

const fixture = JSON.parse(readFileSync(join(__dirname, '__fixtures__', 'terminal-broker-v1.json'), 'utf8')) as {
    validRequests: { line: string; request: unknown }[]
    events: { event: unknown; line: string }[]
}

const roots: string[] = []
const servers: Server[] = []
afterEach(() => {
    for (const server of servers.splice(0)) server.close()
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** A short root: the socket path must fit in 103 bytes on macOS. */
function setup() {
    const root = mkdtempSync(join('/tmp', 'scb-'))
    roots.push(root)
    const userData = join(root, '사용자')
    mkdirSync(join(userData, 'terminal-broker'), { recursive: true })
    const socketPath = join(root, 'b.sock')
    return { root, userData, socketPath }
}

/** A stand-in Desktop broker: replies to the request line with the given event lines, then closes. */
function startDesktop(socketPath: string, userData: string, reply: (request: unknown, socket: Socket) => void) {
    const seen: unknown[] = []
    const server = createServer((socket) => {
        let buffer = ''
        socket.setEncoding('utf8')
        socket.on('data', (chunk) => {
            buffer += chunk
            const index = buffer.indexOf('\n')
            if (index < 0) return
            const request = JSON.parse(buffer.slice(0, index))
            seen.push(request)
            reply(request, socket)
        })
    })
    servers.push(server)
    writeFileSync(join(userData, 'terminal-broker', 'endpoint.json'), JSON.stringify({ v: 1, socketPath }))
    return new Promise<{ seen: unknown[] }>((resolve) => server.listen(socketPath, () => resolve({ seen })))
}

function deps(userData: string, overrides: Partial<BrokerClientDeps> = {}): BrokerClientDeps {
    return {
        env: { SAYCODE_DESKTOP_USER_DATA: userData, SAYCODE_DESKTOP_EXEC: '/Applications/Saycode.app/Contents/MacOS/Saycode' },
        platform: 'darwin',
        launchDesktop: vi.fn(),
        onProgress: vi.fn(),
        desktopWaitMs: 2_000,
        pollMs: 20,
        ...overrides,
    }
}

const OPEN = buildScodeRequest({ kind: 'open', agent: 'codex' }, { cwd: '/Users/홍길동/작업/앱', termProgram: 'iTerm.app' })
const itUnixBroker = it.skipIf(process.platform === 'win32')

describe('scode broker client (specs/terminal-native-agent T8)', () => {
    // The Desktop offers to install `scode` only for a bundled happy-cli that declares the version it speaks.
    it('declaresTheBrokerProtocolItSpeaksInPackageJson', () => {
        const manifest = JSON.parse(readFileSync(join(__dirname, '..', '..', '..', 'package.json'), 'utf8')) as { saycodeTerminalBrokerProtocol?: unknown }
        expect(manifest.saycodeTerminalBrokerProtocol).toBe(SCODE_PROTOCOL_VERSION)
    })

    it('buildsRequestsTheDesktopParsesAsTheSharedFixtureRequests', () => {
        const [claude, codex, codexWithPrompt, resume] = fixture.validRequests.map((entry) => entry.request)
        expect(buildScodeRequest({ kind: 'open', agent: 'claude' }, { cwd: '/Users/홍길동/work/앱', termProgram: 'iTerm.app' })).toEqual(claude)
        expect(buildScodeRequest({ kind: 'open', agent: 'codex' }, { cwd: '/home/dev/repo', termProgram: undefined })).toEqual(codex)
        expect(buildScodeRequest({ kind: 'open', agent: 'codex', prompt: '실패하는 테스트를 고쳐 줘\n로그도 정리해 줘' }, { cwd: '/Users/홍길동/work/앱', termProgram: 'iTerm.app' })).toEqual(codexWithPrompt)
        expect(buildScodeRequest({ kind: 'resume', sessionId: 'cmabc123_XY-z' }, { cwd: '/x', termProgram: 'Apple_Terminal' })).toEqual(resume)
    })

    it('dropsATerminalNameThatIsNotPlainPrintableText', () => {
        expect(buildScodeRequest({ kind: 'open', agent: 'claude' }, { cwd: '/x', termProgram: '\u001b[31mevil' })).toMatchObject({ terminal: { program: null } })
    })

    it('readsEveryEventInTheSharedFixture', () => {
        for (const { event, line } of fixture.events) expect(parseScodeEvent(line)).toEqual(event)
        expect(parseScodeEvent('{"v":2,"type":"ready"}')).toBe('protocol-version')
        expect(parseScodeEvent('nope')).toBe('protocol-version')
    })

    itUnixBroker('relaysProgressAndReturnsTheSessionTheDesktopStarted', async () => {
        const { userData, socketPath } = setup()
        const desktop = await startDesktop(socketPath, userData, (_request, socket) => {
            socket.write('{"v":1,"type":"progress","stage":"waiting-approval"}\n')
            socket.end('{"v":1,"type":"ready","sessionId":"s1","agent":"codex","happyHomeDir":"/Users/홍길동/.happy"}\n')
        })
        const d = deps(userData)
        expect(await requestFromDesktop(OPEN, d, new AbortController().signal)).toEqual({ kind: 'ready', sessionId: 's1', agent: 'codex', happyHomeDir: '/Users/홍길동/.happy' })
        expect(desktop.seen).toEqual([OPEN])
        expect(d.onProgress).toHaveBeenCalledWith('waiting-approval')
        expect(d.launchDesktop).not.toHaveBeenCalled()
    })

    itUnixBroker('returnsTheDesktopRefusalReason', async () => {
        const { userData, socketPath } = setup()
        await startDesktop(socketPath, userData, (_request, socket) => socket.end('{"v":1,"type":"refused","reason":"denied"}\n'))
        expect(await requestFromDesktop(OPEN, deps(userData), new AbortController().signal)).toEqual({ kind: 'refused', reason: 'denied' })
    })

    itUnixBroker('saysTheVersionsDifferWhenTheDesktopSpeaksAnotherVersion', async () => {
        const { userData, socketPath } = setup()
        await startDesktop(socketPath, userData, (_request, socket) => socket.end('{"v":2,"type":"ready"}\n'))
        expect(await requestFromDesktop(OPEN, deps(userData), new AbortController().signal)).toEqual({ kind: 'refused', reason: 'protocol-version' })
    })

    itUnixBroker('launchesTheDesktopOnceAndWaitsForItsBrokerWhenItIsNotRunning', async () => {
        const { userData, socketPath } = setup()
        const d = deps(userData, {
            launchDesktop: vi.fn(() => {
                setTimeout(() => { void startDesktop(socketPath, userData, (_request, socket) => socket.end('{"v":1,"type":"refused","reason":"not-signed-in"}\n')) }, 100)
            }),
        })
        expect(await requestFromDesktop(OPEN, d, new AbortController().signal)).toEqual({ kind: 'refused', reason: 'not-signed-in' })
        expect(d.launchDesktop).toHaveBeenCalledTimes(1)
        expect(d.launchDesktop).toHaveBeenCalledWith('/Applications/Saycode.app/Contents/MacOS/Saycode', 'darwin')
        expect(d.onProgress).toHaveBeenCalledWith('launching')
    })

    itUnixBroker('givesUpWhenTheDesktopNeverOpensItsBroker', async () => {
        const { userData } = setup()
        expect(await requestFromDesktop(OPEN, deps(userData, { desktopWaitMs: 150 }), new AbortController().signal)).toEqual({ kind: 'desktop-unavailable' })
    })

    itUnixBroker('treatsAStaleEndpointFileAsTheDesktopNotRunning', async () => {
        const { userData, socketPath } = setup()
        writeFileSync(join(userData, 'terminal-broker', 'endpoint.json'), JSON.stringify({ v: 1, socketPath }))
        const d = deps(userData, { desktopWaitMs: 150 })
        expect(await requestFromDesktop(OPEN, d, new AbortController().signal)).toEqual({ kind: 'desktop-unavailable' })
        expect(d.launchDesktop).toHaveBeenCalledTimes(1)
    })

    it('saysScodeIsNotInstalledWithoutTheDesktopShimEnvironment', async () => {
        expect(await requestFromDesktop(OPEN, deps('', { env: {} }), new AbortController().signal)).toEqual({ kind: 'not-installed' })
    })

    itUnixBroker('closesTheConnectionWhenCancelledSoTheDesktopDropsTheApproval', async () => {
        const { userData, socketPath } = setup()
        let closed = false
        await startDesktop(socketPath, userData, (_request, socket) => {
            socket.write('{"v":1,"type":"progress","stage":"waiting-approval"}\n')
            socket.on('close', () => { closed = true })
        })
        const controller = new AbortController()
        const d = deps(userData, { onProgress: vi.fn(() => controller.abort()) })
        expect(await requestFromDesktop(OPEN, d, controller.signal)).toEqual({ kind: 'cancelled' })
        await vi.waitFor(() => expect(closed).toBe(true))
    })
})

/**
 * Attaches the native Claude Code / Codex screen to a session the Desktop started (Saycode Desktop
 * specs/terminal-native-agent Phase 2·3). Codex attaches to the runner's endpoint; Claude to the terminal the runner
 * lends.
 */
import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import WebSocket from 'ws'
import { decodeTerminalAttachRecord } from '@/utils/terminalAttachEndpoint'
import { attachClaude } from './attachClaude'
import { attachCodex, CODEX_ATTACH_TOKEN_ENV } from './attachCodex'
import type { ScodeAgent } from './brokerClient'

export async function attachNativeScreen(session: { sessionId: string; agent: ScodeAgent; happyHomeDir: string; cliPath?: string }, korean: boolean): Promise<number> {
    const readRecord = async (path: string) => {
        const raw = await readFile(path, 'utf8')
        return process.platform === 'win32' ? JSON.stringify(decodeTerminalAttachRecord(raw, session.sessionId)) : raw
    }
    if (session.agent === 'codex') {
        return attachCodex(session, {
            readFile: readRecord,
            runCodex: (args, token) => new Promise((resolve) => {
                // docs/windows-child-processes.md rule 1; the screen shares this terminal's console, so nothing is hidden.
                const env = token ? { ...process.env, [CODEX_ATTACH_TOKEN_ENV]: token } : process.env
                const cliPath = session.cliPath ?? 'codex'
                const js = /\.[cm]?js$/i.test(cliPath)
                const child = spawn(js ? process.execPath : cliPath, js ? [cliPath, ...args] : args, { stdio: 'inherit', windowsHide: true, env })
                child.on('error', () => resolve(1))
                child.on('exit', (code, signal) => resolve(code ?? (signal ? 128 + 2 : 1)))
            }),
            write: (text) => { process.stdout.write(text) },
            korean,
        })
    }
    return attachClaude(session, {
        readFile: readRecord,
        connect: (socketPath, token) => (token
            ? new WebSocket(socketPath, { headers: { Authorization: `Bearer ${token}` } })
            : new WebSocket(`ws+unix://${socketPath}:/pty`)) as unknown as import('./attachClaude').ScreenConnection,
        terminal: {
            size: () => ({ cols: process.stdout.columns || 120, rows: process.stdout.rows || 40 }),
            onResize: (listener) => { process.stdout.on('resize', listener); return () => { process.stdout.off('resize', listener) } },
            setRaw: (raw) => {
                if (!process.stdin.isTTY) return
                process.stdin.setRawMode(raw)
                if (raw) process.stdin.resume(); else process.stdin.pause()
            },
            onInput: (listener) => { process.stdin.on('data', listener); return () => { process.stdin.off('data', listener) } },
            write: (data) => { process.stdout.write(data) },
        },
        write: (text) => { process.stdout.write(text) },
        korean,
    })
}

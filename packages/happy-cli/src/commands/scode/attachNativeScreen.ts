/**
 * Attaches the native Claude Code / Codex screen to a session the Desktop started (Saycode Desktop
 * specs/terminal-native-agent Phase 2·3). Codex attaches to the runner's endpoint; Claude to the terminal the runner
 * lends.
 */
import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import WebSocket from 'ws'
import { attachClaude } from './attachClaude'
import { attachCodex } from './attachCodex'
import type { ScodeAgent } from './brokerClient'

export async function attachNativeScreen(session: { sessionId: string; agent: ScodeAgent; happyHomeDir: string }, korean: boolean): Promise<number> {
    if (session.agent === 'codex') {
        return attachCodex(session, {
            readFile: (path) => readFile(path, 'utf8'),
            runCodex: (args) => new Promise((resolve) => {
                // docs/windows-child-processes.md rule 1; the screen shares this terminal's console, so nothing is hidden.
                const child = spawn('codex', args, { stdio: 'inherit', windowsHide: true })
                child.on('error', () => resolve(1))
                child.on('exit', (code, signal) => resolve(code ?? (signal ? 128 + 2 : 1)))
            }),
            write: (text) => { process.stdout.write(text) },
            korean,
        })
    }
    return attachClaude(session, {
        readFile: (path) => readFile(path, 'utf8'),
        connect: (socketPath) => new WebSocket(`ws+unix://${socketPath}:/pty`) as unknown as import('./attachClaude').ScreenConnection,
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

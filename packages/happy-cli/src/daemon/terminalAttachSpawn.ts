/**
 * The `terminalAttach` spawn option (Saycode Desktop specs/terminal-native-agent): the Desktop starts a session for
 * `scode`, and the runner opens the endpoint its native screen attaches to. Checked the same way on the legacy spawn
 * RPC and on the owned-spawn path.
 */
export const TERMINAL_ATTACH_ENV = 'HAPPY_TERMINAL_ATTACH'

export function assertTerminalAttachSpawn(input: { terminalAttach?: unknown; agent?: unknown; exitAfterFirstTurn?: unknown }): void {
    if (input.terminalAttach === undefined) return
    if (typeof input.terminalAttach !== 'boolean') throw new Error('Terminal attach must be a boolean')
    if (!input.terminalAttach) return
    if ((input.agent ?? 'claude') !== 'codex') throw new Error('Terminal attach is only supported for Codex')
    if (input.exitAfterFirstTurn) throw new Error('A run-once session has no terminal to attach')
}

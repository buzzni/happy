/**
 * The `terminalAttach` spawn option (Saycode Desktop specs/terminal-native-agent): the Desktop starts a session for
 * `scode`, and the runner lends its native screen. Accepted on the legacy spawn RPC only: the Desktop's owned-creation
 * schema does not carry it, so such a start takes the legacy path.
 */
export const TERMINAL_ATTACH_ENV = 'HAPPY_TERMINAL_ATTACH'

export function assertTerminalAttachSpawn(input: { terminalAttach?: unknown; agent?: unknown; exitAfterFirstTurn?: unknown }): void {
    if (input.terminalAttach === undefined) return
    if (typeof input.terminalAttach !== 'boolean') throw new Error('Terminal attach must be a boolean')
    if (!input.terminalAttach) return
    const agent = input.agent ?? 'claude'
    if (agent !== 'codex' && agent !== 'claude') throw new Error('Terminal attach is only supported for Claude and Codex')
    if (input.exitAfterFirstTurn) throw new Error('A run-once session has no terminal to attach')
}

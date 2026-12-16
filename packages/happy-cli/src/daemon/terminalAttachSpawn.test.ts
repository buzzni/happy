import { describe, expect, it } from 'vitest'
import { assertTerminalAttachSpawn } from './terminalAttachSpawn'

describe('assertTerminalAttachSpawn (Saycode Desktop specs/terminal-native-agent T10)', () => {
    it('acceptsAnAbsentOrFalseOptionForAnyAgent', () => {
        expect(() => assertTerminalAttachSpawn({ agent: 'claude' })).not.toThrow()
        expect(() => assertTerminalAttachSpawn({ terminalAttach: false, agent: 'gemini' })).not.toThrow()
    })

    it('acceptsItForClaudeAndCodexSessions', () => {
        expect(() => assertTerminalAttachSpawn({ terminalAttach: true, agent: 'codex' })).not.toThrow()
        expect(() => assertTerminalAttachSpawn({ terminalAttach: true, agent: 'claude' })).not.toThrow()
        expect(() => assertTerminalAttachSpawn({ terminalAttach: true })).not.toThrow()
    })

    it.each([
        [{ terminalAttach: 'yes', agent: 'codex' }, 'must be a boolean'],
        [{ terminalAttach: true, agent: 'gemini' }, 'only supported for Claude and Codex'],
        [{ terminalAttach: true, agent: 'codex', exitAfterFirstTurn: true }, 'run-once session'],
    ])('refuses %j', (input, message) => {
        expect(() => assertTerminalAttachSpawn(input)).toThrow(message)
    })
})

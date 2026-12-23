import { describe, expect, it } from 'vitest'
import { daemonStartCommand, resolveDaemonPreset } from './mcpConfigPresets'

describe('resolveDaemonPreset', () => {
    it('resolves the fixed MCP and trusted Studio addresses together', () => {
        expect(resolveDaemonPreset('saycode')).toEqual({
            mcpConfigUrl: 'https://saycode.ai/api/me/mcp-config',
            studioOrigin: 'https://saycode.ai',
        })
    })

    it('shouldReturnUndefinedForUnknownPreset', () => {
        expect(resolveDaemonPreset('does-not-exist')).toBeUndefined()
    })
})

// The preset saves saycode.ai as this PC's MCP address, so a PC of a company or self-hosted server must not be told to use it.
describe('daemonStartCommand', () => {
    it.each(['https://saycode.ai', 'https://saycode.ai/'])('starts a PC of the cloud with its preset (%s)', (serverUrl) => {
        expect(daemonStartCommand(serverUrl)).toBe('happy daemon start saycode')
    })

    it.each(['https://studio.example.co.kr', 'https://saycode.ai.example.com', 'http://saycode.ai', 'http://127.0.0.1:3005', 'not a url'])('leaves the preset out for any other server (%s)', (serverUrl) => {
        expect(daemonStartCommand(serverUrl)).toBe('happy daemon start')
    })
})

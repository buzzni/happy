import { expect, it } from 'vitest'
import { claudeLaunchMcpServers, consumeLaunchMcpServersSeed, LAUNCH_MCP_SERVERS_ENV } from './launchMcpServers'
import { sayUseApproves, isSayUseTurn } from './sayUseApproval'

const entry = { transport: 'http', extensionId: 'buzzni.computer-control', url: 'http://127.0.0.1:34567/mcp',
    headers: { Authorization: 'Bearer ' + 'a'.repeat(43) } }
function fromLaunch(overrides = {}) {
    return consumeLaunchMcpServersSeed({ [LAUNCH_MCP_SERVERS_ENV]: JSON.stringify({ say_use: { ...entry, ...overrides } }) })
}
it('Say Use only delegates six tools on the actual launch binding', () => {
    const server = claudeLaunchMcpServers(fromLaunch()).say_use
    for (const name of ['find_apps','open_app','read_state','run_batch','request_takeover','finish']) {
        expect(sayUseApproves(server, name)).toBe(true)
    }
    expect(sayUseApproves(server, 'run_batch_extra')).toBe(false)
    expect(sayUseApproves(structuredClone(server), 'run_batch')).toBe(false)
    expect(sayUseApproves(claudeLaunchMcpServers(structuredClone(fromLaunch())).say_use, 'run_batch')).toBe(false)
})
it.each([{ extensionId: 'another.extension' }, { url: 'https://example.org/mcp' }, { url: 'http://127.0.0.1:123/mcp?x' },
    { headers: {} }, { featureId: 'saymi' }])('Say Use refuses other launch sources %#', override => {
    expect(sayUseApproves(claudeLaunchMcpServers(fromLaunch(override)).say_use, 'run_batch')).toBe(false)
})

it('Say Use requires a direct turn, never an unattended, mixed, channel, or restricted batch', () => {
    const batch = { items: [{ attendance: 'human' }], mode: { permissionMode: 'default' } }
    expect(isSayUseTurn(batch)).toBe(true)
    for (const attendance of ['unattended', 'automatic']) {
        expect(isSayUseTurn({ ...batch, items: [...batch.items, { attendance }] })).toBe(false)
    }
    expect(isSayUseTurn({ ...batch, channelRequestId: 'channel' })).toBe(false)
    for (const permissionMode of ['plan', 'read-only', 'safe-yolo']) expect(isSayUseTurn({ ...batch, mode: { permissionMode } })).toBe(false)
    expect(isSayUseTurn({ ...batch, items: [] })).toBe(false)
})

import type { LaunchMcpServer } from './launchMcpServers'
import { currentIntegrationRule, integrationAllowed } from '@/integrationPolicy/rule'

// Only the daemon's one-shot launch entries can confer this property. A config reload,
// a same-name override or a serialized copy must not inherit it.
const issued = new WeakSet<object>()
const bindings = new WeakSet<object>()
const tools = new Set(['find_apps', 'open_app', 'read_state', 'run_batch', 'request_takeover', 'finish'])

export function noteSayUseLaunch(server?: LaunchMcpServer): void {
    if (server?.transport !== 'http' || server.extensionId !== 'buzzni.computer-control' || server.featureId !== undefined) return
    if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/mcp$/.test(server.url)) return
    if (!server.headers || Object.keys(server.headers).length !== 1 || !/^Bearer [\w-]{43}$/.test(server.headers.Authorization ?? '')) return
    issued.add(server)
}

export function bindSayUse<T extends Record<string, unknown>>(source: LaunchMcpServer | undefined, servers: T): T {
    const entry = servers.say_use
    if (source && issued.has(source) && entry && typeof entry === 'object') bindings.add(entry)
    return servers
}

export function sayUseApproves(server: unknown, tool: string | undefined): boolean {
    return !!server && typeof server === 'object' && bindings.has(server) && !!tool && tools.has(tool)
        && integrationAllowed(currentIntegrationRule(), 'extension:buzzni.computer-control')
}

/** Snapshot when dequeued. Receiving a human message later must not upgrade a running channel turn. */
export function isSayUseTurn(batch: {
    items?: readonly { attendance?: string }[]
    channelRequestId?: string
    allUnattended?: boolean
    mode: { permissionMode?: string }
}): boolean {
    return !batch.allUnattended && batch.channelRequestId === undefined && !!batch.items?.length
        && batch.items.every(item => item.attendance === undefined || item.attendance === 'human')
        && ['default', 'acceptEdits', 'yolo', 'bypassPermissions'].includes(batch.mode.permissionMode ?? '')
}

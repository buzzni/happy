import { toolResultText } from '../../claude/utils/toolResultText'

/** A metadata-only search receipt enables the desktop to fetch fresh authorized targets.
 * Never expose other MCP tool results through this path. */
export function isSeiDiscoveryMcpInvocation(value: { server?: unknown; tool?: unknown } | undefined): boolean {
    return value?.server === 'saycode' && value.tool === 'search_sei_projects'
}

export function seiDiscoveryMcpResult(value: unknown, error: unknown) {
    if (error !== undefined && error !== null) return { text: '', isError: true }
    if (!value || typeof value !== 'object') return undefined
    const result = 'Ok' in value ? value.Ok : value
    if (!result || typeof result !== 'object' || !('content' in result)) return undefined
    return toolResultText(result.content, 'isError' in result && result.isError === true)
}

// The connector owns provider normalization. Retain opaque source references, never message bodies.
type Window = { source: string; after: number; until: number }
type Read = (request: Window & { cursor?: string }) => Promise<unknown>
type Access = () => Promise<boolean>
function record(x: unknown): x is Record<string, unknown> {
  return !!x && typeof x === 'object' && !Array.isArray(x)
}

export async function collectWorkflowItems(window: Window, access: Access, read: Read) {
  const { after, until, source } = window
  if (!Number.isSafeInteger(after) || !Number.isSafeInteger(until) || after < 0 || until <= after || !source) {
    throw Error('invalid window')
  }
  const items = new Set<string>()
  const visited = new Set<string>()
  let cursor: string | undefined
  for (;;) {
    if (await access() !== true) throw Error('access')
    const page = await read({ source, after, until, cursor })
    if (await access() !== true) throw Error('access')
    if (!record(page) || page.source !== source || !Array.isArray(page.items) || page.items.length > 200) throw Error('page')
    for (const item of page.items) {
      if (!record(item) || typeof item.id !== 'string' || !item.id.trim() || item.id.length > 256 ||
          typeof item.micros !== 'string' || !/^[0-9]{1,20}$/.test(item.micros)) throw Error('item')
      if (item.kind === 'reply' || item.kind === 'bot' || item.kind === 'edited') continue
      if (item.kind !== 'original') throw Error('kind')
      const time = BigInt(item.micros)
      if (time > BigInt(after) * 1000n && time <= BigInt(until) * 1000n) items.add(item.id)
    }
    if (page.next === null) return [...items]
    if (typeof page.next !== 'string' || !page.next.trim() || page.next.length > 512 ||
        visited.size >= 100 || visited.has(page.next)) throw Error('cursor')
    cursor = page.next
    visited.add(cursor)
  }
}

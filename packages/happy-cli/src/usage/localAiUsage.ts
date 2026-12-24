/**
 * Token counts of the Claude Code and Codex conversations a member runs on their own, outside Saycode, read from the
 * session records those tools keep on this PC (aplus specs/member-direct-usage). Only the counts, the model, the time
 * and the provider's own ids leave a record: prompts, answers, titles and folders are never returned or stored.
 */
import { createHash } from 'node:crypto'
import { open, mkdir, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { logger } from '@/ui/logger'

export type LocalAiUsageEvent = {
  tool: 'claude' | 'codex'
  /** The provider's id of the response (Claude `message.id`, Codex `response_id`); Studio counts each once. */
  id: string
  session: string
  at: number
  model: string | null
  input: number; output: number; cacheRead: number; cacheWrite: number
}

/** What earlier lines of a file said that later lines depend on. */
type FileContext = { origin?: string; model?: string }
type FileState = FileContext & { offset: number }
type State = { since: number; files: Record<string, FileState> }
type LineReader = (line: string, context: FileContext) => LocalAiUsageEvent | null

/** A conversation Saycode runs itself is already in its usage ledger. */
const SAYCODE_ORIGINS = new Set(['remote_mobile', 'happy-codex', 'happy-codex-side'])
/** Studio never changes a response it has counted, so one that is still being written has to wait. */
const SETTLE_MS = 2 * 60_000
/** Studio takes 500 events and 256 KB in one request. */
const MAX_EVENTS = 300
const CHUNK_BYTES = 256 * 1024
/** Longer rows carry attachments, not usage. */
const MAX_ROW_BYTES = 8 * 1024 * 1024
const NEWLINE = 10
const COUNTS = ['input', 'output', 'cacheRead', 'cacheWrite'] as const

const count = (value: unknown): number => (Number.isSafeInteger(value) && (value as number) > 0 ? value as number : 0)

const readClaudeLine: LineReader = (line, context) => {
  if (!line.includes('"assistant"') || !line.includes('"usage"')) return null
  const record = JSON.parse(line)
  const message = record.message
  if (record.type !== 'assistant' || !message?.id || !message.usage || message.model === '<synthetic>') return null
  context.origin = record.entrypoint
  const { usage } = message
  return {
    tool: 'claude', id: message.id, session: record.sessionId, at: Date.parse(record.timestamp), model: message.model ?? null,
    input: count(usage.input_tokens), output: count(usage.output_tokens),
    cacheRead: count(usage.cache_read_input_tokens), cacheWrite: count(usage.cache_creation_input_tokens),
  }
}

const readCodexLine: LineReader = (line, context) => {
  if (!/"(session_meta|turn_context|token_usage_record)"/.test(line)) return null
  const { type, payload, timestamp } = JSON.parse(line)
  if (type === 'session_meta') context.origin ??= payload.originator
  else if (type === 'turn_context') context.model = payload.model ?? context.model
  else if (type === 'token_usage_record' && payload.response_id && payload.usage) {
    // Codex counts cached tokens inside input_tokens; the ledger keeps the buckets separate, as Claude reports them.
    const cacheRead = count(payload.usage.cached_input_tokens)
    const cacheWrite = count(payload.usage.cache_write_input_tokens)
    return {
      tool: 'codex', id: payload.response_id, session: payload.session_id, at: Date.parse(timestamp), model: context.model ?? null,
      input: count(payload.usage.input_tokens - cacheRead - cacheWrite), output: count(payload.usage.output_tokens), cacheRead, cacheWrite,
    }
  }
  return null
}

/** Calls `onLine` with each complete line from `offset` and where it starts; returns the offset after the last one. */
async function readLines(path: string, offset: number, onLine: (line: string, start: number) => void): Promise<number> {
  const handle = await open(path, 'r')
  try {
    let position = offset, lineStart = offset, pending: Buffer[] = [], pendingBytes = 0
    for (;;) {
      const { bytesRead, buffer } = await handle.read(Buffer.allocUnsafe(CHUNK_BYTES), 0, CHUNK_BYTES, position)
      if (!bytesRead) return lineStart
      const chunk = buffer.subarray(0, bytesRead)
      let from = 0
      for (let end: number; (end = chunk.indexOf(NEWLINE, from)) !== -1; from = end + 1) {
        if (pendingBytes + end - from <= MAX_ROW_BYTES) onLine(Buffer.concat([...pending, chunk.subarray(from, end)]).toString('utf8'), lineStart)
        pending = []; pendingBytes = 0
        lineStart = position + end + 1
      }
      pendingBytes += bytesRead - from
      if (pendingBytes <= MAX_ROW_BYTES) pending.push(chunk.subarray(from))
      else pending = []
      position += bytesRead
    }
  } finally {
    await handle.close()
  }
}

/** Session records changed since `since`; a folder or file that is gone or locked is left out. */
async function changedRecords(root: string, since: number): Promise<Array<{ path: string; size: number }>> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true }).catch(() => [])
  const records: Array<{ path: string; size: number }> = []
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue
    const path = join(entry.parentPath, entry.name)
    const info = await stat(path).catch(() => null)
    if (info && info.mtimeMs >= since) records.push({ path, size: info.size })
  }
  return records
}

/** Reads what is new in one record: the responses that are complete, and where the next run has to start. */
async function readRecord(path: string, known: FileState, readLine: LineReader, since: number, now: number): Promise<{ events: LocalAiUsageEvent[]; next: FileState }> {
  const context: FileContext = { origin: known.origin, model: known.model }
  const responses = new Map<string, { event: LocalAiUsageEvent; latest: number; start: FileState }>()
  const end = await readLines(path, known.offset, (line, start) => {
    const before = { ...context, offset: start }
    let event: LocalAiUsageEvent | null
    try { event = readLine(line, context) } catch { return }
    if (!event || !event.session || !(event.at >= since) || SAYCODE_ORIGINS.has(context.origin ?? '')) return
    const seen = responses.get(event.id)
    if (!seen) { responses.set(event.id, { event, latest: event.at, start: before }); return }
    // A response is written again as it grows.
    seen.latest = Math.max(seen.latest, event.at)
    for (const key of COUNTS) seen.event[key] = Math.max(seen.event[key], event[key])
  })
  const all = [...responses.values()]
  const growing = all.filter(({ latest }) => now - latest < SETTLE_MS)
  return {
    events: all.filter(({ latest }) => now - latest >= SETTLE_MS).map(({ event }) => event),
    // Map keeps the order of the file, so the first one still growing is where the next run starts.
    next: growing[0]?.start ?? { ...context, offset: end },
  }
}

export function createLocalAiUsageCollector(deps: { claudeDir: string; codexDir: string; statePath: string; now?: () => number }) {
  const now = deps.now ?? Date.now
  const sources = [
    { root: join(deps.claudeDir, 'projects'), readLine: readClaudeLine },
    { root: join(deps.codexDir, 'sessions'), readLine: readCodexLine },
  ]

  async function load(since: number): Promise<State> {
    try {
      const state = JSON.parse(await readFile(deps.statePath, 'utf8')) as State
      if (state.since === since && state.files) return state
    } catch { /* first run, or a file that cannot be read: Studio drops what it already has */ }
    return { since, files: {} }
  }

  async function save(state: State): Promise<void> {
    await mkdir(dirname(deps.statePath), { recursive: true, mode: 0o700 })
    await writeFile(`${deps.statePath}.tmp`, JSON.stringify(state), { mode: 0o600 })
    await rename(`${deps.statePath}.tmp`, deps.statePath)
  }

  return {
    /**
     * Sends every complete response since `since`. `send` answers whether Studio took the events; what it did not take
     * is read again next time.
     */
    async collect({ since, send }: { since: number; send: (events: LocalAiUsageEvent[]) => Promise<boolean> }): Promise<void> {
      const previous = await load(since)
      const state: State = { since, files: {} }
      let waiting: LocalAiUsageEvent[] = []
      let read: Record<string, FileState> = {}
      let refused = false
      const flush = async () => {
        while (waiting.length && !refused) {
          if (await send(waiting.slice(0, MAX_EVENTS))) waiting = waiting.slice(MAX_EVENTS)
          else refused = true
        }
        if (!refused) Object.assign(state.files, read)
        read = {}
      }
      for (const { root, readLine } of sources) {
        for (const { path, size } of await changedRecords(root, since)) {
          const key = createHash('sha256').update(path).digest('hex')
          const known = previous.files[key] && previous.files[key].offset <= size ? previous.files[key] : { offset: 0 }
          state.files[key] = known
          if (refused || known.offset === size) continue
          try {
            const { events, next } = await readRecord(path, known, readLine, since, now())
            waiting.push(...events)
            read[key] = next
          } catch (error) {
            logger.debug(`[member-usage] could not read a session record: ${(error as NodeJS.ErrnoException).code ?? (error as Error).name}`)
          }
          if (waiting.length >= MAX_EVENTS) await flush()
        }
      }
      await flush()
      await save(state)
    },
  }
}

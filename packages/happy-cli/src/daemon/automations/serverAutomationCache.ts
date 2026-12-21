import { createHash } from 'node:crypto'
import { chmodSync, closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import tweetnacl from 'tweetnacl'
import {
  AUTHENTICATED_ENVELOPE_BYTES,
  AUTHENTICATED_ENVELOPE_VERSION,
  openAutomationPayloadForMachine,
  openSessionFollowupPayloadForMachine,
  type AutomationCryptoAdapter,
  type AutomationPayload,
  type AutomationExecutionQuestionIdentity,
  type MachinePayloadOpening,
  type SessionFollowupDaemon,
  type SessionFollowupPayload,
} from '@slopus/happy-wire'
import { judgePayload, type PayloadTrust } from './payloadTrust'

const PAYLOAD_MAX_BYTES = 128 * 1024
const ENVELOPE_BYTES = 1 + tweetnacl.box.publicKeyLength + tweetnacl.box.nonceLength
  + tweetnacl.box.overheadLength + tweetnacl.secretbox.keyLength

export interface EncryptedServerAutomation {
  automationId: string
  revision: number
  generation: number
  payloadVersion: 1 | 4 | 6
  payloadCiphertext: string
  machineKeyVersion: number
  machineKeyEnvelope: string
  paused: boolean
  migrationPending?: boolean
  enabledAt: number
  runRequestedAt?: number | null
}

export interface ServerAutomationCacheState {
  cursor: bigint
  serverTime: number
  syncedAt: number
  automations: EncryptedServerAutomation[]
  pendingAcknowledgements: Array<{ automationId: string; revision: number }>
  pendingCancellations?: EncryptedServerAutomation[]
  /**
   * 서버가 `automation-missed-record` 를 받는다고 마지막 sync 에서 알렸다(scheduled-missed-run-policy).
   * 구 서버는 그 이벤트에 ack 하지 않으므로, 이게 없으면 놓친 회차를 기록하려고 기다리지 않는다.
   */
  missedRunRecord?: boolean
  /**
   * 서버가 claim 의 `catchUp`(늦은 1회 실행, 상한 8일)을 받는다고 마지막 sync 에서 알렸다(scheduled-missed-run-policy R11).
   * 구 서버는 그 필드를 무시하고 늦은 회차를 거절하므로, 이게 없으면 `돌아오면 1회 실행`을 기본 규칙으로 처리한다.
   */
  catchUpClaim?: boolean
}

export type ServerAutomationPayload = AutomationPayload

export interface ServerAutomationCache {
  read(): ServerAutomationCacheState
  resetCursor?(): void
  applySync(value: unknown): { nextSeq: bigint; acknowledgements: Array<{ automationId: string; revision: number }> }
  markAcknowledged(items: Array<{ automationId: string; revision: number; machineKeyVersion?: number }>): void
  markCancelled?(items: Array<{ automationId: string; revision: number }>): void
}

function fail(): never {
  throw new Error('automation-sync-invalid')
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail()
  return value as Record<string, unknown>
}

function nonEmptyString(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) fail()
  return value
}

function positiveInteger(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) fail()
  return value as number
}

function timestamp(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) fail()
  return value as number
}

function sequence(value: unknown): bigint {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) fail()
  return BigInt(value)
}

function base64(value: unknown, maxBytes: number, exactBytes?: number): string {
  const encoded = nonEmptyString(value)
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) fail()
  const decoded = Buffer.from(encoded, 'base64')
  if (decoded.length > maxBytes || (exactBytes !== undefined && decoded.length !== exactBytes)) fail()
  return encoded
}

function parseUpsert(row: Record<string, unknown>, isolated = false): EncryptedServerAutomation {
  if (row.kind !== 'UPSERT' || (row.payloadVersion !== 1 && row.payloadVersion !== 4 && !(isolated && row.payloadVersion === 6)) || typeof row.paused !== 'boolean') fail()
  const payloadCiphertext = base64(row.payloadCiphertext, PAYLOAD_MAX_BYTES)
  const machineKeyEnvelope = base64(row.machineKeyEnvelope, AUTHENTICATED_ENVELOPE_BYTES)
  const envelope = Buffer.from(machineKeyEnvelope, 'base64')
  const anonymous = envelope.length === ENVELOPE_BYTES && envelope[0] === 1
  const authenticated = envelope.length === AUTHENTICATED_ENVELOPE_BYTES && envelope[0] === AUTHENTICATED_ENVELOPE_VERSION
  if (Buffer.from(payloadCiphertext, 'base64')[0] !== 1 || !(anonymous || authenticated)) fail()
  return {
    automationId: nonEmptyString(row.automationId),
    revision: positiveInteger(row.revision),
    generation: positiveInteger(row.generation),
    payloadVersion: row.payloadVersion,
    payloadCiphertext,
    machineKeyVersion: positiveInteger(row.machineKeyVersion),
    machineKeyEnvelope,
    paused: row.paused,
    migrationPending: row.migrationPending === true,
    enabledAt: timestamp(row.enabledAt),
    runRequestedAt: row.runRequestedAt === null || row.runRequestedAt === undefined
      ? null
      : timestamp(row.runRequestedAt),
  }
}

function readState(filePath: string, isolated = false): ServerAutomationCacheState {
  let raw: string
  try {
    raw = readFileSync(filePath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { cursor: 0n, serverTime: 0, syncedAt: 0, automations: [], pendingAcknowledgements: [], missedRunRecord: false, catchUpClaim: false }
    }
    throw error
  }
  try {
    const disk = object(JSON.parse(raw))
    if (disk.version !== (isolated ? 2 : 1) || isolated && disk.isolatedContext !== true
      || !Array.isArray(disk.automations) || !Array.isArray(disk.pendingAcknowledgements)) throw new Error()
    const unsupportedIds = new Set<string>()
    const supportedEntries = (entries: unknown[]): EncryptedServerAutomation[] => entries.flatMap(entry => {
      const row = object(entry)
      if (row.payloadVersion !== 5) return [parseUpsert({ ...row, kind: 'UPSERT' }, isolated)]
      const retired = parseUpsert({ ...row, payloadVersion: 4, kind: 'UPSERT' })
      unsupportedIds.add(retired.automationId)
      return []
    })
    const state = {
      cursor: disk.conversationSync === true && disk.chatLifecycleSync === true ? sequence(disk.cursor) : 0n,
      serverTime: timestamp(disk.serverTime),
      syncedAt: timestamp(disk.syncedAt),
      automations: supportedEntries(disk.automations),
      pendingAcknowledgements: disk.pendingAcknowledgements.map((entry) => {
        const row = object(entry)
        return { automationId: nonEmptyString(row.automationId), revision: positiveInteger(row.revision) }
      }),
      pendingCancellations: disk.pendingCancellations === undefined ? [] : (() => {
        if (!Array.isArray(disk.pendingCancellations)) fail()
        return supportedEntries(disk.pendingCancellations)
      })(),
      missedRunRecord: disk.missedRunRecord === true,
      catchUpClaim: disk.catchUpClaim === true,
    }
    if (unsupportedIds.size || disk.reservationSync === true) {
      const backup = `${filePath}.unsupported-v5.${createHash('sha256').update(raw).digest('hex').slice(0, 16)}.json`
      try { writeFileSync(backup, raw, { encoding: 'utf8', mode: 0o600, flag: 'wx' }) }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || readFileSync(backup, 'utf8') !== raw) throw error
      }
      chmodSync(backup, 0o600)
      const backupFd = openSync(backup, 'r+')
      try { fsyncSync(backupFd) } finally { closeSync(backupFd) }
      if (process.platform !== 'win32') {
        const directoryFd = openSync(path.dirname(backup), 'r')
        try { fsyncSync(directoryFd) } finally { closeSync(directoryFd) }
      }
      state.cursor = 0n
      state.pendingAcknowledgements = state.pendingAcknowledgements.filter(row => !unsupportedIds.has(row.automationId))
      persist(filePath, state, isolated)
    }
    chmodSync(filePath, 0o600)
    return state
  } catch {
    throw new Error('automation-cache-invalid')
  }
}

function persist(filePath: string, state: ServerAutomationCacheState, isolated = false): void {
  mkdirSync(path.dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, JSON.stringify({
    version: isolated ? 2 : 1,
    ...(isolated ? { isolatedContext: true } : {}),
    conversationSync: true,
    chatLifecycleSync: true,
    cursor: state.cursor.toString(),
    serverTime: state.serverTime,
    syncedAt: state.syncedAt,
    automations: state.automations,
    pendingAcknowledgements: state.pendingAcknowledgements,
    pendingCancellations: state.pendingCancellations ?? [],
    missedRunRecord: state.missedRunRecord === true,
    catchUpClaim: state.catchUpClaim === true,
  }), { encoding: 'utf8', mode: 0o600 })
  renameSync(tmp, filePath)
  chmodSync(filePath, 0o600)
}

/** A different on-disk format is required for v6. Use a separate file; neither format migrates or overwrites the other. */
export function createServerAutomationCache(options: { filePath: string; now?: () => number; format?: 'isolated-v6' }): ServerAutomationCache {
  const isolated = options.format === 'isolated-v6'
  return {
    read: () => readState(options.filePath, isolated),
    resetCursor() {
      const current = readState(options.filePath, isolated)
      persist(options.filePath, { ...current, cursor: 0n }, isolated)
    },
    applySync(value) {
      const response = object(value)
      const serverTime = timestamp(response.serverTime)
      const nextSeq = sequence(response.nextSeq)
      if (!Array.isArray(response.changes)) fail()
      const current = readState(options.filePath, isolated)
      if (nextSeq < current.cursor) fail()

      const byId = new Map(current.automations.map((automation) => [automation.automationId, automation]))
      const cancellations = new Map((current.pendingCancellations ?? []).map(row => [row.automationId, row]))
      const acknowledgements = new Map(current.pendingAcknowledgements.map((item) => [item.automationId, item.revision]))
      let previousSeq = current.cursor
      for (const value of response.changes) {
        const row = object(value)
        const seq = sequence(row.seq)
        if (seq <= previousSeq || seq > nextSeq) fail()
        previousSeq = seq
        const automationId = nonEmptyString(row.automationId)
        const revision = positiveInteger(row.revision)
        positiveInteger(row.generation)
        const existing = byId.get(automationId)
        if (row.kind === 'TOMBSTONE') {
          if (row.chatDeleted === true) {
            const cancelled = parseUpsert({ ...row, kind: 'UPSERT' }, isolated)
            if ((cancellations.get(automationId)?.revision ?? 0) <= revision) cancellations.set(automationId, cancelled)
          }
          if (!existing || revision >= existing.revision) byId.delete(automationId)
          if ((acknowledgements.get(automationId) ?? 0) <= revision) acknowledgements.delete(automationId)
          continue
        }
        const upsert = parseUpsert(row, isolated)
        if (!existing || upsert.revision > existing.revision
          || (upsert.revision === existing.revision && upsert.generation === existing.generation
            && upsert.machineKeyVersion > existing.machineKeyVersion)) byId.set(automationId, upsert)
        acknowledgements.set(automationId, Math.max(acknowledgements.get(automationId) ?? 0, revision))
      }

      const pendingAcknowledgements = [...acknowledgements]
        .map(([automationId, revision]) => ({ automationId, revision }))
      persist(options.filePath, {
        cursor: nextSeq,
        serverTime,
        syncedAt: (options.now ?? Date.now)(),
        automations: [...byId.values()],
        pendingAcknowledgements,
        pendingCancellations: [...cancellations.values()],
        missedRunRecord: response.missedRunRecord === 1,
        catchUpClaim: response.catchUpClaim === 1,
      }, isolated)
      return {
        nextSeq,
        acknowledgements: pendingAcknowledgements,
      }
    },
    markCancelled(items) {
      const state = readState(options.filePath, isolated)
      const completed = new Map(items.map(row => [row.automationId, row.revision]))
      persist(options.filePath, { ...state, pendingCancellations: (state.pendingCancellations ?? []).filter(row => (completed.get(row.automationId) ?? 0) < row.revision) }, isolated)
    },
    markAcknowledged(items) {
      const state = readState(options.filePath, isolated)
      const keys = new Map(state.automations.map(row => [row.automationId, row.machineKeyVersion]))
      const acknowledged = new Map(items.filter(item => item.machineKeyVersion === undefined
        || item.machineKeyVersion === keys.get(item.automationId)).map(item => [item.automationId, item.revision]))
      const pendingAcknowledgements = state.pendingAcknowledgements.filter((item) => (
        (acknowledged.get(item.automationId) ?? 0) < item.revision
      ))
      if (pendingAcknowledgements.length === state.pendingAcknowledgements.length) return
      persist(options.filePath, { ...state, pendingAcknowledgements }, isolated)
    },
  }
}

/** tweetnacl behind the wire's adapter; the daemon only ever opens with it. */
const machineCrypto: AutomationCryptoAdapter = {
  randomBytes: (length) => tweetnacl.randomBytes(length),
  secretBoxSeal: (plaintext, key) => {
    const nonce = tweetnacl.randomBytes(tweetnacl.secretbox.nonceLength)
    return new Uint8Array([...nonce, ...tweetnacl.secretbox(plaintext, nonce, key)])
  },
  secretBoxOpen: (bundle, key) => tweetnacl.secretbox.open(
    bundle.subarray(tweetnacl.secretbox.nonceLength), bundle.subarray(0, tweetnacl.secretbox.nonceLength), key,
  ),
  boxSeal: (plaintext, publicKey) => {
    const ephemeral = tweetnacl.box.keyPair()
    const nonce = tweetnacl.randomBytes(tweetnacl.box.nonceLength)
    return new Uint8Array([...ephemeral.publicKey, ...nonce, ...tweetnacl.box(plaintext, nonce, publicKey, ephemeral.secretKey)])
  },
  boxOpen: (bundle, secretKey) => tweetnacl.box.open(
    bundle.subarray(tweetnacl.box.publicKeyLength + tweetnacl.box.nonceLength),
    bundle.subarray(tweetnacl.box.publicKeyLength, tweetnacl.box.publicKeyLength + tweetnacl.box.nonceLength),
    bundle.subarray(0, tweetnacl.box.publicKeyLength),
    secretKey,
  ),
  sha256: async (value) => new Uint8Array(createHash('sha256').update(value).digest()),
  encodeBase64: (value) => Buffer.from(value).toString('base64'),
  decodeBase64: (value) => new Uint8Array(Buffer.from(value, 'base64')),
}

export function openServerAutomationPayload(
  automation: EncryptedServerAutomation,
  machineSecretKey: Uint8Array,
  questionIdentity?: AutomationExecutionQuestionIdentity,
): MachinePayloadOpening<ServerAutomationPayload> {
  return openAutomationPayloadForMachine({
    payloadVersion: automation.payloadVersion,
    payloadCiphertext: automation.payloadCiphertext,
    machineKeyEnvelope: automation.machineKeyEnvelope,
    recipientSecretKey: machineSecretKey,
    crypto: machineCrypto,
    questionIdentity,
  })
}

export function openSessionFollowupDaemonPayload(
  followup: SessionFollowupDaemon,
  machineSecretKey: Uint8Array,
): MachinePayloadOpening<SessionFollowupPayload> {
  return openSessionFollowupPayloadForMachine({
    payloadVersion: 1,
    payloadCiphertext: followup.payloadCiphertext,
    machineKeyEnvelope: followup.machineKeyEnvelope,
    recipientSecretKey: machineSecretKey,
    crypto: machineCrypto,
  })
}

interface TrustedPayloadInput {
  machineSecretKey: Uint8Array
  trust: PayloadTrust
  machineId: string
  questionIdentity?: AutomationExecutionQuestionIdentity
  /** Called when compat runs an anonymous payload, so it can be recorded (R14). */
  onUnauthenticated?: () => void
}

/**
 * aplus-dev-studio specs/e2ee-machine-control-boundary R13/R14 — the payload
 * this daemon may run, or an Error named by the refusal code. A sender-sealed
 * automation must have been sealed for this machine.
 */
export function trustedServerAutomationPayload(
  automation: EncryptedServerAutomation,
  input: TrustedPayloadInput,
): ServerAutomationPayload {
  const verdict = judgePayload({
    trust: input.trust,
    opening: openServerAutomationPayload(automation, input.machineSecretKey, input.questionIdentity),
    contextMatches: (payload) => payload.seal?.machineId === input.machineId,
  })
  if (!verdict.run) throw new Error(verdict.code)
  if (!verdict.authenticated) input.onUnauthenticated?.()
  return verdict.payload
}

/** As trustedServerAutomationPayload; a sender-sealed follow-up must name this machine, its project and its session. */
export function trustedSessionFollowupPayload(
  followup: SessionFollowupDaemon,
  input: TrustedPayloadInput,
): SessionFollowupPayload {
  const verdict = judgePayload({
    trust: input.trust,
    opening: openSessionFollowupDaemonPayload(followup, input.machineSecretKey),
    contextMatches: (payload) => payload.seal?.machineId === input.machineId
      && payload.seal.projectId === followup.projectId
      && payload.seal.sessionId === followup.sessionId,
  })
  if (!verdict.run) throw new Error(verdict.code)
  if (!verdict.authenticated) input.onUnauthenticated?.()
  return verdict.payload
}

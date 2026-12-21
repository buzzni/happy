import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import nacl from 'tweetnacl';
import * as z from 'zod';
import { automationTargetSchema, decryptAutomationPayload, encryptAutomationPayload, openAutomationPayloadForMachine,
  scheduledManagementAutomationSchema, scheduledTaskToolRequestSchema, type AutomationCryptoAdapter, type AutomationPublic, type AutomationPayload, type ScheduledManagementRequest } from '@slopus/happy-wire';
import { readLocalHappyAgentCredentials } from '@/resume/localHappyAgentAuth';
import { configuration } from '@/configuration';
import { decodeBase64, decryptLegacy, decryptWithDataKey } from '@/api/encryption';
import { refreshMcpCallerGrantIfExpiring } from '@/aplus/refreshMcpCallerGrant';
import { readMcpCallerGrant } from '@/aplus/mcpCallerGrantPipe';
import { readCredentials } from '@/persistence';
import { readMachineAutomationKey } from '@/daemon/automations/machineAutomationKey';
import { computeNextRunAt, isOnceSchedule } from '@/daemon/automations/automationDomain';
import { judgePayload } from '@/daemon/automations/payloadTrust';

export { scheduledTaskToolRequestSchema } from '@slopus/happy-wire';
const crypto: AutomationCryptoAdapter = {
  randomBytes: length => nacl.randomBytes(length),
  secretBoxSeal: (value, key) => { const nonce = nacl.randomBytes(24); return new Uint8Array([...nonce, ...nacl.secretbox(value, nonce, key)]); },
  secretBoxOpen: (value, key) => nacl.secretbox.open(value.subarray(24), value.subarray(0, 24), key),
  boxSeal: (value, key) => { const pair = nacl.box.keyPair(), nonce = nacl.randomBytes(24); return new Uint8Array([...pair.publicKey, ...nonce, ...nacl.box(value, nonce, key, pair.secretKey)]); },
  boxOpen: (value, key) => nacl.box.open(value.subarray(56), value.subarray(32, 56), value.subarray(0, 32), key),
  sha256: async value => new Uint8Array(createHash('sha256').update(value).digest()),
  encodeBase64: (value, urlSafe) => Buffer.from(value).toString(urlSafe ? 'base64url' : 'base64'),
  decodeBase64: value => new Uint8Array(Buffer.from(value, 'base64')),
};
export function createScheduledTaskTools(options: {
  projectId: string; sessionId: string; machineId: string; directory: string;
  viewerKeyPair?: nacl.BoxKeyPair; viewerPublicKey?: Uint8Array; machineKey?: { publicKey: Uint8Array; secretKey: Uint8Array; registeredKeyVersion: number };
  /** The viewer key the account secret derives, kept in access.key (aplus-dev-studio specs/script-automation-viewer-key R1). */
  storedViewerPublicKey?: Uint8Array;
  request(input: ScheduledManagementRequest): Promise<unknown>;
  ensureExecutionSupported(payloadVersion?: 4 | 6, row?: AutomationPublic, scheduleKind?: string): Promise<void>;
}) {
  const viewerPublicKey = options.viewerKeyPair?.publicKey ?? options.viewerPublicKey;
  if (!viewerPublicKey || (!options.viewerKeyPair && !options.machineKey)) throw new Error('SCHEDULED_TASK_CREDENTIALS_REQUIRED');
  const responseRow = options.machineKey ? scheduledManagementAutomationSchema : scheduledManagementAutomationSchema.partial({ machineKeyEnvelope: true });
  const rowResponse = z.object({ automation: responseRow.nullable() });
  function verifyMachine(target: z.infer<typeof automationTargetSchema>) {
    if (target.machineId !== options.machineId) throw new Error('SCHEDULED_TASK_SCOPE_MISMATCH');
    if (options.machineKey && (target.machinePublicKey !== crypto.encodeBase64(options.machineKey.publicKey)
      || target.machineKeyVersion !== options.machineKey.registeredKeyVersion)) throw new Error('SCHEDULED_TASK_MACHINE_KEY_MISMATCH');
  }
  async function payload(row: AutomationPublic) {
    if (row.projectId !== options.projectId || row.machineId !== options.machineId || (row.payloadVersion !== 4 && row.payloadVersion !== 6)) throw new Error('SCHEDULED_TASK_SCOPE_MISMATCH');
    let value: AutomationPayload;
    if (options.machineKey) {
      const target = automationTargetSchema.parse(await options.request({ operation: 'read_target' }));
      verifyMachine(target);
      if (row.machineKeyVersion !== target.machineKeyVersion
        || row.machineAccountId !== target.machineAccountId) throw new Error('SCHEDULED_TASK_MACHINE_KEY_MISMATCH');
      // Read the machine's existing envelope, including web-sealed v3. This does not authorize execution.
      const opened = openAutomationPayloadForMachine({ ...row,
        machineKeyEnvelope: scheduledManagementAutomationSchema.parse(row).machineKeyEnvelope,
        recipientSecretKey: options.machineKey.secretKey, crypto });
      if (!opened.ok) throw new Error('automation-decrypt-failed');
      value = opened.payload;
    } else value = await decryptAutomationPayload({ ...row, keyEnvelope: row.viewerKeyEnvelope,
      recipientSecretKey: options.viewerKeyPair!.secretKey, crypto });
    if (value.seal && (value.seal.machineId !== options.machineId || value.seal.projectId !== options.projectId)) throw new Error('SCHEDULED_TASK_SCOPE_MISMATCH');
    if (!value.conversation || value.directory !== options.directory
      || !options.projectId.startsWith('chat:') && value.conversation.sessionId !== options.sessionId) throw new Error('SCHEDULED_TASK_SCOPE_MISMATCH');
    return value;
  }
  function summarize(row: AutomationPublic, value: AutomationPayload) {
    return { id: row.id, name: value.name, prompt: value.prompt, schedule: value.schedule, paused: row.paused, revision: row.revision,
      conversationSessionId: value.conversation!.sessionId, currentConversation: value.conversation!.sessionId === options.sessionId,
      executionContext: value.contextPolicy ? { kind: 'isolated', reference: value.contextPolicy.reference?.kind ?? null } : { kind: 'continued' },
      timeZone: 'timeZone' in value.schedule ? value.schedule.timeZone : 'execution-pc', runnerApplied: row.appliedRevision === row.revision, appliedRevision: row.appliedRevision, executionConfirmed: false };
  }
  async function summary(row: AutomationPublic) {
    return summarize(row, await payload(row));
  }
  function assertFutureOnce(schedule: AutomationPayload['schedule']) {
    if (isOnceSchedule(schedule) && computeNextRunAt(schedule, Date.now()) === null) {
      throw new Error('SCHEDULED_TASK_TIME_PASSED');
    }
  }
  async function ensureScheduleRunnable(schedule: AutomationPayload['schedule'], isolatedRow?: AutomationPublic) {
    assertFutureOnce(schedule);
    await options.ensureExecutionSupported(isolatedRow ? 6 : 4, isolatedRow, schedule.kind);
    assertFutureOnce(schedule);
  }
  async function read(automationId: string) {
    const row = rowResponse.parse(await options.request({ operation: 'get', automationId })).automation;
    if (!row || row.id !== automationId) throw new Error('SCHEDULED_TASK_NOT_FOUND');
    return { row, value: await payload(row) };
  }
  async function registration(registrationKey: string) {
    const row = rowResponse.parse(await options.request({ operation: 'get_registration', registrationKey })).automation;
    if (row) {
      if (row.payloadVersion !== 4) throw new Error('REGISTRATION_CONFLICT');
      await payload(row);
    }
    return row;
  }
  function pauseMatches(before: AutomationPublic, after: AutomationPublic, paused: boolean) {
    const preserved = ['id', 'projectId', 'machineId', 'payloadVersion', 'payloadCiphertext', 'viewerKeyId', 'viewerKeyVersion',
      'viewerKeyEnvelope', 'machineKeyVersion', 'ownerAccountId', 'machineAccountId'] as const;
    return after.revision === before.revision + 1 && after.generation === before.generation + 1 && after.paused === paused
      && preserved.every(field => after[field] === before[field]);
  }
  return { async execute(raw: unknown): Promise<unknown> {
    const input = scheduledTaskToolRequestSchema.parse(raw);
    if (input.operation === 'list') {
      const rows = z.object({ automations: z.array(responseRow) }).parse(await options.request(input)).automations;
      // Keep get/mutations strict. Never infer a prompt or session from an
      // envelope that this machine cannot open, or mask a foreign scope.
      return Promise.all(rows.map(async row => {
        try { return await summary(row); }
        catch (error) {
          if (!(error instanceof Error) || error.message !== 'SCHEDULED_TASK_MACHINE_KEY_MISMATCH') throw error;
          return { id: row.id, availability: 'machine-key-mismatch', runnerApplied: false, executionConfirmed: false };
        }
      }));
    }
    if (input.operation === 'get') {
      const { row, value } = await read(input.automationId);
      return summarize(row, value);
    }
    if (input.operation === 'set_paused') {
      const { row: before, value } = await read(input.automationId);
      if (before.revision !== input.expectedRevision) throw new Error('REVISION_CONFLICT');
      if (!input.paused && value.conversation!.sessionId !== options.sessionId) throw new Error('CHAT_SESSION_CHANGED');
      if (before.paused === input.paused) return summarize(before, value);
      if (!input.paused) {
        await ensureScheduleRunnable(value.schedule, before.payloadVersion === 6 ? before : undefined);
      }
      let row: AutomationPublic;
      try {
        const response = rowResponse.parse(await options.request(input)).automation;
        if (!response) throw new Error('SCHEDULED_TASK_UNAVAILABLE'); row = response;
      } catch (error) {
        const recovered = await read(input.automationId).catch(() => null);
        if (!recovered || !pauseMatches(before, recovered.row, input.paused)) throw error;
        return summarize(recovered.row, recovered.value);
      }
      if (!pauseMatches(before, row, input.paused)) throw new Error('SCHEDULED_TASK_RESPONSE_INVALID');
      return summary(row);
    }
    const schedule = input.schedule.kind === 'weekly' ? { ...input.schedule, days: [...input.schedule.days].sort((a, b) => a - b) } : input.schedule;
    const intended = { name: input.name, prompt: input.prompt, schedule, directory: options.directory,
      conversation: { sessionId: options.sessionId }, agent: null, scriptCommand: null, suppressSilent: false };
    const matching = async (row: AutomationPublic) => {
      if (row.payloadVersion !== 4 || !isDeepStrictEqual(await payload(row), intended)) throw new Error('REGISTRATION_CONFLICT');
      return row;
    };
    const existing = await registration(input.registrationKey);
    if (existing) {
      await matching(existing);
      // An explicitly paused/edited reservation is never reactivated by retrying create.
      if (existing.revision !== 1 || !existing.paused) return summary(existing);
      await ensureScheduleRunnable(schedule);
      let completed: AutomationPublic | null;
      try { completed = rowResponse.parse(await options.request({ operation: 'complete_registration', registrationKey: input.registrationKey, payloadCiphertext: existing.payloadCiphertext })).automation; }
      catch { completed = await registration(input.registrationKey); }
      if (!completed) throw new Error('SCHEDULED_TASK_UNAVAILABLE');
      await matching(completed);
      if (completed.revision === 1 && completed.paused) throw new Error('SCHEDULED_TASK_PREPARATION_PENDING');
      return summary(completed);
    }
    await ensureScheduleRunnable(schedule);
    let encrypted: z.infer<typeof import('@slopus/happy-wire').scheduledTaskEncryptedCreateSchema>;
    {
      let rawTarget: unknown;
      if (options.machineKey) {
        try { rawTarget = await options.request({ operation: 'read_target' }); }
        catch (error) {
          if (!(error instanceof Error) || !['NOT_FOUND', 'AUTOMATION_TARGET_UNAVAILABLE'].includes(error.message)) throw error;
          rawTarget = await options.request({ operation: 'target' });
        }
      } else rawTarget = await options.request({ operation: 'target' });
      let target = automationTargetSchema.parse(rawTarget);
      // Only keys held here count; a key the server names is never taken as one (R6).
      const candidates = options.viewerKeyPair ? [viewerPublicKey] : [options.storedViewerPublicKey, viewerPublicKey].filter((key): key is Uint8Array => !!key);
      verifyMachine(target);
      if (!target.viewerPublicKey) {
        try { await options.request({ operation: 'viewer_key', expectedKeyVersion: target.viewerKeyVersion, publicKey: Buffer.from(candidates[0]).toString('base64') }); }
        catch { /* A lost receipt or concurrent writer may have installed this key; verify the exact key below. */ }
        target = automationTargetSchema.parse(await options.request({ operation: options.machineKey ? 'read_target' : 'target' }));
      }
      verifyMachine(target);
      const viewerKey = candidates.find((key) => target.viewerPublicKey === Buffer.from(key).toString('base64'));
      if (target.machineId !== options.machineId || !viewerKey) throw new Error('SCHEDULED_TASK_VIEWER_KEY_MISMATCH');
      encrypted = { ...await encryptAutomationPayload({ payload: intended, viewer: { publicKey: viewerKey, keyVersion: target.viewerKeyVersion },
        machine: { publicKey: crypto.decodeBase64(target.machinePublicKey), keyVersion: target.machineKeyVersion }, crypto }), payloadVersion: 4, paused: true };
    }
    assertFutureOnce(schedule);
    let row: AutomationPublic;
    try {
      const response = rowResponse.parse(await options.request({ operation: 'create', registrationKey: input.registrationKey, encrypted })).automation;
      if (!response) throw new Error('SCHEDULED_TASK_UNAVAILABLE'); row = await matching(response);
    } catch (error) {
      const recovered = await registration(input.registrationKey).catch(() => null);
      if (!recovered) throw error;
      row = await matching(recovered);
    }
    if (row.revision === 1 && row.paused) throw new Error('SCHEDULED_TASK_PREPARATION_PENDING');
    return summary(row);
  } };
}

export async function runScheduledTaskTool(raw: unknown, session: { sessionId: string; directory: string; machineId: string }) {
  const configured = process.env.HAPPY_APLUS_MCP_CONFIG_URL, credentials = readLocalHappyAgentCredentials();
  const machineId = session.machineId;
  if (!configured) throw new Error('SCHEDULED_TASK_CONFIG_REQUIRED');
  if (!machineId) throw new Error('SCHEDULED_TASK_MACHINE_CONTEXT_REQUIRED');
  const dataCredentials = credentials ? null : await readCredentials();
  const encryption = dataCredentials?.encryption.type === 'dataKey' ? dataCredentials.encryption : null;
  if (!credentials && !encryption) throw new Error('SCHEDULED_TASK_CREDENTIALS_REQUIRED');
  const machineKey = encryption ? readMachineAutomationKey(configuration.automationKeyFile) : undefined;
  if (encryption && (!machineKey || machineKey.registeredKeyVersion < 1)) throw new Error('SCHEDULED_TASK_MACHINE_KEY_REQUIRED');
  const token = credentials?.token ?? dataCredentials!.token;
  const url = new URL(configured);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/api/me/mcp-config') throw new Error('SCHEDULED_TASK_CHAT_REQUIRED');
  const projectId = url.searchParams.get('project_id');
  if (!readMcpCallerGrant()) throw new Error('SCHEDULED_TASK_CALLER_GRANT_REQUIRED');
  await refreshMcpCallerGrantIfExpiring(token, machineId);
  const callerGrant = readMcpCallerGrant();
  if (!callerGrant) throw new Error('SCHEDULED_TASK_CALLER_GRANT_REQUIRED');
  let scope: string;
  try {
    const claim = z.object({ personalChatId: z.string().min(1).max(200).nullable(), projectId: z.string().min(1).max(200).nullable() })
      .parse(JSON.parse(Buffer.from(callerGrant.split('.')[0], 'base64url').toString('utf8')));
    if (projectId ? claim.projectId !== projectId || claim.personalChatId !== null : claim.projectId !== null || !claim.personalChatId) throw new Error();
    scope = projectId ?? `chat:${claim.personalChatId}`;
  } catch { throw new Error('SCHEDULED_TASK_CHAT_REQUIRED'); }
  const request = async (request: ScheduledManagementRequest) => {
      const response = await fetch(new URL('/api/automation/scheduled-management', url), { method: 'POST', redirect: 'error',
        headers: { Authorization: `Bearer ${token}`, 'X-Aplus-Caller-Grant': callerGrant!, 'X-Saycode-Scheduled-Task-Payloads': '4,6', 'Content-Type': 'application/json' },
        body: JSON.stringify({ machineId, sessionId: session.sessionId, ...(projectId ? { projectId, directory: session.directory } : {}), request }), signal: AbortSignal.timeout(15000) });
      const value = await response.json() as { error?: unknown };
      if (!response.ok) throw new Error(typeof value.error === 'string' && /^[A-Z0-9_-]{1,100}$/.test(value.error) ? value.error : 'SCHEDULED_TASK_UNAVAILABLE');
      return value;
  };
  async function readRunner<T>(suffix: '' | '/automation-reader-key', schema: z.ZodType<T>, unsupported: string) {
    const unavailable = 'SCHEDULED_TASK_RUNNER_STATUS_UNAVAILABLE';
    const response = await fetch(`${configuration.serverUrl}/v1/machines/${encodeURIComponent(machineId)}${suffix}`, {
      headers: { Authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(10000),
    }).catch(() => { throw new Error(unavailable); });
    if (response.status === 401) throw new Error('AUTHENTICATION_REQUIRED');
    if (response.status === 403) throw new Error('SCHEDULED_TASK_ACCESS_DENIED');
    if (response.status === 408 || response.status === 429 || response.status >= 500) throw new Error(unavailable);
    if (!response.ok) throw new Error(unsupported);
    const result = schema.safeParse(await response.json().catch(() => null));
    if (!result.success) throw new Error(unavailable);
    return result.data;
  }
  const tools = createScheduledTaskTools({ projectId: scope, sessionId: session.sessionId, directory: session.directory, machineId,
    ...(credentials ? { viewerKeyPair: credentials.contentKeyPair } : { viewerPublicKey: encryption!.publicKey, storedViewerPublicKey: encryption!.viewerPublicKey, machineKey: machineKey! }),
    ensureExecutionSupported: async (payloadVersion = 4, row, scheduleKind) => {
      if (payloadVersion === 4 && configuration.machineControl === 'strict') throw new Error('SCHEDULED_TASK_SEALING_UNSUPPORTED');
      const { machine } = await readRunner('', z.object({ machine: z.object({ id: z.string(), metadata: z.string() }) }),
        'SCHEDULED_TASK_RUNNER_UNSUPPORTED');
      if (machine.id !== machineId) throw new Error('SCHEDULED_TASK_SCOPE_MISMATCH');
      let metadata;
      try {
        const ciphertext = decodeBase64(machine.metadata);
        metadata = credentials ? decryptLegacy(ciphertext, credentials.secret) : decryptWithDataKey(ciphertext, encryption!.machineKey);
      } catch {
        throw new Error('SCHEDULED_TASK_RUNNER_UNSUPPORTED');
      }
      if (metadata?.automationSupport?.conversation !== true || metadata?.automationSupport?.serverBacked !== true) throw new Error('SCHEDULED_TASK_RUNNER_UNSUPPORTED');
      if (payloadVersion === 6 && metadata.automationSupport.contextIsolationVersion !== 1) throw new Error('SCHEDULED_TASK_RUNNER_UNSUPPORTED');
      if (payloadVersion === 4 && metadata.automationSupport.authenticatedEnvelopes?.required) throw new Error('SCHEDULED_TASK_SEALING_UNSUPPORTED');
      // This list covers prompt schedules. Keep the existing resume behavior for GitHub triggers.
      if (scheduleKind && scheduleKind !== 'interval' && scheduleKind !== 'daily' && scheduleKind !== 'github'
        && !(Array.isArray(metadata.automationSupport.scheduleKinds) && metadata.automationSupport.scheduleKinds.includes(scheduleKind))) throw new Error('SCHEDULED_TASK_SCHEDULE_UNSUPPORTED');
      const executionKey = machineKey ?? (payloadVersion === 6 ? readMachineAutomationKey(configuration.automationKeyFile) : undefined);
      if (payloadVersion === 6 && (!executionKey || executionKey.registeredKeyVersion < 1)) throw new Error('SCHEDULED_TASK_SEALING_UNSUPPORTED');
      if (executionKey) {
        const key = await readRunner('/automation-reader-key',
          z.object({ machineId: z.string(), publicKey: z.string(), keyVersion: z.number().int().positive() }),
          'SCHEDULED_TASK_MACHINE_KEY_UNAVAILABLE');
        if (key.machineId !== machineId || key.publicKey !== crypto.encodeBase64(executionKey.publicKey)
          || key.keyVersion !== executionKey.registeredKeyVersion) throw new Error('SCHEDULED_TASK_MACHINE_KEY_MISMATCH');
      }
      if (payloadVersion === 6) {
        const definition = scheduledManagementAutomationSchema.safeParse(row);
        if (!definition.success || definition.data.payloadVersion !== 6) throw new Error('SCHEDULED_TASK_SEALING_UNSUPPORTED');
        const target = automationTargetSchema.parse(await request({ operation: 'read_target' }));
        if (target.machineId !== machineId || target.machinePublicKey !== crypto.encodeBase64(executionKey!.publicKey)
          || target.machineKeyVersion !== executionKey!.registeredKeyVersion || definition.data.machineKeyVersion !== target.machineKeyVersion
          || definition.data.machineAccountId !== target.machineAccountId) throw new Error('SCHEDULED_TASK_MACHINE_KEY_MISMATCH');
        // Use the daemon's policy, including compat's rejection of signed but untrusted senders.
        // A viewer copy cannot establish the machine envelope's authentication.
        const verdict = judgePayload({ trust: {
          mode: configuration.machineControl === 'strict' || metadata.automationSupport.authenticatedEnvelopes?.required ? 'strict' : 'compat',
          customerPublicKey: encryption?.publicKey ?? null, machineAutomationPublicKey: executionKey!.publicKey,
        }, opening: openAutomationPayloadForMachine({ ...definition.data, recipientSecretKey: executionKey!.secretKey, crypto }),
        contextMatches: payload => payload.seal?.machineId === machineId && payload.seal.projectId === scope });
        if (!verdict.run) throw new Error('SCHEDULED_TASK_SEALING_UNSUPPORTED');
      }
    },
    request,
  });
  return tools.execute(raw);
}

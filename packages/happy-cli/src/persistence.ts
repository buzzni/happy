/**
 * Minimal persistence functions for happy CLI
 * 
 * Handles settings and private key storage in ~/.happy/ or local .happy/
 */

import { FileHandle } from 'node:fs/promises'
import { readFile, writeFile, mkdir, open, unlink, rename, stat, chmod, rm } from 'node:fs/promises'
import { existsSync, writeFileSync, readFileSync, unlinkSync, renameSync, chmodSync, statSync, lstatSync, openSync, closeSync, mkdirSync, rmSync, fsyncSync, fchmodSync, fstatSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { constants } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { configuration } from '@/configuration'
import * as z from 'zod';
import { encodeBase64, decodeBase64 } from '@/api/encryption';
import type { Metadata } from '@/api/types';
import { type SaycodeAgentEnvironment, readSetupTokenResumeSelection, isMachineSetupTokenBinding, SETUP_TOKEN_BINDING_ENV } from '@/daemon/sessionEnv';
import { logger } from '@/ui/logger';
import { parseMachineIdentity, type MachineIdentity } from '@/machineIdentity';
import { getProcessStartedAt, getWindowsProcessStartedAt } from '@/utils/processStartTime';
import { probeProcess, verifyDaemonIdentity, type DaemonIdentity } from '@/daemon/daemonIdentity';
import { parseRootClaudeMode, type RootClaudeMode } from '@/claude/utils/rootClaudeMode';

export const SandboxConfigSchema = z.object({
  enabled: z.boolean().default(true),
  workspaceRoot: z.string().optional(),
  sessionIsolation: z.enum(['strict', 'workspace', 'custom']).default('workspace'),
  customWritePaths: z.array(z.string()).default([]),
  denyReadPaths: z.array(z.string()).default(['~/.ssh', '~/.aws', '~/.gnupg']),
  extraWritePaths: z.array(z.string()).default(['/tmp']),
  denyWritePaths: z.array(z.string()).default(['.env']),
  allowGitConfig: z.boolean().optional(),
  networkMode: z.enum(['blocked', 'allowed', 'custom']).default('allowed'),
  allowedDomains: z.array(z.string()).default([]),
  deniedDomains: z.array(z.string()).default([]),
  allowLocalBinding: z.boolean().default(true),
  checkpointProtection: z.object({
    secretPatterns: z.array(z.string()),
    maxFileBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    maxFiles: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    maxTotalBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    readOnlyPassthroughPaths: z.array(z.string()).optional(),
  }).strict().optional(),
});

export type SandboxConfig = z.infer<typeof SandboxConfigSchema>;

// Settings schema version: Integer for overall Settings structure compatibility
// Incremented when Settings structure changes (e.g., adding profiles array was v1→v2)
// Used for migration logic in readSettings()
export const SUPPORTED_SCHEMA_VERSION = 2;

interface Settings {
  schemaVersion: number
  onboardingCompleted: boolean
  machineId?: string
  machineIdConfirmedByServer?: boolean
  daemonAutoStartWhenRunningHappy?: boolean
  chromeMode?: boolean
  sandboxConfig?: SandboxConfig
  serverUrl?: string
  webappUrl?: string
  /** Non-secret endpoint restored when a later CLI invocation restarts the daemon. */
  aplusMcpConfigUrl?: string
  /** Explicit Studio trust anchor, restored before daemon startup independently of the relay URL. */
  aplusStudioOrigin?: string
  /**
   * aplus §6-1 Phase 3b — aplus claim setup 커맨드가 남기는 계정 box 공개키
   * (base64). 존재하면 legacy 자격증명에 머신 키를 1회 provisioning 한다.
   * 구버전 CLI 는 이 필드를 몰라도 무해하게 보존한다 (plain JSON).
   */
  accountPublicKey?: string
  /**
   * aplus §6-1 트랙 B B1 — aplus claim setup 커맨드가 남기는 서버 서비스
   * box 공개키(base64). 존재하면 머신 등록 시 machineKey 를 서버 몫으로도
   * wrap 한다(이중 수신자). 구버전 CLI 는 이 필드를 몰라도 무해하게 보존.
   */
  serverPublicKey?: string
  /**
   * aplus-dev-studio specs/e2ee-machine-control-boundary — 'strict' keeps the
   * machine key from the server (`happy datakey harden`). Absent is compat.
   * Read through configuration.machineControl.
   */
  machineControl?: 'compat' | 'strict'
  /**
   * aplus specs/shared-machine-server-signing S6a — the organization machine type the registration claim reported.
   * The daemon copies it once into its write-once machine-type marker; this setting itself is never trusted later.
   */
  machineType?: 'shared' | 'dedicated'
  /**
   * aplus-dev-studio specs/root-daemon-claude-mode R3·R4 — how Claude Code runs when this daemon is root.
   * Set by the install script or `happy root-mode`; read at each Claude launch through readRootClaudeMode.
   */
  rootClaudeMode?: RootClaudeMode
}

const defaultSettings: Settings = {
  schemaVersion: SUPPORTED_SCHEMA_VERSION,
  onboardingCompleted: false,
  sandboxConfig: undefined,
}

/**
 * Migrate settings from old schema versions to current
 * Always backwards compatible - preserves all data
 */
function migrateSettings(raw: any, fromVersion: number): any {
  let migrated = { ...raw };

  // Future migrations go here:
  // if (fromVersion < 3) { ... }

  return migrated;
}

/**
 * Serializable subset of TrackedSession for disk persistence
 */
export interface PersistedTrackedSession {
  pid: number;
  /** Absolute launch cwd; present for daemon spawns created by newer clients. */
  directory?: string;
  happySessionId?: string;
  /**
   * Session this child was spawned to resume, recorded at spawn time. Survives
   * a daemon restart so the resume guard still sees a running child that has
   * not reported its session webhook yet.
   */
  resumeTargetSessionId?: string;
  startedBy: string;
  tmuxSessionId?: string;
  startedAt: number;
  /** Tmp HAPPY_HOME_DIR staged for this session, if any. Cleaned on exit. */
  userHomeDir?: string;
  /** Context file awaiting the first explicit user turn. */
  deferredContinuationContextFile?: string;
  /** Unbound shared-PC session: the account the daemon handed it and those it moved it off (no secret). */
  sharedSetupTokenAccount?: string;
  sharedSetupTokenAccountsLeft?: string[];
  /** Saycode Desktop specs/terminal-native-agent: spawned to lend a native screen to `scode` (local protection survives a restart). */
  terminalAttach?: boolean;
}

/**
 * Daemon state persisted locally (different from API DaemonState)
 * This is written to disk by the daemon to track its local process state.
 * File is preserved on shutdown (state='stopped') for session recovery.
 */
export interface DaemonLocallyPersistedState {
  /** Explicit isolated trial artifact identity; absent for normal releases. */
  windowsCandidateId?: string;
  pid: number;
  /** Verified native creation time; absent in older/non-Windows daemon records. */
  windowsProcessIdentity?: { pid: number; creationFileTime: string };
  httpPort: number;
  startTime: string;
  startedWithCliVersion: string;
  lastHeartbeat?: string;
  daemonLogPath?: string;
  state?: 'running' | 'stopped' | 'crashed';
  stateReason?: string;
  /*
   * specs/daemon-socket-watchdog/ — `state: 'running'` is true of the process
   * and says nothing about the server link, so a daemon that has held no
   * socket for hours still reads as healthy here. These two record the link
   * itself. Optional: state files written before this field existed still
   * parse, and `undefined` means "this daemon is too old to say", which is
   * not the same as `false`.
   */
  socketConnected?: boolean;
  /** Seconds since the machine socket was last up. Absent while connected. */
  socketDisconnectedSeconds?: number;
  trackedSessions?: PersistedTrackedSession[];
  /**
   * Loopback-only Bearer secret for the control server (ADR-061,
   * specs/desktop-speed-breakthrough-local-direct). Optional so state files
   * written before this field existed still parse; a daemon that started
   * before the auth rollout has no secret and its control server falls back
   * to whatever `controlServer.ts` does for that case.
   */
  controlSecret?: string;
  /**
   * aplus specs/codexcli-daemon-restart-drain R18 — who wrote this file: pid,
   * own process start time (read once at boot), boot id and bundle digest.
   * Every path that signals a daemon compares it first (R19). Optional: files
   * from older daemons have none and keep the pid-only checks.
   */
  identity?: DaemonIdentity;
}

export async function readSettings(options: { strict?: boolean } = {}): Promise<Settings> {
  if (!existsSync(configuration.settingsFile)) {
    return { ...defaultSettings }
  }

  try {
    // Read raw settings
    const content = await readFile(configuration.settingsFile, 'utf8')
    const raw = JSON.parse(content)
    // Trust configuration must distinguish a missing file from an unreadable or malformed one.
    if (options.strict && (raw === null || typeof raw !== 'object' || Array.isArray(raw))) {
      throw new Error('Invalid settings structure')
    }

    // Check schema version (default to 1 if missing)
    const schemaVersion = raw.schemaVersion ?? 1;

    // Warn if schema version is newer than supported
    if (schemaVersion > SUPPORTED_SCHEMA_VERSION) {
      logger.warn(
        `⚠️ Settings schema v${schemaVersion} > supported v${SUPPORTED_SCHEMA_VERSION}. ` +
        'Update happy-cli for full functionality.'
      );
    }

    // Migrate if needed
    const migrated = migrateSettings(raw, schemaVersion);

    if (migrated.sandboxConfig !== undefined) {
      try {
        migrated.sandboxConfig = SandboxConfigSchema.parse(migrated.sandboxConfig);
      } catch (error: any) {
        logger.warn(`⚠️ Invalid sandbox config - skipping. Error: ${error.message}`);
        migrated.sandboxConfig = undefined;
      }
    }

    // An unknown root mode is unset: it must never read as consent to run Claude as root.
    if (migrated.rootClaudeMode !== undefined) migrated.rootClaudeMode = parseRootClaudeMode(migrated.rootClaudeMode);

    // Merge with defaults to ensure all required fields exist
    return { ...defaultSettings, ...migrated };
  } catch (error: any) {
    if (options.strict) throw new Error('Failed to read settings')
    logger.warn(`Failed to read settings: ${error.message}`);
    // Return defaults on any error
    return { ...defaultSettings }
  }
}

export async function writeSettings(settings: Settings): Promise<void> {
  if (!existsSync(configuration.happyHomeDir)) {
    await mkdir(configuration.happyHomeDir, { recursive: true })
  }

  // Ensure schema version is set before writing
  const settingsWithVersion = {
    ...settings,
    schemaVersion: settings.schemaVersion ?? SUPPORTED_SCHEMA_VERSION
  };

  await writeFile(configuration.settingsFile, JSON.stringify(settingsWithVersion, null, 2))
}

/**
 * Atomically update settings with multi-process safety via file locking
 * @param updater Function that takes current settings and returns updated settings
 * @returns The updated settings
 */
export async function updateSettings(
  updater: (current: Settings) => Settings | Promise<Settings>,
  options: { strict?: boolean } = {},
): Promise<Settings> {
  // Timing constants
  const LOCK_RETRY_INTERVAL_MS = 100;  // How long to wait between lock attempts
  const MAX_LOCK_ATTEMPTS = 50;        // Maximum number of attempts (5 seconds total)
  const STALE_LOCK_TIMEOUT_MS = 10000; // Consider lock stale after 10 seconds

  const lockFile = configuration.settingsFile + '.lock';
  const tmpFile = configuration.settingsFile + '.tmp';
  let fileHandle;
  let attempts = 0;

  // Acquire exclusive lock with retries
  while (attempts < MAX_LOCK_ATTEMPTS) {
    try {
      // O_CREAT | O_EXCL | O_WRONLY = create exclusively, fail if exists
      fileHandle = await open(lockFile, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY);
      break;
    } catch (err: any) {
      if (err.code === 'EEXIST') {
        // Lock file exists, wait and retry
        attempts++;
        await new Promise(resolve => setTimeout(resolve, LOCK_RETRY_INTERVAL_MS));

        // Check for stale lock
        try {
          const stats = await stat(lockFile);
          if (Date.now() - stats.mtimeMs > STALE_LOCK_TIMEOUT_MS) {
            await unlink(lockFile).catch(() => { });
          }
        } catch { }
      } else {
        throw err;
      }
    }
  }

  if (!fileHandle) {
    throw new Error(`Failed to acquire settings lock after ${MAX_LOCK_ATTEMPTS * LOCK_RETRY_INTERVAL_MS / 1000} seconds`);
  }

  try {
    // Read current settings with defaults
    const current = await readSettings(options) || { ...defaultSettings };

    // Apply update
    const updated = await updater(current);

    // Ensure directory exists
    if (!existsSync(configuration.happyHomeDir)) {
      await mkdir(configuration.happyHomeDir, { recursive: true });
    }

    // Write atomically using rename
    await writeFile(tmpFile, JSON.stringify(updated, null, 2));
    await rename(tmpFile, configuration.settingsFile); // Atomic on POSIX

    return updated;
  } finally {
    // Release lock
    await fileHandle.close();
    await unlink(lockFile).catch(() => { }); // Remove lock file
  }
}

//
// Owner-only key material (aplus-dev-studio specs/e2ee-machine-control-boundary R9)
//

/**
 * access.key carries the machine key, its legacy backup the account secret and
 * sessions.json every session's data key. They are owner-only. `mode` on a write
 * only applies when the file is created, so a rewrite of an existing file also
 * resets its mode.
 */
const PRIVATE_FILE_MODE = 0o600;
const PRIVATE_DIR_MODE = 0o700;

export async function writePrivateFile(path: string, content: string): Promise<void> {
  await writeFile(path, content, { encoding: 'utf-8', mode: PRIVATE_FILE_MODE });
  await chmod(path, PRIVATE_FILE_MODE);
}

/**
 * Writes `content` to a new owner-only file beside `path` and renames it over
 * `path`. The content never enters a file someone may hold open: not the
 * target, and not a temp file left by a crash, which is removed first and
 * then created exclusively.
 */
export async function replacePrivateFile(path: string, content: string): Promise<void> {
  const tmp = `${path}.tmp`;
  await rm(tmp, { force: true });
  await writeFile(tmp, content, { encoding: 'utf-8', mode: PRIVATE_FILE_MODE, flag: 'wx' });
  await rename(tmp, path);
}

export function writePrivateFileSync(path: string, content: string): void {
  writeFileSync(path, content, { encoding: 'utf-8', mode: PRIVATE_FILE_MODE });
  chmodSync(path, PRIVATE_FILE_MODE);
}

/**
 * Brings an existing happy home written before R9 to owner-only. Only the home
 * and the files above, only when they belong to this user, and never through a
 * symlink. Skipped on Windows, where these modes do not mean the same thing.
 */
export function hardenHappyHomePermissions(): void {
  if (process.platform === 'win32') return;
  const targets: Array<[string, number]> = [
    [configuration.happyHomeDir, PRIVATE_DIR_MODE],
    [configuration.privateKeyFile, PRIVATE_FILE_MODE],
    [`${configuration.privateKeyFile}.legacy-backup`, PRIVATE_FILE_MODE],
    [configuration.sessionsFile, PRIVATE_FILE_MODE],
  ];
  const uid = process.getuid?.();
  for (const [path, mode] of targets) {
    try {
      const entry = lstatSync(path);
      if (entry.isSymbolicLink() || entry.uid !== uid) continue;
      if ((entry.mode & 0o777) !== mode) chmodSync(path, mode);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        logger.debug(`[PERSISTENCE] Could not restrict ${path}:`, error);
      }
    }
  }
}

//
// Authentication
//

const credentialsSchema = z.object({
  token: z.string(),
  secret: z.string().base64().nullish(), // Legacy
  encryption: z.object({
    publicKey: z.string().base64(),
    machineKey: z.string().base64(),
    // Read leniently: an unexpected value must not cost the whole credential.
    neverEscrowed: z.boolean().optional(),
    viewerPublicKey: z.unknown().optional()
  }).nullish()
})

export type Credentials = {
  token: string,
  encryption: {
    type: 'legacy', secret: Uint8Array,
    /**
     * aplus §6-1 Phase 3b — legacy 활성 상태에서 병기된 dataKey 재료.
     * RPC 는 여전히 secret(legacy)로 동작하고, 이 재료는 머신 등록 시
     * wrap 된 dataEncryptionKey 를 서버에 올리는 데만 쓰인다. 컷오버
     * (secret 제거 → dataKey 활성)는 별도 phase 의 몫이다.
     */
    provisioned?: { publicKey: Uint8Array, machineKey: Uint8Array }
  } | {
    type: 'dataKey', publicKey: Uint8Array, machineKey: Uint8Array,
    /**
     * aplus-dev-studio specs/e2ee-machine-control-boundary R4 — set only on a
     * key generated under strict machine control, which the server has never
     * been sent. Absent means the server may hold a copy.
     */
    neverEscrowed?: true,
    /**
     * aplus-dev-studio specs/script-automation-viewer-key R1 — the automation
     * viewer public key the account secret derives, kept when the secret left
     * this file. Absent when this machine never held the secret.
     */
    viewerPublicKey?: Uint8Array
  }
}

function viewerPublicKeyField(value: unknown): { viewerPublicKey?: Uint8Array } {
  if (typeof value !== 'string' || !z.string().base64().safeParse(value).success) return {};
  const key = new Uint8Array(Buffer.from(value, 'base64'));
  return key.length === 32 ? { viewerPublicKey: key } : {};
}

/**
 * Pure parsing of the access.key payload. secret-first: a file carrying BOTH
 * secret and encryption parses as legacy-active with the dataKey material
 * attached as `provisioned` — old CLI versions parse the same file as plain
 * legacy (unknown/extra fields are ignored by the schema), so the combined
 * format is backward compatible by construction.
 */
export function parseCredentials(raw: unknown): Credentials | null {
  try {
    const credentials = credentialsSchema.parse(raw);
    if (credentials.secret) {
      const provisioned = credentials.encryption ? {
        publicKey: new Uint8Array(Buffer.from(credentials.encryption.publicKey, 'base64')),
        machineKey: new Uint8Array(Buffer.from(credentials.encryption.machineKey, 'base64'))
      } : undefined;
      return {
        token: credentials.token,
        encryption: {
          type: 'legacy',
          secret: new Uint8Array(Buffer.from(credentials.secret, 'base64')),
          ...(provisioned ? { provisioned } : {})
        }
      };
    } else if (credentials.encryption) {
      return {
        token: credentials.token,
        encryption: {
          type: 'dataKey',
          publicKey: new Uint8Array(Buffer.from(credentials.encryption.publicKey, 'base64')),
          machineKey: new Uint8Array(Buffer.from(credentials.encryption.machineKey, 'base64')),
          ...(credentials.encryption.neverEscrowed === true ? { neverEscrowed: true as const } : {}),
          ...viewerPublicKeyField(credentials.encryption.viewerPublicKey)
        }
      }
    }
  } catch {
    return null
  }
  return null
}

export async function readCredentials(): Promise<Credentials | null> {
  if (!existsSync(configuration.privateKeyFile)) {
    return null
  }
  try {
    const keyBase64 = (await readFile(configuration.privateKeyFile, 'utf8'));
    return parseCredentials(JSON.parse(keyBase64));
  } catch {
    return null
  }
}

/**
 * Serialize a legacy credential with provisioned dataKey material into the
 * combined access.key format (see parseCredentials). Plain object so callers
 * can inspect/persist it.
 */
export function serializeProvisionedLegacyCredentials(input: {
  token: string, secret: Uint8Array, publicKey: Uint8Array, machineKey: Uint8Array
}): { token: string, secret: string, encryption: { publicKey: string, machineKey: string } } {
  return {
    token: input.token,
    secret: encodeBase64(input.secret),
    encryption: {
      publicKey: encodeBase64(input.publicKey),
      machineKey: encodeBase64(input.machineKey)
    }
  };
}

export async function writeCredentialsLegacy(credentials: { secret: Uint8Array, token: string }): Promise<void> {
  if (!existsSync(configuration.happyHomeDir)) {
    await mkdir(configuration.happyHomeDir, { recursive: true, mode: PRIVATE_DIR_MODE })
  }
  await writePrivateFile(configuration.privateKeyFile, JSON.stringify({
    secret: encodeBase64(credentials.secret),
    token: credentials.token
  }, null, 2));
}

export async function writeCredentialsDataKey(credentials: { publicKey: Uint8Array, machineKey: Uint8Array, token: string }): Promise<void> {
  if (!existsSync(configuration.happyHomeDir)) {
    await mkdir(configuration.happyHomeDir, { recursive: true, mode: PRIVATE_DIR_MODE })
  }
  await writePrivateFile(configuration.privateKeyFile, JSON.stringify({
    encryption: { publicKey: encodeBase64(credentials.publicKey), machineKey: encodeBase64(credentials.machineKey) },
    token: credentials.token
  }, null, 2));
}

/**
 * Replaces access.key with dataKey credentials in one rename, so a crash leaves
 * the old file or the new one and never half of either.
 */
export async function replaceCredentialsDataKey(credentials: {
  publicKey: Uint8Array, machineKey: Uint8Array, token: string, neverEscrowed?: boolean, viewerPublicKey?: Uint8Array
}): Promise<void> {
  if (!existsSync(configuration.happyHomeDir)) {
    await mkdir(configuration.happyHomeDir, { recursive: true, mode: PRIVATE_DIR_MODE })
  }
  await replacePrivateFile(configuration.privateKeyFile, JSON.stringify({
    encryption: {
      publicKey: encodeBase64(credentials.publicKey),
      machineKey: encodeBase64(credentials.machineKey),
      ...(credentials.neverEscrowed ? { neverEscrowed: true } : {}),
      ...(credentials.viewerPublicKey ? { viewerPublicKey: encodeBase64(credentials.viewerPublicKey) } : {})
    },
    token: credentials.token
  }, null, 2));
}

/**
 * Pure assembly for legacy→provisioned upgrade (aplus §6-1 Phase 3b): attach a
 * freshly generated machineKey + the account box publicKey to legacy
 * credentials, and produce the combined access.key payload. Throws on invalid
 * input — callers treat provisioning as best-effort and must not let a throw
 * break startup.
 */
export function buildProvisionedLegacyCredentials(
  credentials: Credentials,
  accountPublicKeyBase64: string,
  machineKey: Uint8Array,
): { updated: Credentials, serialized: ReturnType<typeof serializeProvisionedLegacyCredentials> } {
  if (credentials.encryption.type !== 'legacy') {
    throw new Error('provisioning applies to legacy credentials only');
  }
  if (credentials.encryption.provisioned) {
    throw new Error('credentials already carry provisioned dataKey material');
  }
  const publicKey = new Uint8Array(Buffer.from(accountPublicKeyBase64, 'base64'));
  if (publicKey.length !== 32) {
    throw new Error(`account public key must be 32 bytes, got ${publicKey.length}`);
  }
  if (machineKey.length !== 32) {
    throw new Error(`machine key must be 32 bytes, got ${machineKey.length}`);
  }
  const serialized = serializeProvisionedLegacyCredentials({
    token: credentials.token,
    secret: credentials.encryption.secret,
    publicKey,
    machineKey,
  });
  const updated: Credentials = {
    token: credentials.token,
    encryption: {
      type: 'legacy',
      secret: credentials.encryption.secret,
      provisioned: { publicKey, machineKey },
    },
  };
  return { updated, serialized };
}

/**
 * One-shot machine key provisioning (aplus §6-1 Phase 3b): generate a random
 * machineKey on THIS machine, persist the combined access.key (secret stays
 * active — RPC unchanged), and return the updated credentials. The wrapped
 * key reaches the server via getOrCreateMachine on the next registration.
 */
export async function provisionLegacyMachineKey(
  credentials: Credentials,
  accountPublicKeyBase64: string,
  machineKey: Uint8Array = new Uint8Array(randomBytes(32)),
): Promise<Credentials> {
  const { updated, serialized } = buildProvisionedLegacyCredentials(credentials, accountPublicKeyBase64, machineKey);
  await writePrivateFile(configuration.privateKeyFile, JSON.stringify(serialized, null, 2));
  return updated;
}

export async function clearCredentials(): Promise<void> {
  if (existsSync(configuration.privateKeyFile)) {
    await unlink(configuration.privateKeyFile);
  }
}

// specs/machine-identity-reuse — survives `auth logout` so the same account comes back as the same machine.
export function machineIdentityFile(): string {
  return join(configuration.happyHomeDir, 'machine-identity.json');
}

export function readMachineIdentity(): MachineIdentity | null {
  try {
    return parseMachineIdentity(JSON.parse(readFileSync(machineIdentityFile(), 'utf8')));
  } catch {
    return null; // Absent or unreadable: behave as before and register a new machine.
  }
}

export function writeMachineIdentity(identity: MachineIdentity): void {
  mkdirSync(configuration.happyHomeDir, { recursive: true });
  writeFileSync(machineIdentityFile(), JSON.stringify(identity, null, 2), { mode: 0o600 });
}

export function clearMachineIdentity(): void {
  rmSync(machineIdentityFile(), { force: true });
}

export async function clearMachineId(): Promise<void> {
  await updateSettings(settings => ({
    ...settings,
    machineId: undefined
  }));
}

export interface DaemonStateSnapshot {
  state: DaemonLocallyPersistedState | null;
  /** Exact file contents `state` was parsed from — the token for {@link writeDaemonStateIfUnchanged}. */
  raw: string | null;
}

/**
 * Read daemon state from local file, keeping the raw contents so a caller that
 * wants to write back can first check nobody else changed the file meanwhile.
 */
export async function readDaemonStateSnapshot(): Promise<DaemonStateSnapshot> {
  try {
    if (!existsSync(configuration.daemonStateFile)) {
      return { state: null, raw: null };
    }
    const raw = await readFile(configuration.daemonStateFile, 'utf-8');
    return { state: JSON.parse(raw) as DaemonLocallyPersistedState, raw };
  } catch (error) {
    // State corrupted somehow :(
    console.error(`[PERSISTENCE] Daemon state file corrupted: ${configuration.daemonStateFile}`, error);
    return { state: null, raw: null };
  }
}

/**
 * Read daemon state from local file
 */
export async function readDaemonState(): Promise<DaemonLocallyPersistedState | null> {
  return (await readDaemonStateSnapshot()).state;
}

/**
 * Write daemon state to local file, replacing it in one rename.
 *
 * Since 2026-09 this file can carry `controlSecret` (ADR-061), so it must be
 * unreadable by other local users. The replacement is a newly created 0600
 * file, so a target that pre-dates this (or had a looser mode) is tightened too.
 */
export function writeDaemonState(state: DaemonLocallyPersistedState): void {
  const path = configuration.daemonStateFile;
  const contents = JSON.stringify(state, null, 2);
  // CLI processes poll this file every few milliseconds; rewriting it in place (truncate, then
  // write) lets them parse a half-written file. Writing a per-process file and renaming it over the
  // target keeps every read whole, and the new file is created owner-only.
  const temporary = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(temporary, contents, { encoding: 'utf-8', mode: 0o600, flag: 'wx' });
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    // Windows refuses the rename while another program (an antivirus scan, an editor) holds the
    // target. Losing the state would be worse than the old in-place write, so fall back to it.
    if (process.platform !== 'win32' || !WINDOWS_HELD_FILE_CODES.has((error as NodeJS.ErrnoException).code ?? '')) throw error;
    writeFileSync(path, contents, { encoding: 'utf-8', mode: 0o600 });
    chmodSync(path, 0o600);
  }
}

const WINDOWS_HELD_FILE_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

/**
 * Compare-and-set write: only writes when the file still holds `expectedRaw`, the
 * contents the caller based its decision on.
 *
 * Needed because several short-lived CLI processes poll the state file while a
 * daemon is starting. Without the guard, a poller that read the previous daemon's
 * dead pid writes it back on top of the state the new daemon just wrote, and the
 * new daemon then sees a foreign pid on its next heartbeat and shuts itself down.
 *
 * @returns true if the write happened, false if someone else owns the file now
 */
export function writeDaemonStateIfUnchanged(expectedRaw: string | null, state: DaemonLocallyPersistedState): boolean {
  const current = existsSync(configuration.daemonStateFile)
    ? readFileSync(configuration.daemonStateFile, 'utf-8')
    : null;
  if (current !== expectedRaw) {
    return false;
  }
  writeDaemonState(state);
  return true;
}

let pendingDaemonState: DaemonLocallyPersistedState | null = null;
let daemonStateDebounceTimer: ReturnType<typeof setTimeout> | null = null;
const DAEMON_STATE_DEBOUNCE_MS = 500;

/**
 * Debounced write for daemon state — avoids excessive I/O during rapid session mutations.
 * Call flushDaemonState() before shutdown to ensure final state is written.
 */
export function writeDaemonStateDebounced(state: DaemonLocallyPersistedState): void {
  pendingDaemonState = state;
  if (daemonStateDebounceTimer) {
    clearTimeout(daemonStateDebounceTimer);
  }
  daemonStateDebounceTimer = setTimeout(() => {
    if (pendingDaemonState) {
      writeDaemonState(pendingDaemonState);
    }
    pendingDaemonState = null;
    daemonStateDebounceTimer = null;
  }, DAEMON_STATE_DEBOUNCE_MS);
}

/**
 * Flush any pending debounced daemon state write immediately
 */
export function flushDaemonState(): void {
  if (daemonStateDebounceTimer) {
    clearTimeout(daemonStateDebounceTimer);
    daemonStateDebounceTimer = null;
  }
  if (pendingDaemonState) {
    writeDaemonState(pendingDaemonState);
    pendingDaemonState = null;
  }
}

/**
 * Check if a process with the given PID is alive
 */
export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Mark daemon state as stopped (preserves file for session recovery).
 * Only cleans up lock file, not the state file itself.
 */
export async function clearDaemonState(): Promise<void> {
  if (existsSync(configuration.daemonStateFile)) {
    try {
      const content = readFileSync(configuration.daemonStateFile, 'utf-8');
      const current = JSON.parse(content) as DaemonLocallyPersistedState;
      writeDaemonState({ ...current, state: 'stopped' });
    } catch {
      // State corrupted, just remove it
      await unlink(configuration.daemonStateFile);
    }
  }
  if (existsSync(configuration.daemonLockFile)) {
    try {
      await unlink(configuration.daemonLockFile);
    } catch {
      // Lock file might be held by running daemon, ignore error
    }
  }
}

/**
 * Acquire an exclusive lock file for the daemon.
 * The lock file proves the daemon is running and prevents multiple instances.
 * Returns the file handle to hold for the daemon's lifetime, or null if locked.
 */
// A holder writes the lock after it starts, so a pid whose process started
// after the write belongs to someone else. The slack absorbs `ps`'s whole-second
// start times and small clock steps.
const REUSED_LOCK_PID_SLACK_MS = 2_000

export interface DaemonLockDeps {
  /** Epoch ms a live process started, or undefined when it cannot be read. */
  getProcessStartedAt?: (pid: number) => number | undefined | Promise<number | undefined>
  /** This boot's id (tests); defaults to the platform's. */
  readBootId?: () => string | undefined
  /** Whether the pid is the daemon answering the control port in daemon.state.json. */
  answersAsDaemon?: (pid: number) => Promise<boolean>
}

export async function acquireDaemonLock(
  maxAttempts: number = 5,
  delayIncrementMs: number = 200,
  deps: DaemonLockDeps = {}
): Promise<FileHandle | null> {
  // One verdict per lock observed: a live holder is not re-examined on every retry.
  const verdicts = new Map<string, boolean>();
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      // O_EXCL ensures we only create if it doesn't exist (atomic lock acquisition)
      const fileHandle = await open(
        configuration.daemonLockFile,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY
      );
      // Write PID to lock file for debugging
      await fileHandle.writeFile(String(process.pid));
      return fileHandle;
    } catch (error: any) {
      if (error.code === 'EEXIST') {
        const seen = readLockSnapshot();
        if (seen) {
          const key = `${seen.raw}:${seen.mtimeMs}:${seen.ino}`;
          let stale = verdicts.get(key);
          if (stale === undefined) {
            stale = await lockHolderIsGone(seen, deps);
            verdicts.set(key, stale);
          }
          if (stale && reclaimLock(seen)) {
            continue; // Retry acquisition
          }
        }
      }

      if (attempt === maxAttempts) {
        return null;
      }
      const delayMs = attempt * delayIncrementMs;
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
  }
  return null;
}

type LockSnapshot = { pid: number; raw: string; mtimeMs: number; ino: number };

function readRecordedDaemonIdentity(lockWrittenAtMs: number): DaemonIdentity | undefined {
  try {
    if (statSync(configuration.daemonStateFile).mtimeMs < lockWrittenAtMs) return undefined;
    const identity = (JSON.parse(readFileSync(configuration.daemonStateFile, 'utf-8')) as DaemonLocallyPersistedState).identity;
    return identity && Number.isSafeInteger(identity.pid) ? identity : undefined;
  } catch {
    return undefined;
  }
}

function readLockSnapshot(): LockSnapshot | null {
  try {
    const raw = readFileSync(configuration.daemonLockFile, 'utf-8');
    const { mtimeMs, ino } = statSync(configuration.daemonLockFile);
    return /^\d+$/.test(raw.trim()) ? { pid: Number(raw.trim()), raw, mtimeMs, ino } : null;
  } catch {
    return null; // Missing or unreadable: leave it to the next attempt
  }
}

async function lockHolderIsGone(lock: LockSnapshot, deps: DaemonLockDeps): Promise<boolean> {
  try {
    probeProcess(lock.pid);
  } catch (error: any) {
    // Only ESRCH proves absence; EPERM is a live process of another account.
    if (error?.code === 'ESRCH') return true;
  }
  // After a logoff or reboot the dead holder's pid can be handed to an unrelated
  // process; an existence check alone would then refuse to start a daemon forever.
  const lookup = deps.getProcessStartedAt
    ?? (process.platform === 'win32' ? getWindowsProcessStartedAt : getProcessStartedAt);
  // aplus codexcli-daemon-restart-drain R19: when the state file names this pid with its
  // start time and boot id, that is the stronger evidence either way.
  // Only for a lock no newer than the state file: a daemon that just took the lock (and may
  // have been handed the recorded pid again) has not written its own identity yet.
  const recorded = readRecordedDaemonIdentity(lock.mtimeMs);
  if (recorded?.pid === lock.pid) {
    const verdict = await verifyDaemonIdentity(recorded, {
      isPidAlive: () => true,
      readStartedAt: lookup,
      ...(deps.readBootId ? { readBootId: deps.readBootId } : {}),
    });
    if (verdict === 'match') return false;
    // Still let a holder that answers as the daemon keep its lock (same guard as below).
    if (verdict === 'mismatch') return !(await (deps.answersAsDaemon ?? answersAsDaemon)(lock.pid));
  }
  const startedAt = await lookup(lock.pid);
  if (startedAt === undefined || startedAt <= lock.mtimeMs + REUSED_LOCK_PID_SLACK_MS) return false;
  // A clock step can make a genuine holder look newer than its lock; keep it
  // while it still answers as the daemon.
  return !(await (deps.answersAsDaemon ?? answersAsDaemon)(lock.pid));
}

// Stale tokens older than this belong to a reclaimer that died mid-way.
const RECLAIM_TOKEN_TTL_MS = 30_000;

/**
 * Remove the lock only while it is still the one judged stale. The token makes
 * check-and-unlink exclusive between starters, so one of them cannot delete the
 * fresh lock another has just written.
 */
function reclaimLock(judged: LockSnapshot): boolean {
  const token = `${configuration.daemonLockFile}.reclaim`;
  let fd: number;
  try {
    fd = openSync(token, 'wx');
  } catch {
    try {
      if (Date.now() - statSync(token).mtimeMs > RECLAIM_TOKEN_TTL_MS) unlinkSync(token);
    } catch { }
    return false;
  }
  try {
    const current = readLockSnapshot();
    if (!current || current.raw !== judged.raw || current.mtimeMs !== judged.mtimeMs || current.ino !== judged.ino) return false;
    unlinkSync(configuration.daemonLockFile);
    return true;
  } catch {
    return false;
  } finally {
    closeSync(fd);
    try { unlinkSync(token); } catch { }
  }
}

async function answersAsDaemon(pid: number): Promise<boolean> {
  const state = await readDaemonState();
  if (state?.pid !== pid || !state.httpPort) return false;
  try {
    const response = await fetch(`http://127.0.0.1:${state.httpPort}/list`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(state.controlSecret ? { Authorization: `Bearer ${state.controlSecret}` } : {}),
      },
      body: '{}',
      signal: AbortSignal.timeout(2000),
    });
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * Pid recorded in daemon.state.json.lock by whoever holds the daemon lock.
 * null when the lock file is missing, unreadable, or holds no integer.
 */
export function readDaemonLockHolderPid(): number | null {
  try {
    const raw = readFileSync(configuration.daemonLockFile, 'utf-8').trim();
    return /^\d+$/.test(raw) ? Number(raw) : null;
  } catch {
    return null;
  }
}

/**
 * Release daemon lock by closing handle and deleting lock file
 */
export async function releaseDaemonLock(lockHandle: FileHandle): Promise<void> {
  try {
    await lockHandle.close();
  } catch { }

  try {
    // Never remove a lock another daemon now holds.
    if (readDaemonLockHolderPid() === process.pid) {
      unlinkSync(configuration.daemonLockFile);
    }
  } catch { }
}

// ─── Session persistence (survives daemon restarts) ───

export type PersistedSession = {
  encryptionKey: string;
  encryptionVariant: 'legacy' | 'dataKey';
  seq: number;
  metadataVersion: number;
  agentStateVersion: number;
  metadata: Metadata;
  savedAt: number;
  /** Staged per-user HAPPY_HOME_DIR — a resume must restore this identity
   *  (2026-07-23 incident: resuming under the daemon account 404s). */
  userHomeDir?: string;
  /** Last message seq the session's child delivered to its agent loop — the
   *  resume skip-baseline. Without it a resume falls back to the server-head
   *  seq and swallows messages that arrived while the session had no process
   *  (2026-08-05 incident). */
  lastProcessedSeq?: number;
  /** Per-session orchestration capability restored after daemon restart. */
  agentEnvironment?: SaycodeAgentEnvironment;
  /** File containing context pending delivery on the first explicit user turn. */
  deferredContinuationContextFile?: string;
};

type SessionsFile = {
  preparedMachineLaunches?: Record<string, { createBodyHash: string; snapshot: PersistedSession }>;
  corruptStoreBackup?: string;
  sessions: Record<string, PersistedSession>;
};

export function readPersistedSessions(): Record<string, PersistedSession> {
  if (indeterminateSessionStores.has(configuration.sessionsFile)) return {};
  try {
    if (!existsSync(configuration.sessionsFile)) return {};
    const data = JSON.parse(readFileSync(configuration.sessionsFile, 'utf-8')) as SessionsFile;
    if (!data?.sessions || typeof data.sessions !== 'object') return {};
    return data.sessions;
  } catch {
    return {};
  }
}

export function persistSession(sessionId: string, session: PersistedSession): void {
  // A failed directory flush can leave a newer binding visible. Never replace it with old memory.
  if (indeterminateSessionStores.has(configuration.sessionsFile)) return;
  try {
    let envelope: Record<string, unknown> = {};
    if (existsSync(configuration.sessionsFile)) {
      const raw = readFileSync(configuration.sessionsFile, 'utf8');
      try {
        envelope = JSON.parse(raw);
        if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) throw new SyntaxError('Invalid session envelope');
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        // Preserve all recovery evidence before restoring ordinary writes. Corrupt JSON cannot
        // prove that no machine binding/preparation existed, so keep durable authority fenced.
        const backup = `${configuration.sessionsFile}.${randomBytes(12).toString('hex')}.corrupt`;
        const fd = openSync(backup, 'wx', PRIVATE_FILE_MODE);
        try { writeFileSync(fd, raw, 'utf8'); fsyncSync(fd); } finally { closeSync(fd); }
        if (process.platform !== 'win32') {
          const directory = openSync(dirname(backup), 'r');
          try { fsyncSync(directory); } finally { closeSync(directory); }
        }
        envelope = { corruptStoreBackup: backup };
      }
    }
    if (envelope.corruptStoreBackup && session.agentEnvironment?.[SETUP_TOKEN_BINDING_ENV]) return;
    // Reuse the envelope parsed above. Reading the store again doubled each write's synchronous cost.
    const existing = envelope.sessions && typeof envelope.sessions === 'object'
      ? envelope.sessions as Record<string, PersistedSession> : {};
    existing[sessionId] = retainMachineBinding(existing[sessionId], session, false);
    const tmpFile = configuration.sessionsFile + '.tmp';
    writePrivateFileSync(tmpFile, JSON.stringify({ ...envelope, sessions: existing }));
    renameSync(tmpFile, configuration.sessionsFile);
  } catch (error) {
    logger.debug(`[PERSISTENCE] Failed to persist session ${sessionId}:`, error);
  }
}

/** No ACK on failure. After rename, visibility alone does not establish durability or rollback. */
export type SessionPersistenceResult = { status: 'committed' | 'failed' | 'indeterminate' };

// Process-local quarantine: no reader or best-effort writer may adopt/replace an unacknowledged store.
// Recovery requires an authenticated operation journal to name the exact surviving binding and re-ACK it; no disk rollback is promised.
const indeterminateSessionStores = new Set<string>();

// Validate the resume-critical record shape, retaining unknown metadata/envelope fields for older/newer callers.
const persistedSessionSchema = z.object({
  encryptionKey: z.string().min(1),
  encryptionVariant: z.enum(['legacy', 'dataKey']),
  seq: z.number().int().nonnegative(),
  metadataVersion: z.number().int().nonnegative(),
  agentStateVersion: z.number().int().nonnegative(),
  metadata: z.object({ path: z.string(), host: z.string() }).passthrough(),
  savedAt: z.number(),
  userHomeDir: z.string().optional(),
  lastProcessedSeq: z.number().int().nonnegative().optional(),
  agentEnvironment: z.record(z.string(), z.string().optional()).optional(),
  deferredContinuationContextFile: z.string().optional(),
}).passthrough();
const sessionsFileSchema = z.object({ sessions: z.record(z.string(), persistedSessionSchema) }).passthrough();

/** Re-ACK only the exact binding established by an authenticated recovery operation. Never rewrite disk from stale memory. */
export function recoverPersistedSessionDurably(sessionId: string, expectedBinding: string): SessionPersistenceResult {
  const path = configuration.sessionsFile;
  const failure = (): SessionPersistenceResult => ({ status: indeterminateSessionStores.has(path) ? 'indeterminate' : 'failed' });
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1 || (process.platform !== 'win32' && (info.uid !== process.getuid?.() || (info.mode & 0o777) !== PRIVATE_FILE_MODE))) return failure();
    const data = sessionsFileSchema.parse(JSON.parse(readFileSync(fd, 'utf8')));
    if (data.corruptStoreBackup) return failure();
    if (data.sessions[sessionId]?.agentEnvironment?.HAPPY_AI_AUTH_SETUP_TOKEN_BINDING !== expectedBinding) return failure();
    fsyncSync(fd);
    if (process.platform !== 'win32') {
      const directory = openSync(dirname(path), 'r');
      try { fsyncSync(directory); } finally { closeSync(directory); }
    }
    indeterminateSessionStores.delete(path);
    return { status: 'committed' };
  } catch { return failure(); } finally { if (fd !== undefined) closeSync(fd); }
}

/**
 * Strict, synchronous publication for resume authority changes. The daemon serializes these writes
 * in one process; this is not a cross-process transaction or grant-consumption journal.
 * Windows does not support opening/fsyncing directories through Node; file sync and rename still apply.
 */
export function persistSessionDurably(sessionId: string, session: PersistedSession): SessionPersistenceResult {
  return publishSessionStoreDurably(data => {
    persistedSessionSchema.parse(session);
    return { ...data, sessions: { ...data.sessions, [sessionId]: retainMachineBinding(data.sessions[sessionId], session, true) } };
  });
}

/** Keep original staged credential custody alive while initial creation is uncertain. */
export function preparedMachineLaunchHomeDirs(): string[] {
  // Failure is a reason to skip the orphan sweep, never to delete unknown custody.
  if (!existsSync(configuration.sessionsFile)) return [];
  const data = sessionsFileSchema.parse(JSON.parse(readFileSync(configuration.sessionsFile, 'utf8'))) as SessionsFile;
  if (data.corruptStoreBackup) throw new Error('Session store recovery required before custody cleanup');
  return Object.values(data.preparedMachineLaunches ?? {}).map(p => persistedSessionSchema.parse(p.snapshot).userHomeDir).filter((p): p is string => !!p);
}

/** Cursor/webhook writers cannot roll back a machine authority published by the durable rotation path. */
function retainMachineBinding(previous: PersistedSession | undefined, incoming: PersistedSession, advance: boolean): PersistedSession {
  const before = previous?.agentEnvironment?.[SETUP_TOKEN_BINDING_ENV];
  if (!before || before === incoming.agentEnvironment?.[SETUP_TOKEN_BINDING_ENV]) return incoming;
  let version: unknown;
  try { version = JSON.parse(before)?.version; } catch { return incoming; }
  if (version !== 2) return incoming;
  const old = readSetupTokenResumeSelection(previous!.agentEnvironment)?.binding;
  if (!old || !isMachineSetupTokenBinding(old)) return incoming;
  const after = readSetupTokenResumeSelection(incoming.agentEnvironment)?.binding;
  if (advance && after && isMachineSetupTokenBinding(after) && after.launchId === old.launchId
    && JSON.stringify(after.execution) === JSON.stringify(old.execution) && after.bindingRevision > old.bindingRevision) return incoming;
  if (advance) throw new Error('Machine binding revision cannot move backwards or change execution');
  return { ...incoming, agentEnvironment: { ...incoming.agentEnvironment, [SETUP_TOKEN_BINDING_ENV]: before },
    metadata: { ...incoming.metadata, setupTokenRotation: previous!.metadata.setupTokenRotation } };
}

/** Encryption-only preparation lives in the existing private session store, never the operation journal. */
export function persistPreparedMachineLaunch(launchId: string, createBodyHash: string, snapshot: PersistedSession): SessionPersistenceResult {
  return publishSessionStoreDurably(data => {
    persistedSessionSchema.parse(snapshot);
    return { ...data, preparedMachineLaunches: { ...data.preparedMachineLaunches, [launchId]: { createBodyHash, snapshot } } };
  });
}
export function recoverPreparedMachineLaunch(launchId: string, createBodyHash: string): PersistedSession | null {
  const path = configuration.sessionsFile;
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1 || (process.platform !== 'win32' && (info.uid !== process.getuid?.() || (info.mode & 0o777) !== PRIVATE_FILE_MODE))) return null;
    const data = sessionsFileSchema.parse(JSON.parse(readFileSync(fd, 'utf8'))) as SessionsFile;
    if (data.corruptStoreBackup) return null;
    const prepared = data.preparedMachineLaunches?.[launchId];
    if (!prepared || prepared.createBodyHash !== createBodyHash) return null;
    const snapshot = persistedSessionSchema.parse(prepared.snapshot) as PersistedSession;
    fsyncSync(fd);
    if (process.platform !== 'win32') {
      const directory = openSync(dirname(path), 'r');
      try { fsyncSync(directory); } finally { closeSync(directory); }
    }
    indeterminateSessionStores.delete(path);
    return snapshot;
  } catch { return null; } finally { if (fd !== undefined) closeSync(fd); }
}

function publishSessionStoreDurably(update: (data: SessionsFile) => SessionsFile): SessionPersistenceResult {
  const path = configuration.sessionsFile;
  if (indeterminateSessionStores.has(path)) return { status: 'indeterminate' };
  const temporary = `${path}.${process.pid}.${randomBytes(12).toString('hex')}.tmp`;
  let renamed = false;
  let created = false;
  try {
    let stored: unknown;
    try { stored = JSON.parse(readFileSync(path, 'utf-8')); }
    catch (error) {
      // Corruption, permissions and IO errors must never become an empty store.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      stored = { sessions: {} };
    }
    const parsed = sessionsFileSchema.parse(stored);
    if (parsed.corruptStoreBackup) return { status: 'failed' };
    const contents = JSON.stringify(update(stored as SessionsFile), null, 2);
    const fd = openSync(temporary, 'wx', PRIVATE_FILE_MODE);
    created = true;
    try {
      writeFileSync(fd, contents, 'utf-8');
      if (process.platform !== 'win32') fchmodSync(fd, PRIVATE_FILE_MODE);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(temporary, path);
    renamed = true;
    if (process.platform !== 'win32') {
      const directory = openSync(dirname(path), 'r');
      try { fsyncSync(directory); } finally { closeSync(directory); }
    }
    return { status: 'committed' };
  } catch {
    if (renamed) indeterminateSessionStores.add(path);
    // Codes only: exceptions can contain serialized session/key material.
    logger.debug(`[PERSISTENCE] Durable session write ${renamed ? 'indeterminate' : 'failed'}`);
    return { status: renamed ? 'indeterminate' : 'failed' };
  } finally {
    if (created && !renamed) {
      try { unlinkSync(temporary); } catch { /* Clean up only our own temporary. */ }
    }
  }
}

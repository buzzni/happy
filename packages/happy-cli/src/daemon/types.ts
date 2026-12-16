/**
 * Daemon-specific types (not related to API/server communication)
 */

import { Metadata } from '@/api/types';
import { ChildProcess } from 'child_process';
import type { SaycodeAgentEnvironment } from './sessionEnv';

export interface SessionEncryptionData {
  encryptionKey: Uint8Array;
  encryptionVariant: 'legacy' | 'dataKey';
  seq: number;
  metadataVersion: number;
  agentStateVersion: number;
}

export interface SessionRuntimeState {
  /** Monotonic sequence assigned by the session process to reject delayed reports. */
  reportSeq?: number;
  thinking: boolean;
  hasOpenToolCall: boolean;
  /**
   * True while the agent is blocked waiting on the user (AskUserQuestion or a
   * permission prompt). This is the opposite of idle, but historically the CLI
   * reports such a session as `thinking: false`, so the idle guard needs it as
   * a dedicated signal to avoid reaping a session that is waiting on a human.
   */
  pendingUserInput?: boolean;
  /**
   * Last time a user-originated action was observed for this session (a new
   * prompt starting a turn, or an AskUserQuestion being answered). Absent until
   * the first user interaction is seen. Unlike `updatedAt` this is not a
   * liveness/keep-alive timestamp — it only advances on real user activity.
   */
  lastUserInteractionAt?: number;
  /**
   * Last time the agent finished a turn and went fully idle (busy → not
   * thinking / no open tool call / not waiting on the user). Marks a safe
   * reclamation point — there is no in-flight work to lose — so the reaper can
   * clean a done-and-idle conversation well before the multi-day absolute cut.
   */
  lastTurnEndAt?: number;
  /** Cumulative assistant turns reported by this session process. */
  assistantTurns?: number;
  /** Cumulative provider-neutral billable tokens reported by this session process. */
  providerTokens?: number;
  /**
   * True once this conversation has launched a background job (e.g. a Bash tool
   * call with run_in_background). Such a session may look idle at turn end while
   * its detached work is still running, so it is exempted from the aggressive
   * turn-end reap and falls back to the conservative absolute idle cut.
   */
  launchedBackgroundJob?: boolean;
  /**
   * Last message seq the session process delivered to its agent loop. A resume
   * uses this as the skip baseline so messages that arrived while the session
   * had no process are replayed instead of being swallowed by the server-head
   * baseline. Absent for sessions running an older CLI.
   */
  lastProcessedSeq?: number;
  /** 'local' = a terminal is attached to this session; 'remote' = app-driven. */
  mode?: 'local' | 'remote';
  /**
   * Whether `scode`'s native Codex screen is attached (Saycode Desktop specs/terminal-native-agent). That screen
   * attaches to a remote-mode session, so `mode` does not show the person at it. Absent unless a screen was lent.
   */
  terminalScreen?: boolean;
  updatedAt: number;
}

/**
 * Session tracking for daemon
 */
export interface TrackedSession {
  startedBy: 'daemon' | string;
  /** Saycode Desktop specs/terminal-native-agent: spawned to lend a native screen to `scode` (runs local with a person at it). */
  terminalAttach?: boolean;
  /** Absolute launch cwd, persisted before the session-start webhook arrives. */
  directory?: string;
  happySessionId?: string;
  /**
   * Session this child was spawned to resume. Unlike `happySessionId` it is set
   * at spawn time, so the resume guard can see that a child is already attached
   * during the window before the session webhook arrives — a window the spawn's
   * 60s webhook timeout ends without killing the child (2026-09-11 incident).
   */
  resumeTargetSessionId?: string;
  happySessionMetadataFromLocalWebhook?: Metadata;
  runtime?: SessionRuntimeState;
  encryption?: SessionEncryptionData;
  pid: number;
  childProcess?: ChildProcess;
  error?: string;
  directoryCreated?: boolean;
  message?: string;
  /**
   * Resume skip-baseline restored from disk after a daemon restart. While the
   * session's own child is alive, `runtime.lastProcessedSeq` is the
   * authoritative value; this field only carries it across daemon restarts for
   * sessions preserved on disk (runtime is deliberately not fabricated for
   * those — the idle guard's stale-runtime protection depends on its absence).
   */
  persistedLastProcessedSeq?: number;
  /** tmux session identifier (format: session:window) */
  tmuxSessionId?: string;
  /**
   * Absolute path to a tmp HAPPY_HOME_DIR staged for this session's child
   * process. Present only when the spawn request carried per-user Happy
   * credentials. The daemon removes this directory when the child exits or
   * sweeps it on next startup if cleanup was missed.
   */
  userHomeDir?: string;
  /** Per-session capability restored only when this daemon resumes the child. */
  agentEnvironment?: SaycodeAgentEnvironment;
  /**
   * The managed account this daemon handed an unbound shared-PC session at spawn, moved by an account switch
   * (Saycode specs/shared-pc-session-account-continuation). Kept in the daemon state file; a resume records it afresh.
   */
  sharedSetupTokenAccount?: string;
  /** Accounts this daemon moved that session off, oldest first: a session that missed a move still names one. */
  sharedSetupTokenAccountsLeft?: string[];
  /** Persistent file consumed only after the first explicit user turn is accepted. */
  deferredContinuationContextFile?: string;
}

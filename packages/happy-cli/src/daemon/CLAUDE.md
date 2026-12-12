# Happy CLI Daemon: Control Flow and Lifecycle

The daemon is a persistent background process that manages Happy sessions, enables remote control from the mobile app, and handles auto-updates when the CLI version changes.

## 1. Daemon Lifecycle

### Starting the Daemon

Command: `happy daemon start`

Control Flow:
1. `src/index.ts` receives `daemon start` command
2. Spawns detached process via `spawnHappyCLI(['daemon', 'start-sync'], { detached: true })`
3. New process calls `startDaemon()` from `src/daemon/run.ts`
4. `startDaemon()` performs startup:
   - Sets up shutdown promise and handlers (SIGINT, SIGTERM, uncaughtException, unhandledRejection)
   - Version check: `isDaemonRunningSameVersion()` reads daemon.state.json, compares `startedWithCliVersion` with `configuration.currentCliVersion`
   - If version mismatch: calls `stopDaemon()` to kill old daemon before proceeding
   - If same version running: exits with "Daemon already running"
   - Lock acquisition: `acquireDaemonLock()` creates exclusive lock file to prevent multiple daemons
   - Authentication: `authAndSetupMachineIfNeeded()` ensures credentials exist
   - State persistence: writes PID, version, HTTP port to daemon.state.json
   - HTTP server: starts on random port for local CLI control (list, stop, spawn)
   - WebSocket: establishes persistent connection to backend via `ApiMachineClient`
   - RPC registration: exposes `spawn-happy-session`, `stop-session`, `requestShutdown` handlers
   - Heartbeat loop: every 60s by default checks for version updates and prunes dead sessions
5. Awaits shutdown promise which resolves when:
   - OS signal received (SIGINT/SIGTERM)
   - HTTP `/stop` endpoint called
   - RPC `requestShutdown` invoked
   - Uncaught exception occurs
6. On shutdown, `cleanupAndShutdown()` performs:
   - Clears heartbeat interval
   - Updates daemon state to "shutting-down" on backend
   - Disconnects WebSocket
   - Stops HTTP server
   - Deletes daemon.state.json
   - Releases lock file
   - Exits process

### Version Mismatch Auto-Update (bundle handoff)

aplus `specs/codexcli-daemon-restart-drain` R4·R18·R25 (`restartDrainRuntime.ts`, `daemonHandoffAutomationGate.ts`):
1. Each heartbeat checks `dist/index.mjs`: a size/mtime change triggers a sha256 compare against the
   bundle the daemon booted from (`identity.executable`). A reinstall with identical bytes is not a replacement.
2. Pre-wait: admission stays open and automation keeps running. At the first heartbeat with no turn in
   flight, no automation and no terminal typed into in the last 10 minutes, the daemon preflights the new
   bundle, opens a grace-0 restart drain, re-checks, and hands off (teardown → `daemon start` ×3).
   Long-lived idle sessions do not block this — sessions are detached and survive the restart.
3. After 30 min (`HAPPY_DAEMON_HANDOFF_PREWAIT_CAP_MS`) it drains with grace 120 s instead — unless a
   terminal is in use; after 24 h (`HAPPY_DAEMON_HANDOFF_TERMINAL_CAP_MS`) it publishes
   `lifecycle.pendingHandoff.forceAvailable` and drains on the next beat (machine RPC
   `restart-drain:force-handoff` = "지금 교대" pulls that forward).

### Restart drain

`restartDrain.ts` / `restartDrainRuntime.ts`: closes spawn·resume admission (`code: 'daemon-restarting'` +
`deadlineAt`, retryable) and pauses the automation runners, then waits until no turn is in flight
(`thinking || hasOpenToolCall`; `pendingUserInput` is not waited for), no automation and no busy terminal,
or until the per-reason grace (0~300 s). Turns are never killed. Started by the loopback control routes
`/restart-drain/{capabilities,begin,status}` (lease-renewed; an abandoned `stop` is called off, an
abandoned `restart` finishes itself), the bundle handoff, or POSIX `SIGHUP`. Each finished drain appends
one line to `HAPPY_HOME_DIR/restart-drain-outcomes.jsonl` (counts only) and logs `[RESTART_DRAIN]`.
Published as `daemonState.lifecycle`. The Windows standalone trial keeps its own shutdown drain and does
not advertise this one.

### Terminal workers

aplus `specs/terminal-survive-runner-restart` (opt-in `HAPPY_TERMINAL_WORKER=1` this release): direct
terminals' PTYs live in a detached `happy terminal-worker` process, adopted by the next daemon at start
(before the state file names the new port). A ready restart drain decides keep/close
(`terminalWorker/survivalDecision.ts`); handoff and `cleanupAndShutdown` call `terminalWorkers.stop()`
after `stopControlServer()` — kept workers are only let go of, otherwise shut down. Details and the
fail-safe adoption rules: `docs/terminal-worker.md`.

### Stopping the Daemon

Command: `happy daemon stop [--for-restart [--reason r] [--grace N] [--no-wait]]`, `happy daemon restart`

`stopDaemon()` (`controlClient.ts` → `restartDrainClient.ts`):
1. A daemon advertising `daemon-restart-drain-v1`: begin a drain (plain stop = grace 0; `--for-restart`
   uses the reason's grace, e.g. env-reapply/account-switch 15 s), poll status, `/stop` once ready, wait 10 s.
2. An older daemon: `/stop`, wait 15 s.
3. Only then, and only if `daemon.state.json` `identity` (start time, boot id) still matches the live pid,
   SIGKILL the daemon process. Session processes are never signalled. A refusal (401/409) stays a refusal.
4. On shutdown `cleanupAndShutdown()` marks the state file `stopped` and keeps `trackedSessions` so the
   next daemon re-adopts the still-running sessions.
5. Every exit path (shutdown, bundle handoff, fatal) and a ready drain's `closeTerminalsForRestart` call
   `drainBashRpcs()` first thing: it closes `bash` admission synchronously (new and queued commands get the
   retryable `DAEMON_BUSY`) and waits up to 5 s from that call for running ones; the result is awaited just
   before `apiMachine.shutdown()`, so the wait overlaps the teardown and stays inside step 3's 10 s. Why: a
   shell still writing after the daemon exits dies of SIGPIPE without its EXIT trap and leaves the shared
   `saycode-desktop-write.lock` behind. Commands past the bound are not signalled — SIGTERM would reach only
   the outer `/bin/sh -c`, not the lock-owning subshell — and are counted in the log.

## 2. Session Management

### Daemon-Spawned Sessions (Remote)

Initiated by mobile app via backend RPC:
1. Backend forwards RPC `spawn-happy-session` to daemon via WebSocket
2. `ApiMachineClient` invokes `spawnSession()` handler
3. `spawnSession()`:
   - Creates directory if needed
   - Spawns detached Happy process with `--happy-starting-mode remote --started-by daemon`
   - Adds to `pidToTrackedSession` map
   - Sets up 10-second awaiter for session webhook
4. New Happy process:
   - Creates session with backend, receives `happySessionId`
   - Calls `notifyDaemonSessionStarted()` to POST to daemon's `/session-started`
5. Daemon updates tracking with `happySessionId`, resolves awaiter
6. RPC returns session info to mobile app

#### Extension MCP servers (`launchMcpServers`)

aplus-dev-studio-desktop `specs/extension-session-and-worktree-hooks`: `spawn-happy-session` and
`resume-happy-session` take an optional `launchMcpServers` map (advertised as `daemonState.launchMcpServers: 1`)
and answer `launchMcpDropped: [{ name, reason: 'name-conflict' | 'invalid' | 'unsupported-agent' }]` when they
dropped any (`src/aplus/launchMcpServers.ts`). An entry may name the `extensionId` that added it; the session process
allows it by that extension under the organization's integration rule, and judges one without it by what it runs
(aplus-dev-studio-desktop `specs/org-integration-control` R13). The organization's MCP map is built by the session process, not
the daemon, so the daemon passes the survivors as the one-shot `HAPPY_INITIAL_LAUNCH_MCP_SERVERS` seed (a tmux
launch, whose env becomes `-e` argv, gets an owner-only file via `HAPPY_INITIAL_LAUNCH_MCP_SERVERS_FILE`). The CLI
bootstrap (`index.ts`) takes it out of the env before anything spawns (`aplus/launchMcpSeed.ts`); the Claude/Codex
runner puts the servers under every server the session already has, which always wins a name: internal (`happy`,
`cua-driver`), `/api/me/mcp-config`, Claude user/local/project (`.claude.json`, `.mcp.json`) and Codex
`config.toml` (checked through `config/read` in `CodexAppServerClient`; unreadable = not applied). For the answer
the daemon looks up the organization's names while the child starts (`fetchAplusMcpServerNames`, one try, no
`process.env` writes) and reads Claude's config files; a failed lookup only leaves those conflicts unreported, and
Codex `config.toml` conflicts are enforced but never reported. Values (args, env, headers) are never logged, never captured into
`agentEnvironment` and never kept for daemon-started resumes — those resume without the servers.

### Terminal-Spawned Sessions

User runs `happy` directly:
1. CLI auto-starts daemon if configured
2. Happy process calls `notifyDaemonSessionStarted()` 
3. Daemon receives webhook, creates `TrackedSession` with `startedBy: 'happy directly...'`
4. Session tracked for health monitoring

### Session Termination

Via RPC `stop-session` or health check:
1. `stopSession()` finds session by `happySessionId`
2. Sends SIGTERM to process
3. `on('exit')` handler removes from tracking map

Idle cleanup (session idle reaper + `project-session-idle-stop` policy stops) is
being redesigned to stop killing in-use sessions — see
`docs/superpowers/specs/2026-07-04-session-idle-cleanup-guardrails-design.md`
for the activity-signal / stop-guard / grace-window design.

Never-used sessions (project opened, no prompt ever sent) report a live-but-idle
runtime forever, so neither the turn-end reap (needs `lastTurnEndAt`) nor the
zombie sweep (needs runtime silence) reclaims them — they would otherwise sit
until the 24h absolute cut. `sweepEmptySessions` (heartbeat-local, if-idle so the
stop guard re-validates) reaps them after `HAPPY_DAEMON_SESSION_EMPTY_REAPER_MS`
(default 15m; `0` disables).

## 3. HTTP Control Server

Local HTTP server (127.0.0.1 only) provides:
- `/session-started` - webhook for sessions to report themselves
- `/list` - returns tracked sessions
- `/stop-session` - terminates specific session
- `/spawn-session` - creates new session (used by integration tests)
- `/stop` - graceful daemon shutdown (409 `drain-in-progress` while a restart drain is not yet ready; 409 `handing-off` + `code: RESTART_DRAIN_HANDING_OFF` while the daemon replaces or stops itself)
- `/restart-drain/{capabilities,begin,status}` - restart drain (see above)

## 4. Process Discovery and Cleanup

### Doctor Command

`happy doctor` uses `ps aux | grep` to find all Happy processes:
- Production: matches `happy.mjs`, `happy` (or legacy `happy-coder`), `dist/index.mjs`
- Development: matches `tsx.*src/index.ts`
- Categorizes by command args: daemon, daemon-spawned, user-session, doctor

### Clean Runaway Processes

`happy doctor clean`:
1. `findRunawayHappyProcesses()` filters for likely orphans
2. `killRunawayHappyProcesses()`:
   - Sends SIGTERM
   - Waits 1 second
   - Sends SIGKILL if still alive

## 5. State Persistence

### daemon.state.json
```json
{
  "pid": 12345,
  "httpPort": 50097,
  "startTime": "8/24/2025, 6:46:22 PM",
  "startedWithCliVersion": "0.9.0-6",
  "lastHeartbeat": "8/24/2025, 6:47:22 PM",
  "daemonLogPath": "/path/to/daemon.log",
  "identity": { "pid": 12345, "startedAt": 1761190000000, "bootId": "…", "executable": { "path": "…/dist/index.mjs", "size": 1, "mtimeMs": 1, "sha256": "…" } }
}
```
`identity` (R18) is read once at boot and compared before any path signals a daemon (R19): a live pid
with a different start time or boot id is someone else's process.

### Lock File
- Created with O_EXCL flag for atomic acquisition
- Contains PID for debugging
- Prevents multiple daemon instances
- Cleaned up on graceful shutdown

## 6. WebSocket Communication

`ApiMachineClient` handles bidirectional communication:
- Daemon to Server: machine-alive, machine-update-metadata, machine-update-state
- Server to Daemon: rpc-request (spawn-happy-session, stop-session, requestShutdown)
- All data encrypted with TweetNaCl

## 7. Integration Testing Challenges

Version mismatch test simulates npm upgrade:
- Test modifies package.json, rebuilds with new version
- Daemon's compiled version != package.json on disk
- Critical timing: heartbeat interval must not fire while dist/ is being rebuilt
- pkgroll doesn't update compiled imports, must use full pnpm build

# Improvements

I do not like how

- daemon.state.json file is getting hard removed when daemon exits or is stopped. We should keep it around and have 'state' field and 'stateReason' field that will explain why the daemon is in that state
- If the file is not found - we assume the daemon was never started or was cleaned out by the user or doctor
- If the file is found and corrupted - we should try to upgrade it to the latest version? or simply remove it if we have write access

- posts helpers for daemon do not return typed results
- I don't like that daemonPost returns either response from daemon or { error: ... }. We should have consistent envelope type

- we loose track of children processes when daemon exits / restarts - we should write them to the same state file? At least the pids should be there for doctor & cleanup

- caffeinate process is not tracked in state at all & might become runaway
- caffeinate is also started by individual sesions - we should not do that for simpler cleanup 

- the port is not protected - lets encrypt something with a public portion of the secret key & send it as a signature along the rest of the unencrypted payload to the daemon - will make testing harder :/


# Machine Sync Architecture - Separated Metadata & Daemon State

## Data Structure (Similar to Session's metadata + agentState)

```typescript
// Static machine information (rarely changes)
interface MachineMetadata {
  host: string;              // hostname
  platform: string;          // darwin, linux, win32
  happyCliVersion: string;   
  homeDir: string;           
  happyHomeDir: string;
}

// Dynamic daemon state (frequently updated)
interface DaemonState {
  status: 'running' | 'shutting-down' | 'offline';
  pid?: number;
  httpPort?: number;
  startedAt?: number;
  shutdownRequestedAt?: number;
  shutdownSource?: 'mobile-app' | 'cli' | 'os-signal' | 'unknown';
}
```

## 1. CLI Startup Phase

Checks if machine ID exists in settings:
- If not: creates ID locally only (so sessions can reference it)
- Does NOT create machine on server - that's daemon's job
- CLI doesn't manage machine details - all API & schema live in daemon subpackage

## 2. Daemon Startup - Initial Registration

### REST Request: `POST /v1/machines`
```json
{
  "id": "machine-uuid-123",
  "metadata": "base64(encrypted({
    'host': 'MacBook-Pro.local',
    'platform': 'darwin',
    'happyCliVersion': '1.0.0',
    'homeDir': '/Users/john',
    'happyHomeDir': '/Users/john/.happy'
  }))",
  "daemonState": "base64(encrypted({
    'status': 'running',
    'pid': 12345,
    'httpPort': 8080,
    'startedAt': 1703001234567
  }))"
}
```

### Server Response:
```json
{
  "machine": {
    "id": "machine-uuid-123",
    "metadata": "base64(encrypted(...))",  // echoed back
    "metadataVersion": 1,
    "daemonState": "base64(encrypted(...))",  // echoed back
    "daemonStateVersion": 1,
    "active": true,
    "lastActiveAt": 1703001234567,
    "createdAt": 1703001234567,
    "updatedAt": 1703001234567
  }
}
```

## 3. WebSocket Connection & Real-time Updates

### Connection Handshake:
```javascript
io(serverUrl, {
  auth: {
    token: "auth-token",
    clientType: "machine-scoped",
    machineId: "machine-uuid-123"
  }
})
```

### Heartbeat (every 20s):
```json
// Client -> Server
socket.emit('machine-alive', {
  "machineId": "machine-uuid-123",
  "time": 1703001234567
})
```

## 4. Daemon State Updates (via WebSocket)

### When daemon status changes:
```json
// Client -> Server
socket.emit('machine-update-state', {
  "machineId": "machine-uuid-123",
  "daemonState": "base64(encrypted({
    'status': 'shutting-down',
    'pid': 12345,
    'httpPort': 8080,
    'startedAt': 1703001234567,
    'shutdownRequestedAt': 1703001244567,
    'shutdownSource': 'mobile-app'
  }))",
  "expectedVersion": 1
}, callback)

// Server -> Client (callback)
// Success:
{
  "result": "success",
  "version": 2,
  "daemonState": "base64(encrypted(...))"
}

// Version mismatch:
{
  "result": "version-mismatch",
  "version": 3,
  "daemonState": "base64(encrypted(current_state))"
}
```

### Machine metadata update (rare):
```json
// Client -> Server
socket.emit('machine-update-metadata', {
  "machineId": "machine-uuid-123",
  "metadata": "base64(encrypted({
    'host': 'MacBook-Pro.local',
    'platform': 'darwin',
    'happyCliVersion': '1.0.1',  // version updated
    'homeDir': '/Users/john',
    'happyHomeDir': '/Users/john/.happy'
  }))",
  "expectedVersion": 1
}, callback)
```

## 5. Mobile App RPC Calls

### Stop Daemon Request:
```json
// Mobile -> Server
socket.emit('rpc-call', {
  "method": "machine-uuid-123:stop-daemon",
  "params": "base64(encrypted({
    'reason': 'user-requested',
    'force': false
  }))"
}, callback)

// Server forwards to Daemon
// Daemon -> Server (response)
callback("base64(encrypted({
  'message': 'Daemon shutdown initiated',
  'shutdownAt': 1703001244567
}))")
```

### Flow when daemon receives stop request:
1. Daemon receives RPC `stop-daemon`
2. Updates daemon state immediately:
```json
socket.emit('machine-update-state', {
  "machineId": "machine-uuid-123",
  "daemonState": "base64(encrypted({
    'status': 'shutting-down',
    'shutdownRequestedAt': 1703001244567,
    'shutdownSource': 'mobile-app'
  }))",
  "expectedVersion": 2
})
```
3. Sends acknowledgment back via RPC callback
4. Performs cleanup
5. Final state update before exit:
```json
socket.emit('machine-update-state', {
  "machineId": "machine-uuid-123", 
  "daemonState": "base64(encrypted({
    'status': 'offline'
  }))",
  "expectedVersion": 3
})
```

## 6. Server Broadcasts to Clients

### When daemon state changes:
```json
// Server -> Mobile/Web clients
socket.emit('update', {
  "id": "update-id-xyz",
  "seq": 456,
  "body": {
    "t": "update-machine",
    "id": "machine-uuid-123",
    "daemonState": {
      "value": "base64(encrypted(...))",
      "version": 2
    }
  },
  "createdAt": 1703001244567
})
```

### When metadata changes:
```json
socket.emit('update', {
  "id": "update-id-abc",
  "seq": 457,
  "body": {
    "t": "update-machine",
    "id": "machine-uuid-123",
    "metadata": {
      "value": "base64(encrypted(...))",
      "version": 2
    }
  },
  "createdAt": 1703001244567
})
```

## 7. GET Machine Status (REST)

### Request: `GET /v1/machines/machine-uuid-123`
```http
Authorization: Bearer <token>
```

### Response:
```json
{
  "machine": {
    "id": "machine-uuid-123",
    "metadata": "base64(encrypted(...))",
    "metadataVersion": 2,
    "daemonState": "base64(encrypted(...))",
    "daemonStateVersion": 3,
    "active": true,
    "lastActiveAt": 1703001244567,
    "createdAt": 1703001234567,
    "updatedAt": 1703001244567
  }
}
```

## Key Design Decisions

1. **Separation of Concerns**: 
   - `metadata`: Static machine info (host, platform, versions)
   - `daemonState`: Dynamic runtime state (status, pid, ports)

2. **Independent Versioning**:
   - `metadataVersion`: For machine metadata updates
   - `daemonStateVersion`: For daemon state updates
   - Allows concurrent updates without conflicts

3. **Encryption**: Both metadata and daemonState are encrypted separately

4. **Update Events**: Server broadcasts use same pattern as sessions:
   - `t: 'update-machine'` with optional metadata and/or daemonState fields
   - Clients only receive updates for fields that changed

5. **RPC Pattern**: Machine-scoped RPC methods prefixed with machineId (like sessions)



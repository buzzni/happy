# Local PII transformation boundary

`src/pii/` implements the first, pure-transformation phase of the approved Desktop
`specs/pii-masking-gateway` plan. It is not wired into a running agent yet and does
not imply that existing sessions are protected. `@napi-rs/keyring` is pinned to 2.1.2 and loaded only for macOS/Linux key custody.

- `textBlock` maps NFKC detection offsets to original UTF-16 spans. Partial source
  expansions include the whole original character for lossless restoration; normalization
  mismatches fail closed. Original spelling is never rewritten.
- `detect` owns ordered identifier rules and block-scoped context. `table` owns one
  synchronous session mapping, exact-source lookup, canonical values, variant numbers,
  literal-bracket escaping and restoration. Do not create a table per HTTP request.
- `request` transforms system/message text, tool results, prior tool inputs, and tool/schema prose.
  Signed thinking and model/control fields remain unchanged. Its history is local
  session memory, including block context, used to flag values that become protected after earlier transmission.
  `mask()` returns an explicit `commitExposure()` operation. The gateway calls it
  only when attempting an upstream send; rejected local requests do not count as exposed.
- `restore` owns bounded per-content-block streaming restoration. The gateway must
  feed decoded SSE strings in event order, use JSON mode for `partial_json`, flush at
  content-block end, and never send thinking through this transformer.
- `corpus` and `evaluation` are offline synthetic test/measurement harnesses, not
  production telemetry. Never log or send the mapping or corpus replacements.

## Chosen rule details

Unseparated licenses use a 11–28 prefix and twelve digits; formatted licenses use
`NN-NN-NNNNNN-NN`. Passport context admits one ASCII letter plus eight digits, or
one letter, three digits, one letter and four digits (case insensitive). Account
context admits ten to fourteen digits with optional single spaces/hyphens. Email
local parts are bounded to 64 ASCII characters. Domestic-only card prefixes include
`9`, JCB, UnionPay and Discover in addition to the legacy Desktop allowlist; Luhn and 15–19 digits still apply, with 14 digits for Diners 300–305/36/38/39.
The domestic prefix evidence is [Toss Payments BIN documentation](https://docs.tosspayments.com/resources/glossary/bin).

Alias number and spelling index each stop at 999,999,999. The longest alias is 30
UTF-16 units, so the fully JSON-escaped buffer limit is 180 units. Capacity exhaustion
is an error, not a reason to pass an original value through. Reconsider these limits
if long-lived conversation capacity or provider wire formats change.

## Verification

From `packages/happy-cli`:

```sh
npx vitest run --project unit src/pii
npm run typecheck
node --import tsx --input-type=module -e 'import {createCorpus} from "./src/pii/corpus.ts"; import {evaluateCorpus,benchmarkRequest} from "./src/pii/evaluation.ts"; console.log(JSON.stringify({corpus:evaluateCorpus(createCorpus()),benchmark:benchmarkRequest()},null,2))'
```

The harness has at least 240 synthetic positives per type, an additional 2,000-row
resident-ID CSV, one allowed corporate-ID false positive, and at least 1 MiB of
code/log negatives with EAN-13, epoch and long order-number cases. Its thresholds
only describe this corpus; they do not certify real-world recall or authorize release.
Linux timings do not accept the M4-specific p95 requirement. Reassess on independent
corpus additions, rule changes and the Phase 5 release gate.

## Loopback gateway preparation (Phase 2)

`src/piiGateway/gateway` validates the token-prefixed POST `/v1/messages` endpoint,
blocks unknown content formats before forwarding, removes image/document sources,
and uses fixed failure codes with aggregate-only event callbacks. Credentials are
forwarded in request memory and never persisted or logged. `upstreamResponse`
transforms SSE frames and preserves signed thinking; the HTTP layer handles UTF-8
and backpressure. Errors after an upstream send attempt do not claim the request
was never sent.

`egress` reuses the sandbox destination resolver, permits only the existing
`claude.ai` / `platform.claude.com` authentication hosts, and rejects model/telemetry
hosts before DNS. It supports an original HTTP(S) proxy chain and sets uppercase
and lowercase proxy variables with loopback `NO_PROXY`. Native Claude refresh-host
acceptance is still T20b; the allowlist is not evidence that refresh was tested.

These components are not wired into daemon spawn or Desktop session events yet.
Protected cache persistence, OS key custody, settings pinning and real-CLI egress
acceptance remain required before any project is advertised as protected. The approved OS keyring dependency and local key-store components are described below;
actual runtime wiring and platform acceptance remain pending.

Run the related component tests with:

```sh
npx vitest run --project unit src/pii src/piiGateway
```

## Implementation review follow-up

The Claude Opus 5.5/high review found missed punctuation/phone/card forms, greedy
adjacent accounts, timestamp-key false exclusions, lost history/tool-input context,
and a streaming lifetime deadline. Regression tests cover these and exposure
warnings after an unsent discovery. A response now has a header deadline followed
by an inactivity deadline. Server-side tool input and citations pass unchanged;
only client tool input is restored. Retry status/headers are retained.

`upstreamTransport` owns a single HTTPS CONNECT tunnel through the daemon's proxy,
with certificate/hostname verification enabled. Provider credentials remain inside
TLS; CONNECT rejection never falls back to a direct request. HTTP targets retain
HTTP proxy semantics. The gateway's Axios dependency already existed. Request data,
proxy credentials and mapping values must never be logged in transport failures.

Synthetic corpus thresholds (`corpusThresholdsMet`) are not release authorization.
Independent challenge samples expose contextless account/passport misses and numeric
file/cloud-ID/epoch false positives. A separate holdout, actual CLI acceptance and
M4 measurement are still required. The auth-only CLI egress component must not be
wired indiscriminately into child tools: normal npm/git/MCP networking needs a
verified separate path without weakening model/telemetry interception.

The approved keyring scope covers macOS/Linux only; Windows keeps the approved
DPAPI contract. The exact keyring dependency is installed; actual OS acceptance remains pending. Known account/passport canonical matching, evidence-gated file context and 14-digit
Diners support were approved on 2026-10-29 and are implemented as local components.

Review validation (2026-10-29): the official unit project passed 117 tests in eight
files, including its CLI builds/typechecking. A local trusted test certificate and
HTTPS upstream behind an HTTP CONNECT proxy verified encrypted credentials, masked
request content and restored response text. This is not real-CLI/OS release acceptance.

## Local persistence components (approved 2026-10-29)

`readContext` accepts proof only from a trusted local Read execution resolver, bound
by tool-use id, path, identity and file version. No resolver means no inheritance.
The CLI evidence producer is not wired yet; do not treat arbitrary current filesystem
stat data as proof of the file version that an earlier Read actually consumed.

`PiiRequestMasker.snapshot/restore` preserve aliases, spelling variants, exposure
history/context and Read context. These contain originals and must never cross RPC,
telemetry, troubleshooting bundles or Saycode backups. `PiiProtectionStore` owns a
private directory of protected markers and AES-256-GCM records. Provider id, format
and backend are authenticated; each save has a fresh nonce. Keep its record/key
roots under private daemon-local storage, outside logs and collected directories.
Production configuration and collector exclusion acceptance are still pending.

`create` is distinct from `load`: missing keys or partial creation never generate a
replacement key. `save` accepts only a masker created/loaded by that store at the
current generation. Attach the continuation's session reference before releasing
the old session. Forks receive independent keys; only final reference release may
delete state. Mutations use the existing owned file lock and atomic file writes.
Interrupted deletion stays unavailable rather than recreating a key; an explicit
orphan-recovery workflow is not implemented yet.

Key custody pins Linux Secret Service without keyutils fallback. A new headless
Linux file backend is chosen only when bus/display configuration and the runtime
bus path are absent. Errors or uncertain availability do not count as absence.
Windows does not import keyring: DPAPI wraps both machine and current-user scope,
with a current-user directory ACL, using fixed PowerShell scripts and stdin/stdout.
Keys and raw exceptions never appear in process arguments or diagnostic output.

Validation: 134 related tests and official CLI builds/typechecking passed. Frozen
lockfile validation and Linux native import passed. Actual Secret Service access
was denied by the current execution environment; it did not fall back to a file.
macOS Keychain, Windows DPAPI/ACL and cross-platform packaged native smoke remain
unverified. Linux packages carry `LICENSE.third-party.md`; verify its inclusion in
release artifacts. No release or protected runtime entry point is enabled.

## Remote OS validation (2026-10-29)

On Windows 10 with Node 22.23.1, repeated PowerShell `Set-Acl` required an
unnecessary security privilege. The implementation now uses
`Directory.SetAccessControl` with the same current-user-only ACL. Real DPAPI
create/read, a fresh-process resume, corrupt-blob rejection, protected ACL checks,
deletion and missing-key rejection passed. Initial failed-probe test keys were
removed through the corrected custody API and all temporary test files cleaned up.
A Windows-only regression test covers repeated ACL application and custody access.

On macOS arm64 with verified official Node 22.23.1 and keyring 2.1.2, native load
and absent-entry lookup passed, but Keychain writes were denied in the SSH session
because user interaction was unavailable. No unlock or access-policy change was
performed. The diagnostic service was absent afterward; the isolated test runtime
and dependencies were removed. This does not accept macOS custody or OS reboot,
cross-user/cross-machine, launchd and runtime-upgrade behavior.

Related local tests: 116 passed, one Windows-only test skipped on Linux; typecheck
passed. Provider authentication headers remain distinct from request-body PII.
Body SECRET expansion was explicitly approved on 2026-10-29 and is implemented
in the pure/request/gateway components. `secrets` owns raw span detection for
known provider prefixes, JWT/Bearer, PEM private keys and explicit secret fields.
SECRET spans take precedence over PII; equality is case-sensitive and retains
Unicode and escaping. Structured tool-input secret strings retain field context
in snapshot v2 (v1 remains readable). Nontext structured secret values, incomplete
quoted values/private-key blocks and values above 65,536 UTF-16 units fail closed.
Actual transport authentication headers are unchanged. Unlabelled arbitrary
credentials are not guaranteed to be detected. No runtime entry point is enabled.

Synthetic tests cover 240 SECRET corpus positives across eight shapes, independent
negative examples, prior exposure, case/Unicode distinctions, chunked JSON restore,
encrypted persistence/resume and upstream body/authentication/error boundaries.

Validation of SECRET expansion: official related unit run (including CLI builds)
passed 156 tests with one Windows-only skip. Final focused runs after parser and
strict snapshot-version hardening passed 138 pure/persistence tests plus 19
gateway/egress tests, with the same one skip; final typechecking passed. SECRET corpus precision/recall were
240/240 with zero observed false positives. This synthetic result does not accept
overall R17, platform custody or release readiness.

## Durable forwarding boundary (2026-10-29)

`piiGateway/session` connects explicit create/resume/fork to the local protection
store before opening a gateway. Each request serializes discovery, conservative
exposure commit and encrypted snapshot save before opening the upstream transport.
A failed save permanently blocks that gateway; a fresh lifecycle must explicitly
load valid state. A deadline expiring during save never permits later forwarding.
Exposure may conservatively include a request cancelled immediately after saving.
Closing the gateway does not delete conversation references. Only the existing
explicit release operation owns final-reference deletion. Stale concurrent owners
fail the generation check before transmission.

This is an internal lifecycle boundary, not daemon/Claude spawn activation. The
current CLI's process-wide auth-only proxy also catches HTTP MCP traffic; restoring
Bash child proxy variables alone does not solve that path. SDK 0.3.308 exposes no
per-HTTP-MCP proxy field. The separate mandatory sandbox also replaces proxy env.
A local network-tool broker would change tool execution/permission responsibilities;
that additional design was explicitly approved on 2026-10-29 in the Desktop plan. Keep protection
entry points closed; do not weaken auth-only routing to a provider-host denylist.

Validation: official related run passed 31 tests with CLI builds. Final focused
run after create/load alignment and stale-owner coverage passed 25 gateway/egress/
session tests; the seven protection-store tests also passed. These tests use local
HTTP and synthetic data, not a live provider or actual Claude execution. Final
typechecking passed.


## Approved PC-local network-tool boundary (2026-10-29)

`toolBroker` reuses the existing launcher grant primitives but does not reuse the
Linux-only cloud executor. It authenticates MCP sessions, pins the host catalogue,
authorizes original policy identities on every call, bounds execution and cancels
on revocation. Unproven termination fences the session and is returned as failure,
not reported as stopped. An authorizer receives a copy of arguments so mutation
cannot silently alter what is executed. The host must supply the full machine and
ordinary session permission decision; that product adapter is still pending.

`mcpTools` wraps host-owned authenticated Clients for HTTP, SSE and stdio. Upstream
transport, credentials and OAuth stay with their existing owner. Stable provider
tool names are hashes; policy checks still use the original server/tool identity.
Catalogue pagination is bounded and rejects duplicates/cursor cycles. A cancelled
MCP request does not prove a remote side effect stopped, so it cannot be retried
optimistically. Dynamic configuration/authentication generations require rebuilding
this boundary in the future daemon integration.

`execution` composes durable state, model gateway, auth-only egress and tool broker.
Provider env is a separate object; the host process env is untouched and upstream
proxy configuration is captured before provider overrides. Revocation closes all
three routes. Candidate provider options expose no built-in tools and only the
local broker. They are not yet enforced by the production daemon/spawn boundary.

Validation: 41 related tests passed with official CLI builds/typechecking. The
opt-in real-CLI test uses Claude 2.1.299, SDK 0.3.308, isolated HOME/config,
synthetic authentication and a local fake model. It verifies request masking,
restored host-tool arguments, remasked tool results and restored final responses.
It runs only when HAPPY_PII_CLAUDE_BINARY names a local executable; it does not call
a real model provider. HTTP/SSE/stdio, denied/unknown tools, pending-approval
revocation, timeouts, unproven termination and original proxy retention are tested.

Remaining: actual PermissionHandler/ToolPolicyGate integration (including approved
input changes), Bash/PowerShell state and process-tree/sandbox semantics, web tool
compatibility, daemon spawn enforcement, managed-settings conflicts, dynamic MCP,
subagent/compaction/authentication and macOS/Windows acceptance. No protected
project entry point, deployment or public capability declaration is enabled.

### Permission and foreground shell adapters (2026-10-29)

`piiGateway/authorization` uses the existing `ToolPolicyGate` and `PermissionHandler` RPC/card flow with original tool identities. Edited input is checked against policy again; a changed authority generation or permission mode invalidates the decision before execution. The broker separates approval wait from execution timeout and fences an executor that throws before returning a termination handle. Permission reply logs no longer serialize command/answer payloads. PowerShell is classified as dangerous in plan mode, like Bash.

`piiGateway/shellTools` runs a private worker with commands in private files/stdin, bounded UTF-8 output, persistent cwd, original host proxy, and case-insensitive provider credential removal. Windows uses the existing hash-verified native Job launcher and its durable job-empty receipt, including failed workers. PowerShell uses stdin script evaluation; it does not change the machine execution policy. POSIX cleanup covers the owned process group; it does **not** prove containment of descendants that escape via setsid/double-fork. Background execution, persistent shell variables, and sandbox wrappers remain unsupported and production activation stays closed.

Reproduce the isolated platform check with `node scripts/probe-pii-shell.cjs <bundled-shellTools.cjs> [native-Windows-helper.exe]`. Bundle `src/piiGateway/shellTools.ts` for Node/CJS using the repository's installed esbuild; Windows helper source is `native/windowsSessionLauncher.cs`. The probe checks Unicode, proxy/credential separation, cwd, cancellation/reuse, failed shell launch and private-file cleanup using synthetic values only. It is not daemon, Keychain, reboot, malicious descendant containment, or product UI acceptance.

No compatible host implementation of native WebFetch/WebSearch was found in `src`; authenticated web MCP tools can use `piiMcpTools`, but that is not proof of native web tool parity. Actual daemon activation still requires authoritative protection state (T25), final SDK/spawn enforcement after managed settings, live settings/MCP invalidation, and the remaining platform/tool contracts. The existing SDK wrapper builds env from process.env, managed options can replace tools/MCP, and the Linux sandbox wrapper changes proxy routing; passing the composition object earlier in the stack is insufficient.

### Rollout fence and web adapter preparation (2026-10-29)

The real daemon `spawnSession` now runs through `daemon/piiLaunchFence` before its launch callback. Both machine RPC and authenticated loopback HTTP preserve an explicit `piiProtection` claim (even malformed/false claims cannot be silently stripped into an ordinary spawn). Claims are refused with `pii-protection-not-ready`. The private append-only local fence can retain project/change/path/session evidence, canonicalizes missing-path suffixes and symlinks, serializes record/start admission, and refuses corrupted evidence. Unknown paths with existing evidence wait for authoritative sync. This is a **rollout refusal**, not T25 synchronization or a protected provider launch. Its `record` method is daemon-local and currently has no production producer or RPC. No support capability is advertised; managed dispatch and full resume/fork history wiring remain pending.

`piiGateway/webTools` accepts an explicitly selected, already authenticated MCP Client plus WebFetch/WebSearch bindings. It validates native-shaped required inputs and supported domain filters and retains the original MCP permission identity; no new credential, service or automatic fallback exists. This proves input/permission adaptation only. Backend search ranking/page summarization/billing differ from native Claude and require the pending user contract choice plus a real selected backend before activation.

The shell adapter now refuses uncontained POSIX launches by default. `allowUncontainedPosixForProbe` is explicitly synthetic-only. A host-selected hash-verified Linux bubblewrap artifact can run the worker in a user/PID namespace with a mounted namespace `/proc`, new session, dropped capabilities and die-with-parent; no plain-process fallback occurs. This preserves the existing filesystem/network access of an otherwise sandbox-disabled tool and does **not** implement mandatory sandbox policy. `HAPPY_PII_BWRAP=<absolute bwrap>` enables the detached-setsid-child regression. Windows retains the verified Job helper. The portable probe now checks refusal of background API/mandatory sandbox and, on Windows, cancellation of a surviving `Start-Process` descendant using Job-empty evidence. macOS still has no verified descendant-containment adapter.

The rollout fence also guards `spawnResumedSession` before live-child reuse or a new provider starts. Explicit protection claims cannot join an ordinary in-flight resume; resume and recover RPCs preserve the claim. Recovery checks local evidence before lookup/state mutation and carries the claim to both same-session and new-session branches. Session-only lookup refuses known protected IDs and holds unknown IDs when local evidence requires authoritative sync. These are refusal paths, not authoritative synchronization or protected provider activation.

Web contract decision: no existing web MCP backend was designated, so retain native compatibility and do not add a new service. The prepared MCP adapter remains inactive; no API key/server name is currently required from the user.

## Native web helper and authoritative evidence (2026-10-29)

The local CLI's `mcp serve` exposes its native WebFetch and WebSearch implementations.
`nativeWebTools` verifies the host-selected executable hash and regular-file permissions,
starts it with a temporary private HOME/config, no setting sources, and strict empty MCP
configuration, and exposes only those two tools. Their original schemas/results and native
permission identities remain intact. Arbitrary external MCP servers cannot borrow these
identities through `webTools`; that alternative adapter remains inactive.

`execution.nativeWeb` binds helper model calls to the same session gateway and encrypted
snapshot barrier. The helper retains the host proxy for page fetching and the native
`api.anthropic.com/api/web/domain_info` check. The provider's own auth-only egress remains
separate. Closing waits for the actual stdio process close event before removing temporary
settings. This is not a proof about escaped descendants or live OAuth/settings updates;
uncertain MCP cancellation still fences the broker. Production activation remains closed.

`nativeWebTools.test.ts` uses the actual opt-in CLI, local model server and a locally trusted
TLS fixture to test search query masking, restoration, native domain filters, WebFetch page
masking and the existing broker authorization/durable store composition. Set
`HAPPY_PII_CLAUDE_BINARY` to the reviewed native executable when running it. No real provider
account is used. `scripts/probe-pii-native-web.cjs` runs the same synthetic web contracts from
a CommonJS bundle exporting `startPiiGateway` and `startPiiNativeWebTools`:

```
node scripts/probe-pii-native-web.cjs <bundle.cjs> <native-cli> <fixture.crt> <fixture.key>
```

The fixture certificate needs SANs `example.com` and `api.anthropic.com`; all requests to
those hosts terminate on the probe's local proxy. Linux, macOS arm64 and Windows x64 passed
with CLI 2.1.299 (Node20.18.3/22.23.1). The fixed-version official OS tarball integrity was
checked, and remote fixtures were removed without changing installed apps. Windows executable
delete was refused immediately after completion and succeeded on a later cleanup; no
containment claim is derived from that cleanup. Keychain/OAuth, background tasks, mandatory
sandbox policy, and final product daemon binding remain separate acceptance requirements.

Studio's new machine-authenticated `/api/pii-protection/daemon/snapshot` supplies immutable
positive root evidence. Studio-connected daemon admissions fetch it over HTTPS/loopback,
reject redirects and oversized/malformed data, and batch-persist canonical evidence before
launch. Empty responses never delete old evidence. Protected project IDs also fence starts,
and the managed provider callback uses the same fence. Fetch/storage failure refuses the
launch, including an ordinary launch. Standalone Happy has no Studio registry and retains
its local-evidence fence. This is rollout refusal, not a protected-provider runtime.

Deploy the Studio migration/API **before** this CLI; an old server returning 404 blocks
Studio-connected launches. No release or migration has been performed. Folder-change ACKs,
adopted paths, immutable session history, final SDK binding, and all protected server-side
execution/content paths must be complete before opening project creation or advertising
protection support.

### Review corrections (2026-10-30)

Native web helpers normalize both NO_PROXY spellings with the existing local proxy bypass
utility before launch. Without this, plaintext model input could reach the host HTTP proxy
before masking. The helper also sets the host-managed provider flag so managed settings
cannot replace its model endpoint. Actual CLI regressions cover a proxy canary and a private
Linux managed-policy canary; no host policy file is modified. The OS probe checks zero
plaintext proxy requests with conflicting bypass settings. This is not full live policy/OAuth
or OS sandbox acceptance.

MCP calls default to a bounded 120-second timeout, and execution passes its broker timeout
to the native helper. Generic MCP callers choosing a different broker deadline must pass the
matching third argument to piiMcpTools. Unproven cancellation still fences the session.
Unchanged snapshot sync no longer waits for active launch callbacks or rewrites state; new
evidence still retains the writer barrier. Recovery requests with a protection claim cannot
share an in-flight ordinary recovery. Unknown paths remain refused until ACK/adoption/history
coverage is complete, even after a positive snapshot sync.


### Durable folder receipts and session compatibility (2026-10-30)

Studio protocol=2 snapshots carry a monotonic decimal changeId and pending/recorded/expired/deleted state. The daemon persists canonical positive evidence before POSTing its own authenticated ACK. A receipt explicitly reports executionReady=false. Expired/deleted roots remain evidence but are not ACKed. Re-preparation, canonical overlap, adoption installation IDs and final folder commit are still closed. A sibling presence marker prevents a missing evidence directory alone from being mistaken for a fresh standalone install; POSIX creation flushes parent directory entries. This is not a guarantee against loss of the entire daemon home or an OS power-loss acceptance result.

Happy Session.piiProtection is an immutable database column. HTTP readers opt in per request with x-happy-pii-protection: 1; socket connections opt in with piiProtectionVersion: 1 or that header. Supported sockets join positive :pii-v1 rooms in addition to ordinary rooms. New protected session creation remains refused while producer, managed ingress, mobile voice/read-only and complete surface acceptance are pending. Push dispatch reads authoritative protection and removes custom title/body/data for protected sessions. Review and API/socket regressions are recorded in the Desktop canonical feature context.

Current storage receipt/restart/missing-evidence probes pass on Linux, macOS arm64 and Windows x64 with synthetic values. Native credentials, provider requests, GUI custody, mandatory sandbox/background and final SDK binding were not exercised by these probes.

Account usage excludes protected-session reports before SQL aggregation for undeclared readers; sessionless usage remains. Direct session RPCs require both caller and target receive declarations for protected sessions. Managed grant resolution refuses protected sessions for all purposes until managed execution/read acceptance is complete, including attachment and final socket delivery rechecks. These receive checks do not activate protected session creation or establish a provider execution capability.

The 2026-10-31 Opus review also closed access-key conflict responses and undeclared archive/delete/push/activity/stream writers. The activity cache retains the immutable flag. Unsupported automation admission excludes protected sessions. Socket room scope IDs cannot contain the capability separator; invalid recovered scopes/managed declarations disconnect. The presence marker now uses atomic replacement; an interrupted empty marker repairs without weakening the missing-evidence fence. Fresh synthetic Linux/macOS/Windows probes passed; GUI custody and background/sandbox acceptance remain outstanding.

The Happy account-only machine receipt authority route excludes browser-sync and managed-runtime tokens. It proves account ownership of the registered machine, not a machine-specific signature. Studio must not promote this bookkeeping receipt to an execution grant. Deploy this Happy route before the Studio verifier. Complete machine proof, canonical overlap/adoption and final folder commit before activating protection.

### Machine-signed receipt and mobile boundaries (2026-10-31)

The daemon signs pending and recorded folder receipts with its existing host-owned Ed25519 device key, after durable fence storage. Studio verifies the current organization/device approval, canonical public origin and a short-lived, domain-separated tuple before the receipt CAS. An account bearer alone no longer records a receipt. Missing keys/approval are a hold, not automatic enrollment. This remains `executionReady: false`; final folder commit, all-folder overlap/adoption and final SDK/tool acceptance are not complete.

The mobile client preserves an observed immutable protection flag and denies protected voice context (including queued multi-session prompts), voice startup/custom agents, session RPC, session-addressed machine resume/fork and message writes at the final transport boundary. HTTP/socket protection opt-in remains disabled pending full read-only UI acceptance. Legacy ordinary sessions may omit the flag while opt-in is disabled; missing session records and malformed flags are denied. This is not a claim of UI or live-provider acceptance.

### Folder canonicalization boundary (2026-10-31)

The launch fence resolves path components against the local filesystem, including parent traversal after symlinks. Existing non-directories and dangling symlinks/junctions are refused; only absent components may form an uncreated suffix. Overlap includes ancestors and descendants, with conservative case folding on macOS/Windows. This does not finalize folder receipts or permit protected provider execution. Synthetic boundary probes passed on Linux x64, macOS arm64 and Windows x64; installed-daemon, GUI and background/sandbox acceptance remain separate.

### Installation adoption inventory (2026-10-31)

The account machine RPC `pii:record-adoptions` accepts `{ installationId, revision, folders: [{ projectId, directory }] }`. Revisions are positive signed-64-bit decimal strings, monotonic per installation. Equal revisions must contain identical canonical inventories. The daemon refreshes Studio protection evidence first and refuses calls without Studio configuration/device signing readiness. Managed and Windows trial runtimes do not register it. Installation IDs partition account-authorized inventories; they are not cryptographic identity claims.

The private launch fence preserves each installation independently and rejects cross-project overlap involving a protected project. Positive protected paths survive omitted snapshots, including when protection authority arrives after an adoption inventory. No path is uploaded to Studio by this RPC. It returns only `{ recorded: true, finalized: false }`: server installation registration, explicit retirement, Desktop producer and final adoption acceptance remain unimplemented. The endpoint does not advertise protection capability or allow provider execution.

### Signed installation ACK follow-through (2026-10-31)

The daemon now follows durable adoption storage with Studio installation ACKs, signed under the distinct `saycode-pii-adoption-receipt` domain. Only installation ID/revision accompanies the already known root receipt; external adoption paths stay local. Previously protected project IDs remain associated with their installation so omission after a lost response cannot skip registration retries. Success returns `{ recorded: true, adoptionRecorded: true, finalized: false }`. Server migration/API must precede this daemon. Final folder commit, Desktop producer and explicit installation retirement remain unavailable; this ACK is not execution readiness.

### Full project-root snapshot (2026-10-31)

The daemon requests protocol 3 and retains compatibility with positive-only v1/v2 responses. Version 3 includes all machine project roots; every protected entry must have an identical raw root in the inventory. With protection evidence, the existing private fence atomically retains canonical ordinary roots as well, then rejects cross-project overlap before sending ACKs. Adoption checks include these roots across restart and resolve saved filesystem aliases again. An ordinary-only snapshot does not create a machine-wide hold. Omissions never remove roots; explicit retirement and all server folder-writer serialization remain unfinished. This is not finalization, provider readiness, or background/sandbox acceptance.

Inventory persistence now writes explicit format version 2 and reads legacy version 1. A downgrade to a strict v1 reader intentionally holds execution; do not delete evidence to work around it. Legacy servers interpreting protocol 3 as v1 are retried with protocol 2 after the first positive evidence is durable, preserving the existing signed ACK flow. Local Opus 5.5/high diff review informed classification, negotiation, versioning and duplicate-path validation fixes; final targeted regressions: 45 passed, CLI typecheck passed. No native OS rerun or protected execution/UI acceptance was performed for this increment.

### Revision-bound final folder ACK (2026-10-31)

Protocol 4 supplies one server snapshot's machine folder revision. After positive durable storage, the daemon sends a distinct signed finalization tuple containing that revision and the complete raw/canonical root inventory. Only an existing target matching durable evidence is eligible; an uncreated target stays recorded without finalization. Recorded roots may be recanonicalized under the same change ID. Older servers negotiate 3 then 2 after preserving v1 evidence. The response must match the exact revision and retain executionReady=false. Studio's folder/authority writer trigger invalidates earlier confirmations by advancing the revision. This does not enable protected creation, Desktop adoption completion, SDK execution or background/sandbox support.

Finalization ACKs pre-authenticate the query machine ID before the server reads the larger (maximum 4 MiB) body; the body ID must match. Daemon preflight enforces the same byte limit. A protected snapshot at revision zero is retained as evidence but cannot be finalized. Verification: 48 related CLI tests and final CLI typecheck passed; server DB/HTTP/signature tests are recorded in Studio. Opus 5.5/high review fixes include ownership revision invalidation, atomic migration, explicit receipt-change binding and authenticated body bounds. Repeated full inventories at large scale and real multi-connection/OS acceptance remain open. No installed daemon or protected provider activation changed.

### Session-owned background shell (2026-10-31)

`startPiiExecution` accepts an optional host shell configuration and exposes Bash/PowerShell, TaskOutput and TaskStop through the same authenticated/authorized tool broker. Background tasks retain their stop proof after the initial tool call returns; broker expiry, revocation and close stop all owned jobs. An asynchronous unproven exit fences the broker. Pending close is not reported as proven termination. Results remain bounded host memory (64 retained jobs, completed entries evicted first); no model-visible output file is created. Background commands inherit the foreground cwd at start and do not overwrite it on completion. Failed but provably exited tasks retain their failure status after TaskStop.

Validation: 28 related tests passed, including real native Claude CLI/SDK with synthetic upstream, background Bash → TaskOutput → SECRET remasking/response restoration, Linux bubblewrap descendant termination and concurrent output isolation. Mandatory sandbox remains rejected, macOS kernel containment is absent, variables are not persistent between shell invocations, and the existing per-command timeout cap remains. These results do not enable the installed daemon or establish full native tool/Task parity, live provider OAuth, Windows/macOS background acceptance, or product UI acceptance.

## Desktop-requested folder confirmation

The account machine exposes `pii:refresh-project` outside trial/managed lanes. It returns only a newly acknowledged final receipt's raw directory/change ID/revision, with `executionReady: false`. Legacy evidence or an absent/uncreated folder cannot claim confirmation. Desktop compares these fields against the displayed folder and server observation before committing. All synchronization calls on the same fence are serialized with an eight-call bound; this does not authorize provider execution. Targeted acknowledgement/synchronization/machine RPC regressions: 59 passed. Full daemon SDK activation, mandatory sandbox, macOS containment and live protected-run acceptance remain incomplete.

## Final provider environment check (2026-10-31)

The local execution composition rejects nonempty provider-switch/custom-header
variables before opening state. Its `guardProviderSpawn` checks the SDK's final
spawn environment against the gateway, egress and telemetry pins, rejects
case-variant duplicates, and refuses launches after close or cancellation. The
original host environment is snapshotted separately; host tools retain its proxy.
Use this check at the last launch callback, not before later environment merging.
It does not attest CLI file/managed settings, a downstream launcher that rewrites
environment, OS containment, or production daemon readiness. The daemon gate stays
closed until those contracts and full protected execution acceptance are complete.
Linux/Windows are the user's chosen first targets; macOS stays unsupported without
introducing a VM. A Windows Job is lifetime containment, not filesystem/network
sandboxing, and does not satisfy mandatory sandbox policy.

## Local protected SDK binding (2026-11-01)

The internal query adapter accepts only a process-local execution capability. It
pins credentials/routes over stdin control (not settings argv), verifies native
2.1.308+ settings before input, and refuses mutable control/extra launch options.
The facade hides SDK internals. Execution close notifies queries and waits for
observed provider child exit before releasing listeners; uncertain termination
retains listeners and returns false. This is not a descendant/sandbox proof.
Linux and Windows actual internal SDK/native 2.1.308 synthetic roundtrips pass;
Linux background TaskOutput and native web fixtures pass too. No live provider
credentials or installed daemon were changed. The daemon factory, native Read
proof, required UID/egress sandbox adapter, and full web/mobile app acceptance
remain incomplete. Do not advertise execution readiness or receive opt-in.

## Installed UID launcher integration probe

`HAPPY_PII_CLAUDE_BINARY=/absolute/verified/linux-x64/claude node scripts/build-pii-sandbox-probe.cjs`
creates a disposable Docker context and prints its path. Build it with
`docker build --platform linux/amd64 -t pii-sandbox-probe <printed-directory>` and
run `docker run --rm --privileged --platform linux/amd64 pii-sandbox-probe`.
Use a disposable validation Docker host without host mounts: privilege is needed
for the real owner firewall and nested namespaces. Remove the owned image/context
after validation. Do not run setup.cjs on a host or point this at real credentials.

The fixture passed with native CLI 2.1.308: installed preflight, sudo, distinct UID,
bwrap private network, bootstrap, actual internal SDK, masked model request and
restored tool/response. This is not daemon admission or complete host-tool policy
acceptance. Deployment/readiness stays closed.


### Host-owned policy execution factory

`startPiiPolicyExecution` joins the durable execution/session factory with the existing machine `ToolPolicyGate` and session `PermissionHandler`. Every registered tool, including the shell/background and native web adapters assembled by execution, uses that authorizer with its original policy identity. Updated approval arguments are rechecked. The session owner supplies a generation getter and a revocation signal: stale generations reject tools/queries; abort closes execution and pending work. The owner must abort on disposal or policy revocation, not merely change the generation. These are process-local dependencies, never RPC claims.

The installed launcher SDK probe now exercises this factory and asserts machine-policy and session-approval calls before its synthetic tool executes. It still uses fixture policy/approval dependencies; it is not real permission-card UI acceptance. Production daemon admission remains closed pending native Read proof, complete executor isolation and authoritative child-session bootstrap. No mandatory sandbox guarantee is inferred from authorization alone.


### Isolated Read proof producer

`readPiiIsolatedFile` runs a bounded UTF-8 read worker through a host-owned prepared sandbox spawn. The worker opens a regular file without following the final link, checks descriptor/path identity and size/mtime/ctime before returning a slice, and hashes the complete bytes into the version. Proof and text are returned over stdout, with request paths on stdin. It refuses oversized/binary files and cancellation. The installed launcher probe runs this inside the existing UID/bwrap sandbox. This is not a portable file-sandbox substitute or complete native Read renderer (images/PDF/notebooks are unsupported).

The producer does not itself register a `ReadProofResolver`: broker-generated policy UUIDs are not provider tool-use IDs. The `readTool` adapter described below owns that correlation using actual CLI metadata and exact completed output. Never infer this binding from model arguments, path equality, or matching output alone. Production admission stays closed.


### Verified SDK Read correlation and mandatory Bash

The pinned CLI supplies `claudecode/toolUseId` on MCP calls. The broker passes this metadata separately from model arguments to `createPiiReadTool`. Only completed isolated reads register bounded, immutable ID/path/output-digest receipts; missing/duplicate IDs are refused. A session-local resolver is installed on the loaded durable masker. The protected Read alias verifies the original first text block, tolerating the single newline appended by the pinned SDK; SDK reminder blocks cannot establish file context. Actual CLI 2.1.308 acceptance covers split header/data reads, masking the subsequent account number and persisting file context. Resume without an in-memory receipt does not fabricate proof.

Linux Bash `sandbox: required` with `mandatoryConfig` now uses the existing installed UID launcher per command. The existing worker receives commands over stdin and returns bounded JSON over stdout; provider credentials are removed inside the worker. Background jobs use the same adapter and original cwd snapshot. A changed cwd cannot expand the next launcher's write scope beyond the original root. Unproven cleanup rejects and fences the broker rather than returning an ordinary error. The installed probe covers agent-sbx identity, denial of a private host file, foreground and background results. Windows required sandbox is still refused.

Production activation remains blocked: complete native-tool coverage and daemon authoritative child bootstrap remain incomplete. Native helper settings are pinned by the private settings mechanism described below, not by SDK getSettings. Do not route these through an ordinary host executor or turn on readiness based on the successful Read/Bash probe.


## Native web helper inside the installed Linux sandbox (2026-11-02)

The extracted 2.1.305 CLI reference informed contract inspection only; implementation is independent and acceptance uses the pinned 2.1.308 executable. `nativeWebTools` pins the selected bearer/API/OAuth environment and clears alternative provider selectors/custom headers in a private settings file. Credentials never enter command arguments. A synthetic managed-settings conflict probe verifies selected bearer authentication and masked upstream input; this is not live OAuth acceptance.

With `mandatorySandbox`, the existing UID launcher owns the helper. `sandboxMcpTransport` handles bounded JSON-RPC framing and waits for actual child closure, including malformed output and launch failures. The bootstrap creates mode-0600 settings inside its private namespace and removes them on exit. Fixed authenticated relay channels expose only the session model gateway and the installation proxy on port 3128. Unsupported policy/preflight fails; there is no ordinary-host fallback. Existing nonmandatory callers retain their explicit unisolated behavior.

The isolated installed-launcher WebSearch and WebFetch probes passed with conflicting managed settings, selected authentication, masked input, restored output and cleanup. WebFetch used a disposable TLS fixture through the installation proxy and masked page email/secret before its summary request. Full SDK Read/context and mandatory Bash/background assertions also passed. This does not enable daemon admission or establish Windows filesystem/network isolation.

### Ownership confirmation boundary (2026-11-06)

Studio now signs confirmation/lookup assertions and issues a confirmed receipt only after Happy confirms the persisted binding. The opt-in `OWNERSHIP_ISSUER_SOURCE` integration test loads Studio's source to exercise two databases and the Happy HTTP routes without re-signing fixtures. It is not a deployed-account acceptance test. Owned-spawn retains and compares the server mode/boolean to the signed intent during create/recovery, requests protected visibility only for a signed protected intent, and requires a confirmed receipt for protected starts even under prefer-owned. Production launch gates remain closed until the provider child consumes its session-owned masking execution; enabling a capability alone is insufficient.

### Codex host masking app-server adapter (2026-11-06)

`codexHostExecution` owns the durable Responses gateway and direct provider child lifetime for explicit host masking. It accepts a selected API key or explicit OAuth identity, pins the provider configuration on process launch and thread start/resume/fork, disables WebSocket transport, and refuses route/configuration or login mutations. The app-server client uses this private object instead of account rotation; side model commands and authentication recovery are unavailable until they share this lifetime. Closing the object rejects further input and waits for child exit before releasing the route. Native tools retain host permissions; this is not isolation or network containment.

The opt-in `HAPPY_PII_CODEX_BINARY` Responses test has separate `host-read` and `host-app-server` cases, leaving the original sandboxed `read` probe intact. Official Codex 0.166.0 on Linux passed both with synthetic local upstream, real file read, encrypted persistent mapping, masked upstream content and restored output. The app-server case uses the product client. This is API-key transport acceptance, not live-provider billing/authentication, Windows acceptance, or daemon activation. The authoritative daemon-to-runner bootstrap and runner creation/cleanup of this object remain unconnected, so production creation gates must stay closed.

### Selected OAuth transport (2026-11-06)

The host execution factory accepts a runner-selected access token, account ID and expiry. The gateway snapshots this identity, overrides inbound authorization/account headers and refuses requests at expiry. The child receives a random local API key; the selected OAuth token is not placed in its argv or environment, and inherited CODEX_ACCESS_TOKEN is cleared. Automatic token refresh or account switching is not enabled.

The official Linux 0.166.0 app-server passed the host-oauth native-file fixture against a synthetic local provider, including masking and durable mapping restoration. This proves the HTTP adapter, not live subscription authentication or daemon credential selection. Windows SSH timed out before authentication and no ADB device was connected during this run. Production admission remains closed.

### Owned Codex child handoff (2026-11-06)

Owned-spawn derives the initial host-mode descriptor from the confirmed creation record and passes it through a daemon-private WeakMap into an inherited fd 4 pipe. The child consumes and closes the bounded pipe before provider startup, checks session/agent/cwd and creates the persistent host execution before publishing its session startup. RPC environment cannot inject this descriptor; ordinary launches remain fenced. The Codex runner passes the object to its app-server client and closes it on exit, while separate lesson/memory model paths remain disabled.

This internal path currently covers initial API-key Codex execution only, with the official API upstream pinned. Public creation capability remains closed. Resumption/fork recovery, selected OAuth custody/refresh, Claude and standalone Windows handoff still need implementation and full daemon/provider acceptance. Do not infer those from pipe or app-server unit tests.

### Official Codex process restart acceptance (2026-11-06)

A real official-binary resume test exposed two defects hidden by first-turn tests: the random per-process provider name was no longer configured when Codex loaded its thread, and replayed `output_text` history carried empty `annotations` rejected by the Responses adapter. The provider namespace is now a domain-separated HMAC of the existing custody key and provider ID. It stays stable across restarts without storing a new secret or changing the encrypted state schema; only an existing session reference can obtain it. A missing namespace closes the newly opened gateway. Independent provider keys retain distinct namespaces. Old unpublished test threads created with random provider names are not migrated.

Empty output-text annotations are accepted and the text is masked again; nonempty/unhandled citation payloads still fail closed. The official app-server test closes the first process and gateway, reloads the same durable mapping, replaces a synthetic OAuth token for the same account, resumes the saved thread and requires both completed turn statuses and a third masked upstream request. This is a synthetic replacement-token test, not a real refresh-server flow or daemon resume acceptance.

Current checks: 45 related cases passed after using the required official Claude 2.1.308 fixture, plus four official Codex host cases (file read, app-server, selected synthetic OAuth, process restart/resume). CLI typecheck passed. Default PATH Claude 2.1.299 was correctly refused by settings verification. A separate Codex sandboxed-read case failed because bwrap could not configure loopback (`Operation not permitted`); host masking success does not establish isolation support. Real account selection/refresh, daemon resume/Claude binding and Windows/native mobile/full web acceptance remain open.

## Official Codex OAuth live probe

`scripts/probe-pii-codex-oauth.ts --run-live` is an explicitly authorized, single-request
acceptance probe for the selected file-backed ChatGPT account and configured model.
It runs the installed official binary from `HAPPY_PII_CODEX_BINARY` with a clean temporary
HOME, pins the existing masking execution, rejects a second storage/send barrier, and
prints only aggregate evidence and request field names. Credentials and raw child output
are never printed. `--transport-only` explicitly substitutes an ephemeral memory key
fixture; it does not change production custody and cannot accept OS key storage.

On 2026-11-06 the current Linux environment denied Unix sockets, so Secret Service
custody failed before forwarding. A separate transport-only run sent one masked request
to `https://api.openai.com/v1` and received HTTP 401 with the selected existing CLI token.
This is not successful OAuth inference or daemon acceptance. No automatic request to
another endpoint or account follows that failure. Revisit token provenance and the
provider-native authentication route before another authorized live probe.

The probe also found official Codex `additional_tools` developer input items. Their
ordered function/custom/namespace definitions now pass through the same tool masking
and strict validation as request-level tools. Unknown tool kinds, extra fields and
non-developer additional-tools roles remain refused. The official contract is described
in [tool search](https://developers.openai.com/api/docs/guides/tools-tool-search).


## Daemon-owned personal Codex OAuth handoff

For an owned host-masking create, the daemon now resolves an explicitly selected
`machine-personal` subscription after the final auth selection check. `piiCodexAuth`
reads only its own configured CLI credential file, rejects child-selected alternate
paths, unsafe POSIX file modes, expired or ambiguous credentials, and mixed API keys.
The token, subject, account and expiry travel only on the inherited bootstrap pipe;
they are not added to RPC options, environment variables or the owned-spawn journal.
The runner passes them to the existing execution factory. Native ChatGPT credentials
pin the upstream to `https://chatgpt.com/backend-api/codex`, rather than treating a CLI
login as an SIWC Responses API credential. Originator is fixed to the app identifier.

OAuth provider names are keyed to route, user subject and account. Refreshing the token
for the same identity preserves its provider; another user in the same workspace or
another account gets a different provider, so it cannot silently resume a saved provider.
Existing unpublished OAuth test threads with the older namespace are not migrated.

`--native-chatgpt` on the live probe prepares this route; executing it requires fresh
explicit authorization after the earlier API-v1 request. No native live call was made
while adding this handoff. This is not full daemon OAuth renewal, trusted-journal
resume/fork recovery, org-bundle, Windows or public capability acceptance. OS custody
still fails closed in an agent environment that forbids Unix sockets.

## Windows official host probe (2026-11-07)

`scripts/probe-pii-codex-host.ts` runs the selected official binary against a loopback-only
synthetic Responses server in a disposable workspace. It supplies no real account, reads
a synthetic email via the native host shell, requires two masked upstream requests and a
restored completed answer, then independently reloads the encrypted mapping with real
OS custody. It reports only aggregate fields and removes its mapping and custody key.

Windows x64 Node 22.23.1 and official Codex 0.163.0 passed: upstreamRequests=2,
originalForwarded=false, restored/completed/storeReloaded=true, custodyBackend=dpapi,
originalAtRest=false, childExit=0, cleanup=true. Existing user auth/config was not used.
This accepts host masking and DPAPI on that PC; it does not accept AppContainer isolation,
standalone daemon private-pipe/Job integration, real OAuth or complete app navigation.

## Claude daemon host execution (2026-11-07)

The owned daemon's existing private descriptor now reaches the Claude runner. The
runner constructs the persistent host factory and carries its process-local query
capability through loop → Session → remote launcher → SDK. Only daemon remote starts
with an already selected environment credential and official Anthropic route qualify.
Missing credentials, offline/local fallback, managed/mandatory/standalone conflicts,
native argv/env overrides and fork lineage fail closed. Personal file/Keychain credential
selection and renewal are not inferred or activated by this path.

Host MCP configuration, MCP reconnect/toggle and permission-mode controls retain the
normal host behavior. The SDK wrapper pins settings once, verifies model auth/route before
and after each allowed operation, and ends the query if anything changes. Isolation
bindings continue to reject these controls. Provider settings and raw control replacement
remain unavailable. A protected session cannot switch to an ordinary local terminal.

Separate title/lesson model calls and external JSONL user input are disabled on this
runner path. The factory is closed on normal exit, startup failure and signal cleanup;
closing must prove child exit before freeing the gateway. Public admission stays closed.

Related tests: 308 cases, including official Claude2.1.308 native Read/MCP/permission
control acceptance against a synthetic local provider, then five additional startup
refusal cases (313 unique passed). The entire 77-case runner suite passed after attaching
its expected startup rejection observer immediately, removing asynchronous rejection
warnings. Typecheck passed. These are component/runner acceptance; full daemon owned
create, live Claude OAuth, journal recovery and web/native-mobile acceptance remain open.

## Windows standalone private handoff and protected resume (2026-11-07)

The existing authenticated launch-control WebSocket carries a one-use PII descriptor.
A separate HMAC domain binds its normalized payload to the launch, native instance,
port and client nonce. Native helper arguments, environment and journal never carry
the descriptor or OAuth token; only an explicit control-required marker is inherited.
POSIX fd4 remains separate. Invalid, missing, oversized or mismatched handoffs refuse
startup before provider factory creation. Ordinary drain/Job ownership is unchanged.

The internal resume resolver requires a confirmed signed journal record plus a fresh
matching receipt; it rechecks the current account/session mode and checks expiry again
after network lookup. Only that resolver derives providerId/stateRoot/state=resume.
A caller-supplied descriptor is not an RPC. Extra environment overrides, automation,
write-scope changes and mismatched projects refuse instead of resuming unprotected.

Actual Windows x64 acceptance used the unchanged C# launcher, a real Job, official
Codex 0.163.0 and DPAPI with synthetic local Responses. Original absent upstream and
encrypted envelope, restored output, reloaded mapping, clean root exit, empty Job and
key/input cleanup passed. This is not installed-app, daemon RPC or server storage-ACK
acceptance. Main fresh-confirm integration, protected forks and complete web/mobile
acceptance still gate public activation; mandatory isolation never falls back to host.

## Durable requester and credential-free selection fields

Owned preparation preserves requester account/display name, source and the closed
machine-personal/org-bundle selection in the signed spawn digest. Requester IDs
must match the verified Studio subject or its Happy session account alias. The
initial metadata snapshot and child receive the same fields. Unsupported scope,
continuation, credential-bearing selections and redeemable setup-token grants
remain ineligible; the runtime validates the complete spawn DTO before writing
even its initial durable operation record. Capability checks alone cannot protect
the journal from callers that directly invoke preparation.

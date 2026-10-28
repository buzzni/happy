# Local PII transformation boundary

`src/pii/` implements the first, pure-transformation phase of the approved Desktop
`specs/pii-masking-gateway` plan. It is not wired into a running agent yet and does
not imply that existing sessions are protected. There are no new runtime dependencies.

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
`9`, JCB, UnionPay and Discover in addition to the legacy Desktop allowlist; Luhn and 15–19 digits still apply.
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
acceptance remain required before any project is advertised as protected. The OS
keyring dependency proposal is awaiting approval in the Desktop plan; no dependency
or key store was added in this change.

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

The revised keyring proposal covers macOS/Linux only; Windows keeps the approved
DPAPI contract. No keyring dependency is installed. Broader canonical matching,
file-scoped context propagation and 14-digit Diners support await spec approval.

Review validation (2026-10-29): the official unit project passed 117 tests in eight
files, including its CLI builds/typechecking. A local trusted test certificate and
HTTPS upstream behind an HTTP CONNECT proxy verified encrypted credentials, masked
request content and restored response text. This is not real-CLI/OS release acceptance.

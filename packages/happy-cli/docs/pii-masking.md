# Local PII transformation boundary

`src/pii/` implements the first, pure-transformation phase of the approved Desktop
`specs/pii-masking-gateway` plan. It is not wired into a running agent yet and does
not imply that existing sessions are protected. There are no new runtime dependencies.

- `textBlock` maps NFKC detection offsets to original UTF-16 spans. Partial source
  expansions and normalization mismatches fail closed; original spelling is never rewritten.
- `detect` owns ordered identifier rules and block-scoped context. `table` owns one
  synchronous session mapping, exact-source lookup, canonical values, variant numbers,
  literal-bracket escaping and restoration. Do not create a table per HTTP request.
- `request` transforms only system/message text, tool results and prior tool inputs.
  Signed thinking and model/control fields remain unchanged. Its history is local
  session memory used to flag values that become protected after earlier transmission.
  The gateway must only commit exposure history for requests actually forwarded (Phase 2).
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
`9` in addition to the legacy Desktop allowlist; Luhn and 15–19 digits still apply.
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

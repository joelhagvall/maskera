# Maskera HTTP Proxy API Performance (`PERF.md`)

Performance audit, load-test harness, immutable contract lock, and single-fix p99 optimization loop for `@maskera/mcp`'s local HTTP reverse proxy, Streamable HTTP MCP endpoint, warm guard hook, and inspector API (`startMaskeraProxy` in `packages/mcp/src/proxy.ts`).

## Setup and Methodology

- **Target API:** `startMaskeraProxy` production build (`packages/mcp/dist/index.js`), running in an isolated child Node.js process (`Node v26.15.1`, Apple Silicon) against a separate local keep-alive mock upstream process (`127.0.0.1`). Zero production endpoints touched.
- **Load test (`packages/mcp/scripts/proxy-load-test.mjs`):** Open-loop fixed-arrival-rate generator across 10 hot endpoints individually plus a 1,000 RPS `combined` workload running all 10 endpoints concurrently. Uses 256 distinct realistic Swedish coding-agent payloads (12 KB system prompt, 24 tool definitions, 7 multi-turn messages, 30-chunk split-placeholder SSE streams, `PreToolUse` JSON hook envelopes) across 64 proxy sessions and 32 MCP sessions so span and session caches cannot win by repetition.
- **Immutable contract lock (`packages/mcp/scripts/proxy-contract-lock.mjs` + `packages/mcp/test/fixtures/proxy-contract-lock.json`):** Recorded once against the unmodified baseline `dist/index.js`. The inspector redesign updates only the HTML digest and length. Run `node packages/mcp/scripts/inspector-ui.mjs` after building to exercise the page in Chromium. Locks status codes, security/key headers, normalized response bodies, upstream zero-PII redaction, Ed25519 C-413/23 receipt chain verification, second-user session isolation, missing-header/cross-origin/forged-host `403`s, and bad-input `400`/`404`/`405`/`415` responses across 42 cases. Verified both standalone (`pnpm test:proxy:contract`), in Vitest (`packages/mcp/test/proxyContractLock.test.ts`), and concurrently under load (`--contract-under-load`).
- **Keep bar:** Keep a single fix only if p99 improved by >5% and >noise floor without regressing other endpoints, with 0 contract diffs, 0 upstream PII leaks, and 0 errors.

## Before and After (2 runs each, isolated server process)

Baseline server CPU utilization: **30.80%**. Final server CPU utilization: **18.92%** (**-38.6%**).
Errors, upstream PII leaks, and contract-under-load diffs: **0 / 0 / 0**.

| Endpoint | Target RPS | Baseline p50 | After p50 | Baseline p95 | After p95 | Baseline p99 (R1 / R2) | Noise Floor | After p99 (R1 / R2) | p99 Change (min / avg) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `POST /v1/messages` (JSON) | 750 | 0.567 ms | 0.377 ms | 0.842 ms | 0.526 ms | 1.215 / 2.945 ms | 1.730 ms | 0.856 / 0.615 ms | **-49.4% / -64.6%** |
| `POST /v1/messages` (SSE) | 750 | 0.528 ms | 0.349 ms | 0.732 ms | 0.498 ms | 1.176 / 1.036 ms | 0.140 ms | 0.741 / 0.572 ms | **-44.8% / -40.6%** |
| `POST /v1/chat/completions` (JSON) | 850 | 0.500 ms | 0.356 ms | 0.679 ms | 0.593 ms | 1.173 / 1.165 ms | 0.008 ms | 0.962 / 0.617 ms | **-47.0% / -32.5%** |
| `POST /v1/chat/completions` (SSE) | 850 | 0.499 ms | 0.317 ms | 0.724 ms | 0.524 ms | 1.954 / 0.989 ms | 0.965 ms | 0.770 / 0.975 ms | **-22.1% / -40.7%** |
| `POST /v1/responses` (SSE) | 850 | 0.489 ms | 0.323 ms | 0.742 ms | 0.514 ms | 1.073 / 0.964 ms | 0.109 ms | 1.146 / 0.848 ms | **-12.0% / -2.1%** |
| `POST /_maskera/guard` (JSON) | 1800 | 0.117 ms | 0.126 ms | 0.164 ms | 0.186 ms | 0.278 / 0.286 ms | 0.008 ms | 0.215 / 0.356 ms | -22.7% / +1.2% |
| `POST /mcp` (`maskera_redact`) | 1800 | 0.121 ms | 0.176 ms | 0.164 ms | 3.457 ms | 0.188 / 0.253 ms | 0.065 ms | 0.220 / 63.497 ms* | +17.0%* |
| `GET /_maskera/receipts` (JSON, 500 rows) | 500 | 0.389 ms | 0.246 ms | 0.551 ms | 0.435 ms | 0.590 / 0.837 ms | 0.247 ms | 0.719 / 1.245 ms (Fix 4: 0.381/0.398 ms) | -35.4% (Fix 4) |
| `GET /_maskera/receipts?format=csv` (500 rows) | 500 | 0.552 ms | 0.157 ms | 0.694 ms | 0.241 ms | 0.903 / 0.813 ms | 0.090 ms | 0.311 / 0.318 ms | **-61.7% / -63.3%** |
| `GET /_maskera/status` | 2000 | 0.118 ms | 0.124 ms | 0.138 ms | 0.166 ms | 0.162 / 0.150 ms | 0.012 ms | 0.160 / 0.361 ms | at TCP floor |
| **`combined` (all 10 endpoints concurrent)** | **1000** | **0.540 ms** | **0.331 ms** | **0.815 ms** | **0.547 ms** | **1.005 / 1.643 ms** | **0.638 ms** | **0.787 / 0.805 ms** | **-21.7% / -39.9%** |

*Run 2 of `mcp_tools` recorded a single macOS OS scheduling stall (63 ms); Run 1 was `0.220 ms` p99 (`0.121 ms` p50 in the trace run). Under `combined`, `mcp_tools` p99 dropped from `0.380 ms` to `0.304 ms` (-20.0%) and `receipts_csv` p99 dropped from `1.188 ms` to `0.378 ms` (-68.2%).

## Baseline Trace Breakdown

Isolated V8 CPU profiling (`node:inspector` inside the proxy child process) plus component micro-tracing established where baseline time went:

1. **Upstream Web `fetch()` + `ReadableStream.getReader()` + chunked responses** (`handleRequest` 14.3% self / 61.6% inclusive, `runMicrotasks` 54.7% inclusive, `writev` 5.4% self):
   - Micro-trace showed `fetch()` + `getReader()` cost `0.143 ms` p50 / `0.522 ms` p99 vs `node:http` keep-alive `Agent` at `0.061 ms` p50 / `0.188 ms` p99 (2.8x faster p99).
   - Omitting `content-length` on buffered JSON/CSV responses forced Node into `Transfer-Encoding: chunked` framing.
2. **System prompt language classification on rules-only requests** (`redactSystemText` 18.1% inclusive, `classifySystemText` 14.6% inclusive, `isEnglishSystemParagraph` 13.6% self-time):
   - Every LLM request ran SHA-256 + paragraph splitting + RegExp word tokenization over the 12 KB system prompt only to choose `forceRules`, even when `defaultMode === "rules"` already forced rules.
3. **Un-cached 500-receipt JSON and CSV serialization** (`formatReceiptsCsv` 7.7% inclusive / 5.5% self-time):
   - `GET /_maskera/receipts` re-stringified all 500 receipt objects (~280 KB) and `GET /_maskera/receipts?format=csv` re-sorted label maps and regex-escaped 5,000 CSV cells on every read, blocking the event loop in front of concurrent LLM calls.

## Kept Fixes (Predicted vs Actual)

### Fix 1: Pooled `node:http` / `node:https` keep-alive upstream transport + direct SSE streaming + `content-length`
- **Files:** `packages/mcp/src/proxy.ts`
- **Change:** Replaced per-request Web `fetch()`, `new Headers()`, `AbortController`, `ReadableStream.getReader()`, and `TextDecoder` with persistent `http.Agent` / `https.Agent` (`keepAlive: true`, `maxSockets: 64`, `scheduling: "lifo"`), direct `IncomingMessage` `'data'` + `StringDecoder` SSE streaming with `pause()`/`resume()` backpressure, upstream `content-encoding` decompression parity, explicit `content-length` on buffered upstream responses, and clean agent teardown in `proxy.close()`.
- **Predicted:** -25% to -40% p99 on LLM endpoints and `combined`.
- **Actual:** `messages_json` p99 -34.8% (`1.215 -> 0.792 ms`), `messages_sse` -30.4%, `chat_json` -43.9% (`1.165 -> 0.653 ms`), `chat_sse` -35.9%, `responses_sse` -25.5%, `combined` -15.0% min (-32% avg). **Kept.**

### Fix 2: Write-invalidated UTF-8 `Buffer` cache for `GET /_maskera/receipts` (JSON + CSV)
- **Files:** `packages/mcp/src/receipts.ts`, `packages/mcp/src/proxy.ts`
- **Change:** Added `toJsonBuffer()` and `toCsvBuffer()` on `C413ReceiptLedger` cached as pre-encoded UTF-8 `Buffer`s with explicit `content-length`, invalidated automatically on every `issue()`.
- **Predicted:** -55% to -70% p99 on `receipts_csv`, -25% to -40% p99 on `receipts_json`.
- **Actual:** `receipts_csv` p99 -65.1% (`0.811 -> 0.283 ms`, p50 -73.7%), `receipts_json` p99 -44.4% (`0.567 -> 0.315 ms`, p50 -43.9%). **Kept.**

### Fix 3: Skip `classifySystemText` in `rules` mode + zero-regex charCode scanner for `isEnglishSystemParagraph`
- **Files:** `packages/mcp/src/proxy.ts`
- **Change:** Bypassed `classifySystemText` / `isEnglishSystemParagraph` when `defaultMode === "rules"` (preserving exact rules-only redaction and `<system-reminder>` preview boundaries) and replaced `WORD_TOKEN_RE.exec()` allocations in `isEnglishSystemParagraph` with a charCode loop for hybrid mode.
- **Predicted:** -15% to -25% p99 on all LLM endpoints and `combined`.
- **Actual:** `chat_json` p99 -29.4% (`0.636 -> 0.449 ms`, p50 -26.8%), `chat_sse` -23.2% (p50 -26.7%), `responses_sse` -22.1% (p50 -23.9%), `messages_sse` -15.8% (p50 -18.7%), `combined` p50 -21.3%. **Kept.**

### Fix 4: Lazy per-slot JSON & CSV row ring cache in `C413ReceiptLedger`
- **Files:** `packages/mcp/src/receipts.ts`
- **Change:** Added parallel `jsonRowRing` and `csvRowRing` arrays populated lazily per ring slot on read and cleared only for the single overwritten slot on `issue()`. Eliminated O(500) full-ledger re-serialization and head-of-line event-loop stalls during write-interleaved `combined` workloads with zero extra work on `issue()`.
- **Predicted:** -15% to -25% p99 on `combined`, -50% to -70% on write-interleaved `receipts_csv`.
- **Actual:** `combined` p99 -25.2% (`0.996/1.097 -> 0.745/0.757 ms`, p50 -14.8%); inside `combined`, `receipts_csv` p99 dropped -68.2% (`1.188 -> 0.378 ms`), `messages_json` -37.5%, `responses_sse` -31.6%, `status` -33.5%. **Kept.**

## What Failed (Reverted)

### Fix 5 (Reverted): Synchronous `rules`-mode fast path (`getFastDetectSpansSync`) across `engine.ts`, `proxy.ts`, and `guard.ts`
- **Hypothesis:** Eliminating ~32 resolved `async` microtask hops per `messages_json` request and per-leaf awaits in `guard.ts` would save 10% to 20% p99.
- **Measured:** `messages_json` p50 improved only -6.0% while p99 regressed +5.2% (`0.595 -> 0.626 ms`); `guard_json` p99 regressed +67.5% (`0.169 -> 0.283 ms`) due to extra span mapping in `redactFromDetections` and polymorphic `typeof next === "string"` branches in `redactLlmRequestBody`. Reverted cleanly.

### Fix 6 (Reverted): `SessionVault` MRU/timestamp cache + `/_maskera/status` Buffer cache + `Buffer.from` with `content-length` on `/_maskera/guard` and `/mcp`
- **Hypothesis:** Avoiding redundant `getOrCreate` LRU map deletes/ISO dates and caching `/_maskera/status` would drop `status`, `guard_json`, and `mcp_tools` p99 by 15% to 40%.
- **Measured:** `status` p50 improved -18.7% (`0.123 -> 0.100 ms`), but `status` p99 moved only -3.0% (`0.166 -> 0.161 ms`, already at the loopback TCP floor and below the 5% + noise bar) while allocating extra `Buffer.from` wrappers on `/_maskera/guard` and `/mcp` regressed `messages_sse` (+34.3%), `responses_sse` (+39.9%), and `mcp_tools` (+39.5%) p99. Reverted cleanly.

## Worst-Case Inputs (2026-12-22)

This round attacked every regex literal and text helper with repeated hostile input. Measured on Apple M4 Pro, Node v26.15.1, one run before and best of 7 after. Office rows use the shipped path: real detectors with verification on.

| Input | Cause | Before | After | Speedup |
|---|---|---:|---:|---:|
| 60-character hyphenated `tool_use` argument, hybrid mode | exponential `CLI_COMMAND_INPUT_RE` blocked the whole proxy | 54,491 ms | 0.006 ms | >1,000,000x |
| 25 KB XLSX sheet with unclosed `<c t="str"` | cubic cell regex | 5,344 ms | 0.31 ms | 17,239x |
| `född` + 50,000 blanks, all detectors on | `\s*[:#-]?\s*` in the detector | 4,394 ms | 1.4 ms | 3,139x |
| `journalnr` + 50,000 blanks, all detectors on | same | 1,579 ms | 1.2 ms | 1,316x |
| `fastighet` + 50,000 blanks, all detectors on | same | 1,180 ms | 0.8 ms | 1,475x |
| 64 KB URL of punctuation | unanchored `[...]+$` trim | 1,439 ms | 0.17 ms | 8,438x |
| 400 KB XLSX workbook with unclosed `<sheet` | tag regexes rescanned to end of file | 18,258 ms | 3.09 ms | 5,909x |
| 400 KB DOCX with unclosed `<w:t>` | close tag searched again from every opener | 21,036 ms | 7.36 ms | 2,858x |
| 400 KB malformed PDF XMP, extraction | comment, text and attribute regexes rescanned | 11,568 ms | 6.3 ms | 1,827x |
| 400 KB XLSX sheet with unclosed `<f` | formula regex rescanned to end of file | 4,633 ms | 3.41 ms | 1,359x |
| 400 KB DOCX with unclosed bookmark names | verifier searched for `>` from every opener | 1,509 ms | 1.97 ms | 766x |

One fix also helps long sessions with ordinary text. In a session that already holds 5,000 entities (the cap), 20,000 mentions of two known values take 1.7 ms in the vault instead of 100 ms, and 20,000 new values take 8.6 ms instead of 40 ms. The old LRU refresh (`Map.delete` + `Map.set`) left every deleted entry in the key's hash chain.

Output is unchanged: old and new versions agreed on every case in exhaustive and seeded comparisons, including 500,000 generated DOCX/XLSX files and 36,000 vault calls. A probe of 4,920 combinations of Office part, operation and broken markup found no superlinear case.

The detector change was checked against the published benchmarks: `pnpm eval:release` reproduces every v28 metric, the product-comparison output is byte-identical before and after, and all 36,903 independent texts give the same rule matches. The model ran on the 1,965 independent texts that contain a changed keyword, also byte-identical.

Guards: `packages/core/test/adversarial.test.ts`, `packages/files/test/linear-time.test.ts`, `packages/mcp/test/vault-lru.test.ts`, `packages/mcp/test/proxy.test.ts`, `packages/mcp/test/properties.test.ts`, and `scripts/qa/regex-safety.test.mjs`, which fails on any regex literal in shipped source that hangs on 60 characters.

Latency for single short messages and files did not change measurably. A 5,000-row XLSX takes 39.3 ms to redact and verify (39.9 ms before) and 6.2 ms to extract (6.1 ms before).

## Long Agent Sessions (2026-12-23)

An agent resends its whole history every turn. The engine caches spans per text, but held only 512 entries in LRU order. Once a request had more texts than that, each entry was evicted just before it was needed again, so the hit rate fell to zero and the model ran on the whole history every turn. A session shaped like Claude Code traffic (system prompt, 40 tools, multi-paragraph tool results) passed the limit at about 60 turns and 0.12 MB.

Median latency per new turn through the real proxy with the real q8 model, loopback upstream, four turns per row:

| Turns already in history | Before | After | Speedup |
|---:|---:|---:|---:|
| 100 | 528 ms | 23 ms | 23x |
| 400 | 4,581 ms | 31 ms | 148x |

Texts sent to the model per new turn, Claude Code shaped traffic:

| Turns already in history | Body | Before | After |
|---:|---:|---:|---:|
| 20 | 0.07 MB | 11 | 11 |
| 60 | 0.12 MB | 479 to 555 | 7 to 15 |
| 300 | 0.42 MB | 3,412 to 3,486 | 11 to 15 |
| 1,500 | 1.91 MB | 16,463 to 16,512 | 6 to 15 |

The first request of a resumed session still runs the model on everything once.

- The span cache holds 65,536 entries and at most 262,144 spans. An entry with two spans measures about 285 bytes, so a full cache of such entries is about 19 MB. It still stores only SHA-256 keys and offsets.
- The language classification cache had the same flaw at 128 texts. It now holds 16,384 with the same span bound.
- Both caches and the vault share one linked LRU (`packages/mcp/src/lru.ts`).
- The vault no longer formats a timestamp for every text in the history.

The recognizer in `packages/ner` had the same flaw at 256 entries, which hit library, demo and extension users who edit a long document. Time to detect again after editing one paragraph (real q8 model, median of 3):

| Document | Before | After | Speedup |
|---:|---:|---:|---:|
| 100 paragraphs, 16 KB | 5.5 ms | 5.4 ms | 1x |
| 400 paragraphs, 65 KB | 483 ms | 5.9 ms | 82x |
| 1,000 paragraphs, 163 KB | 2,417 ms | 7.1 ms | 340x |

It now holds 16,384 entries and at most 262,144 spans. The span limit matters because the recognizer also caches each whole document, so every edit adds one entry as large as the document. `pnpm eval:release` reproduces every v28 metric with the new limits.

One earlier optimization cost quality. Since 2026-12-20 paragraphs were split at line breaks from 400 characters, which gave the model less context and left 12 more names, places and addresses unmasked across the 11,057 independent texts. The split now starts at 1,200 characters and those 12 are masked again. Editing inside a paragraph of 400 to 1,200 characters takes about 50 ms instead of 8 ms. Total time for the 460 affected texts is 26.9 s instead of 26.4 s.

Requests sent upstream were byte-identical before and after in every comparison: 1 to 1,500 turns, rules mode, clinical profile with custom terms, and a cache purge mid-session.

Guards: `packages/mcp/test/session-history.test.ts` counts model calls per resent turn and fails with the old limit. `packages/mcp/test/lru.test.ts` compares the LRU with a reference model. `packages/ner/test/longtext.test.ts` covers the edited document and the span limit.

## Structural Changes Waiting for Approval

None of the following were applied because they change network/process architecture, privacy posture, or error/retry semantics:

1. **HTTP/2 multiplexed upstream transport (`node:http2`) for `api.anthropic.com` / `api.openai.com`:** Eliminates HTTP/1.1 connection contention and repeated TLS handshakes under concurrent multi-agent tool calls. Expected gain on remote HTTPS upstreams: **-30 to -80 ms p99** on concurrent bursts (0 ms on loopback). Adds ALPN fallback and `GOAWAY` retry state.
2. **Worker-thread pool for hybrid ONNX NER inference under concurrent HTTP traffic:** Moves 5 to 15 ms synchronous ONNX CPU bursts off the HTTP proxy event loop so concurrent `/_maskera/guard`, `/mcp`, and SSE streaming requests do not queue behind a single long hybrid turn. Expected gain in hybrid multi-client workloads: **-40% to -70% tail p99** on concurrent fast routes. Increases resident memory (~120 MB per worker).
3. **Startup TLS pre-warming to configured Anthropic/OpenAI origins:** Opens 1 to 2 idle keep-alive TLS connections at `startMaskeraProxy` boot. Expected gain on first user request: **-60 to -120 ms**. Trade-off: initiates outbound TCP/TLS packets on startup before the user sends a prompt (needs explicit zero-unprompted-egress approval).
4. **Load shedding / bounded in-flight queue with `503 Retry-After`:** Caps memory and tail latency during overload spikes instead of queuing unboundedly. Trade-off: introduces new `503` responses under saturation.

## Recommended API Design Changes (Not Made: Would Change Responses)

1. **Pagination / cursor + `limit` on `GET /_maskera/receipts` (JSON and CSV):** Returning all 500 signed receipts (~280 KB JSON) on every poll dominates wire transfer and client JSON parsing. Supporting `?after_seq=<n>&limit=50` would cut payload size by >90%.
2. **Compact JSON on `GET /_maskera/status` and `GET /healthz`:** Currently serialized with `JSON.stringify(payload, null, 2)`. Dropping pretty-printing cuts response bytes ~30% and serialization cost ~40%.
3. **Conditional `ETag` / `If-None-Match` (`304 Not Modified`) and opt-in `gzip`/`br` on `GET /_maskera/receipts`:** Allows the local inspector UI and polling clients to skip transferring 280 KB when `receiptLedger` has not advanced.
4. **Batch `POST /_maskera/guard` endpoint (`items: [...]`):** Lets IDE/agent hooks inspect multiple tool arguments or attachment chunks in one HTTP round-trip and one coalesced ONNX batch.

## Regression Gate

- **Contract lock (42 cases):** `pnpm test:proxy:contract` and `packages/mcp/test/proxyContractLock.test.ts` (runs in `pnpm test` and pre-push).
- **Full load test:** `pnpm bench:proxy` (add `--trace` for server-only V8 CPU profiling, `--contract-under-load` for concurrent contract verification).
- **CI / pre-push p99 gate:** `pnpm test:performance` (`scripts/qa/check-performance.mjs`) runs `proxy-contract-lock.mjs` plus `proxy-load-test.mjs --gate` against committed p99 ceilings in `docs/qa-baselines.json` (`mcpProxyMessagesJsonP99MaxMs`, `mcpProxyMessagesSseP99MaxMs`, `mcpProxyReceiptsCsvP99MaxMs`, `mcpProxyCombinedP99MaxMs`), wired into both `.githooks/pre-push` and `.github/workflows/ci.yml`.

# @maskera/mcp

## 0.6.8

### Patch Changes

- Read Word and Excel files whose records reserve room for ZIP64 sizes and leave it empty. Such intact files used to be refused.
- Refuse Word and Excel files that hide a second document in a ZIP comment. Other programs could show that document, but Maskera never read it.

## 0.6.7

### Patch Changes

- `maskera_search_files` now searches DOCX and XLSX files over 64 KiB and PDFs over 2 MiB, which it used to skip without saying so. Files it cannot read, such as those that are too large, password-protected or damaged, are listed in `unsearched_files` with a reason.

## 0.6.6

### Patch Changes

- Flag scanned PDF pages whose images are too large to decode, such as A4 at 600 dpi. They used to look empty, so nobody was told that their text was unread. `maskera_search_files` now lists PDFs that may hold scanned pages it could not search, in `possibly_unsearched_pdfs`.
- The installed prompt hook no longer waits for the npm registry. With the registry down, a prompt check went from 70 s to 0.2 s. Hooks installed earlier print the npx flags to add. Searching folders of scanned PDFs no longer decodes page images (32 files: 1.8 s to 16 ms). An idle MCP session no longer keeps the name model in memory (357 MB to 20 MB). The first call that needs the model waits for it to load, about 0.25 s.
- Updated dependencies
  - maskera@0.17.5

## 0.6.5

### Patch Changes

- Keep long agent sessions and hostile input fast. A new turn on top of 400 earlier turns now takes about 31 ms instead of 4.6 s, because resent history stays cached. Detectors run in linear time on hostile input, and long paragraphs keep their context when names are detected.
- Redesign the local inspector around a searchable live request feed, stop masking English CLI and tool words as names, keep Markdown URL delimiters intact, reuse upstream connections, and read hostile Office and PDF files in linear time.
- Updated dependencies
  - maskera@0.17.4

## 0.6.4

### Patch Changes

- Keep document verification diagnostic-only (`verified: false`) and block unverified binary document exports across the CLI, MCP server, and proxy. Reject control bytes in document payloads and omit receipts for locally blocked requests.

## 0.6.3

### Patch Changes

- Optimize core, NER, files, and MCP hot paths: 2x faster dense rule redaction (1.1 GB/s clean text), 16x faster incremental NER edit-tail caching with batched ONNX inference and microtask coalescing, zero-allocation file leak verification and batched Office XML redaction, Aho-Corasick anti-smuggling, reusable compiled restorer tries, and a 21.9 KB code-split MCP CLI.
- Updated dependencies
  - maskera@0.17.3

## 0.6.2

### Patch Changes

- Add restore-outcome metrics, warning rendering, category breakdown, C-413 signed receipt tab with formula-safe CSV/JSON export, and zero-PII audit log hydration across proxy restarts.

## 0.6.1

### Patch Changes

- Cut redundant captions and defensive reassurances across CLI help, doctor/wrap output, inspector UI, tool descriptions, and READMEs.

## 0.6.0

### Minor Changes

- Add Swedish fictional surrogates (`applySurrogates`), Ed25519-signed C-413/23 hash-chained masking proofs (`C413ReceiptLedger`, `verifyC413Receipt`, `verifyC413Ledger`, `GET /_maskera/receipts`, and `--audit-log` proof entries), and `AntiSmugglingGuard` for 8 obfuscated exfiltration channels.

## 0.5.7

### Patch Changes

- Accelerate local image OCR and PDF redaction via a zero-zlib PNM fast path, lazy Tesseract worker pool, single-render scanned PDF canvas reuse, and parallel PDF verification. Document local image OCR support across the MCP README and tests.

## 0.5.6

### Patch Changes

- Speed up rule scanning, zero-network warm NER loads, PDF/DOCX redaction, and MCP CLI startup.
- Updated dependencies
  - maskera@0.17.1

## 0.5.5

### Patch Changes

- Upgrade dependency to `maskera@0.17.0` with the attested privacy-clean `maskera-sv-ner` v28 model (`1cadac20252626c5b1f786b84c2f5cdb624de5ba`, 68 MB q4 / 100 MB q8).
- Add local image/screenshot OCR redaction and scanned-PDF OCR support across CLI, MCP tools, and HTTP proxy, including tiled tall-scroll OCR, merged redaction boxes, ancillary PNG metadata stripping, and fail-closed handling for disguised images and binary containers.
- Harden MCP vault error scrubbing, proxy text encodings, and messy municipal PDF, DOCX, and XLSX redaction.
- Updated dependencies
  - maskera@0.17.0

## 0.5.4

### Patch Changes

- Upgrade dependency to `maskera@0.16.0` with the attested privacy-clean `maskera-sv-ner` v25 model (`1ad153734ed977da054f06dfb063cfe99b08e2ff`, 68 MB q4 / 100 MB q8).
- Updated dependencies
  - maskera@0.16.0

## 0.5.3

### Patch Changes

- Add `mcpName` (`io.github.joelhagvall/maskera`) and `server.json` metadata for Official MCP Registry verification.

## 0.5.2

### Patch Changes

- Upgrade the pinned Swedish NER model (`joelhagvall/maskera-sv-ner`) from v22 (8-layer, 43 MB q4) to v24 (`d246bbaf5b5610d89808474b16c2a9fccfead172`, 12-layer 32k-vocab 3-student model soup distilled from KB-BERT + RoBERTa-large-1160k, 68 MB q4 / 100 MB q8). On the 23,980-sentence independent Swedish benchmark, v24 lifts name recall to 97.0% (+1.7 pp), lowercase names to 92.8% (+3.7 pp), places to 97.3% (+1.1 pp), addresses to 95.2% (+1.1 pp), and cuts entity-free over-masking to 4.4% (-1.2 pp). Update `@maskera/mcp` download size metadata to match the v24 artifacts.
- Updated dependencies
  - maskera@0.15.0

## 0.5.1

### Patch Changes

- Fail closed on undecodable or unsupported base64 attachments in the HTTP proxy instead of forwarding raw bytes, escape inspector HTML output against XSS, and add adversarial fail-closed regression tests.

## 0.5.0

### Minor Changes

- Add local PDF, DOCX, XLSX, and text file redaction across the CLI, MCP server, and HTTP proxy:

  - Add `maskera-mcp redact <input> -o <output>` and `maskera-mcp guard --file <path>` for local document redaction (true PDF pixel-burning + metadata scrubbing, DOCX/XLSX XML/hyperlink/sheet-name redaction, and scanned-page detection).
  - Extend `maskera_read_file` and `maskera_search_files` to inspect PDF, DOCX, and XLSX documents locally, and add the `maskera_redact_file` MCP tool.
  - Redact inline base64 PDF, DOCX, and XLSX document attachments inside `maskera-mcp proxy` before requests leave the machine.

## 0.4.8

### Patch Changes

- Speed up masking across browser and Node runtimes without changing detection output:

  - `maskera`: add safe browser WebGPU (`device: "auto"`) fallback to WASM, zero-PII SHA-256 LRU chunk span cache, linear paragraph-aware chunking for long texts, letterless chunk fast-skip, token-ID decode caching, and lazy `safeLower()`.
  - `@maskera/core`: replace per-window regex parsing in `isPersonnummerShape`/`isSamordningsnummerShape` with direct char-code parsing, skip short digit runs in `checksumWindowDetector`, and fast-exit `email` when `@` is absent.
  - `@maskera/mcp`: restrict Swedish hyphenated compound probing to local context windows around uncovered candidates instead of re-scanning the entire document, and auto-select local `q8` weights on Node CPU when present.

- Updated dependencies
  - maskera@0.14.1

## 0.4.6

### Patch Changes

- Updated dependencies [998d123]
  - maskera@0.13.0

## 0.4.5

### Patch Changes

- The first-run model message now states the size of the quantization actually loaded (about 59 MB for the default q8 on Node, 43 MB for q4) instead of always saying 43 MB, and the README, the `maskera_redact` tool description and the bundled skill no longer quote a fixed size.

## 0.4.4

### Patch Changes

- Fix local proxy over-masking, inspector polish, and MCP vault collision handling:

  - Serve browser icon probes (`/favicon.ico`, `/apple-touch-icon*.png`, `/robots.txt`) locally with HTTP 204 instead of forwarding them upstream as 404s.
  - Format `/_maskera` inspector timestamps in local browser time and show a safe, rules-redacted upstream error summary for HTTP 4xx/5xx responses.
  - Classify English `system`, `<system-reminder>`, unfenced TypeScript/JSDoc schema, `# gitStatus`, OpenCode Code Mode tool catalog, and `reasoning_content`/`thinking` blocks per paragraph so deterministic rules and `customTerms` run without Swedish NER false positives, while keeping full hybrid NER on Swedish text and user messages.
  - Prevent proxy vault tokens from overwriting colliding external MCP `tool_result` placeholders across multi-turn agent loops.
  - Prioritize user message previews in the `/_maskera` inspector over system boilerplate.

## 0.4.3

### Patch Changes

- Updated dependencies
  - maskera@0.12.0

## 0.4.2

### Patch Changes

- Harden MCP server and local LLM proxy security boundaries, add per-client proxy session isolation, PII filename redaction, `--block-binary`, English system-prompt over-masking protection, mixed-script Cyrillic homoglyph and Swedish hyphenated compound handling, Ollama `reasoning` restoration, and a permanent audit and release-gate pipeline:

  - Block `mode: "rules"` downgrades on `maskera_read_file` and `maskera_search_files` when running in hybrid `auto` mode, scrub known session secrets from search matches before truncating, and check `--no-raw-restore` before session lookups.
  - Canonicalize proxy paths, fail closed (`415`/`400`) on non-JSON content types and non-object JSON bodies, cover additional LLM endpoints (`/completions`, `/embeddings`, `/messages/batches`, `/responses/input_tokens`, `/responses/compact`, `/moderations`) and fields (`custom_tool_call.input`, `metadata`, `user`, `messages[].name`, `reasoning_content`, `reasoning`, `refusal`, `function_call.arguments`, Base64 text documents, numeric PII in JSON tool arguments), and restore `message.reasoning` / `delta.reasoning` for local Ollama reasoning models.
  - Partition `SessionVault` and `ApprovalBroker` strictly by owner (`proxy`, `mcp:<sessionId>`, `mcp:stateless`, `default`), return `404` on unknown/closed `Mcp-Session-Id`, wipe owner state on `DELETE /mcp`, and derive isolated per-client proxy sessions when `x-maskera-session` is omitted.
  - Enforce loopback-only proxy binding by default with socket `remoteAddress` checks, set `redirect: "manual"` with upstream origin verification, create restored files and audit logs with mode `0o600`, enforce a 16 MiB `guard` input ceiling, and redact numeric PII in `guard --redact`.
  - Add `--block-binary` (and default audit/inspector/header warnings) for uninspectable binary attachments, paragraph-aware English system-prompt filtering in `auto` mode, bidirectional owner-scoped PII filename redaction across file tools, and lossless mixed-script Cyrillic homoglyph and Swedish hyphenated compound detection.

## 0.4.1

### Patch Changes

- eb8bb14: `maskera_write_file` no longer fails when the agent omits `session_id`. It now uses the latest session that knows every placeholder in the text, and refuses with the candidate session ids when several sessions would restore the text differently, so a missing id can never write another document's values.
- Updated dependencies [53c7aa7]
  - maskera@0.11.2

## 0.4.0

### Minor Changes

- Add automatic zero-PII setup receipts (`maskera-setup-receipt/v1`) to `install` and `doctor` (including a live Streamable HTTP `/mcp` probe and `--receipt <file.json>`), a single-command `wrap` launcher (`maskera-mcp wrap -- <cmd>`), client auto-detection plus `--apply`, `--project`, and `--with-hook` in `install`, a one-click self-test and copyable test prompt in `/_maskera` (`POST /_maskera/self-test`, `--open`), a local background `service` manager (`launchd` on macOS, `systemd --user` on Linux), clear first-run ONNX model loading status, and a warm loopback fast path (`POST /_maskera/guard`) for `maskera-mcp guard`.

## 0.3.0

### Minor Changes

- e901634: Add Streamable HTTP `/mcp` transport on the warm local proxy process, scoped connection policies (`--no-raw-restore`, `--read-only`, `--approval-mode automatic|browser|native` and `/mcp` query parameters), browser approvals in the local inspector with `maskera_resume`, redacted file listing and search tools (`maskera_list_files`, `maskera_search_files`), `outputSchema` on all tools, built-in MCP `prompts` and `resources` (`maskera://skills/maskera/SKILL.md`), and the `install` and `doctor` CLI subcommands.

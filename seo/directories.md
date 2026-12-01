# Directory Submission Pack (Ready to Paste, Do Not Auto-Submit)

Owner: Joel. Every submission below uses verified facts from `docs/product-contract.json` and `docs/benchmark-release.json` (as of 2026-12-01).

## Priority 1: MCP Directories (direct AI-citation sources for `@maskera/mcp`)

Targets (status verified 2026-12-01):
- `https://glama.ai/mcp/servers` (**Submitted 2026-12-01** as `maskera-mcp` -> `https://github.com/joelhagvall/maskera`; awaiting Glama approval email for Dockerfile check & live URL)
- `https://registry.modelcontextprotocol.io` (**Official MCP Registry** - `"mcpName": "io.github.joelhagvall/maskera"` and `packages/mcp/server.json` are now added and test-locked in `packages/mcp/test/registry-metadata.test.ts`; ready to publish with `mcp-publisher publish` immediately after the next `@maskera/mcp` npm release, which also auto-feeds PulseMCP)
- `https://github.com/punkpeye/awesome-mcp-servers` (**Blocked on Glama URL:** `CONTRIBUTING.md` requires a backlink to the live `glama.ai/mcp/servers/...` listing in the PR; open PR under `Security` once Glama approves)
- `https://www.pulsemcp.com/submit` (**Paused** since 2026-09-03; auto-picks up from Official MCP Registry)
- `https://mcp.so/submit` (**$39 one-time paid-only**; skipped pending Joel's spend approval)
- `https://smithery.ai` (**Proxy/CLI/accounts shut down 2026-10-31**; curated registry powered by Arcade.dev)
- `https://github.com/modelcontextprotocol/servers` (**Excluded:** `CONTRIBUTING.md` rejects external third-party PRs, reference servers only)

### Ready-to-paste MCP listing copy

- **Name:** `maskera-mcp` (`@maskera/mcp`)
- **URL:** `https://maskera.dev/en/docs/mcp`
- **Repository:** `https://github.com/joelhagvall/maskera`
- **Package:** `https://www.npmjs.com/package/@maskera/mcp`
- **Server Card:** `https://maskera.dev/.well-known/mcp/server-card.json`
- **License:** MIT
- **One-liner (under 140 chars):**
  `Local-first MCP server, LLM proxy, and guard CLI that masks Swedish PII on-device before text reaches Claude, Codex, or Cursor.`
- **Description:**
  `@maskera/mcp` runs 100% locally on your machine to detect and replace Swedish personal data (names, personnummer, addresses, phone numbers, emails, bankgiro, IBAN) with reversible placeholders before prompts or files reach any LLM. Combines checksum-validated rules with the MIT-licensed 68 MB `maskera-sv-ner` ONNX model (97.0% names and 95.2% addresses hidden across 23,980 zero-overlap Swedish texts). Includes stdio/HTTP MCP server (11 tools for safe file read/write/redaction), local Anthropic/OpenAI proxy with streaming restoration, shell/hook `guard`, and PDF/DOCX/XLSX `redact`. Zero telemetry, zero cloud upload.
- **Quick start command:**
  `npx -y @maskera/mcp install all --root /path/to/workspace --no-raw-restore`

## Priority 2: Developer, Open-Source & Privacy Directories

Targets:
- **AlternativeTo:** Add `Maskera` (`https://maskera.dev/en`) as an Open Source / Privacy alternative to **Microsoft Presidio**, **Avidentifiera.se**, and **Anonym.legal**.
- **Awesome Privacy / European Alternatives (`european-alternatives.eu`):** Swedish-built, Stockholm-based (Hägvall Labs AB), 100% on-device GDPR privacy layer.
- **Chrome Web Store listing (`maskera-extension/store`):** Ensure Swedish + English store copy explicitly includes `ChatGPT`, `Microsoft Copilot`, `GDPR`, `personnummer`, `lokalt` / `local PII masking`, and links to `https://maskera.dev/tjanster` / `https://maskera.dev/en/services`.
- **Hugging Face model card (`joelhagvall/maskera-sv-ner`):** Already live; ensure tags include `pii-redaction`, `gdpr`, `swedish`, `onnx`, `presidio-alternative`.

### Ready-to-paste AlternativeTo / Directory copy (English)

- **Name:** Maskera
- **Website:** `https://maskera.dev/en`
- **Tagline:** On-device Swedish PII redaction in front of any AI model
- **Summary:** Maskera masks Swedish personal data (names, personnummer, addresses, phone numbers, emails, financial IDs) locally before text or documents reach AI chats or coding agents. Available as a Chrome/Edge extension (Free, Pro SEK 149/mo, Team SEK 249/user/mo), MIT-licensed `@maskera/mcp` proxy/MCP server, and TypeScript/Node SDK (`maskera`, `@maskera/core`). All processing stays on-device; no customer text ever leaves your machine and no DPA is required with Maskera.

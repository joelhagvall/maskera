# Maskera SEO Context

Last verified: 2026-12-01

## Site and operator

- **Primary domain:** `https://maskera.dev` (Swedish root `/`, English `/en`) (`docs/product-contract.json`)
- **Customer portal:** `https://app.maskera.dev` (accounts, subscriptions, offline licences, billing only; customer text never reaches it) (`docs/product-contract.json`, `apps/demo/public/llms.txt`)
- **Operator:** Hägvall Labs AB (org.nr `559598-0110`, Stockholm, Sweden; founder Joel Hägvall; contact `hej@maskera.dev`) (`apps/demo/src/meta.ts`, `apps/demo/public/llms.txt`)
- **Framework and hosting:** Vite + React 19 SSG/prerender (`apps/demo/scripts/prerender.mjs`) on Cloudflare Workers + R2 (`apps/demo/worker/index.ts`, `apps/demo/wrangler.jsonc`). No analytics scripts, no cookies.

## Product and buyer

- **What it does:** Swedish-first, on-device PII redaction in front of any AI model. Detects and replaces Swedish names, personnummer, samordningsnummer, organisationsnummer, street addresses, lägenhetsnummer, postnummer, phone numbers, email, bankgiro, plusgiro, IBAN, cards, IP, URL, and context-labeled journal/account IDs locally with reversible placeholders (`[NAMN_1]`, `[PERSONNUMMER_1]`). Text and restore maps never leave the user's device. (`apps/demo/public/llms.txt`)
- **Two detection layers:** Deterministic rules with checksum validation (`@maskera/core`) + local Swedish NER model (`maskera-sv-ner` v24, 68 MB q4 ONNX, MIT) for free-text names, places, organisations, and street addresses including lowercase chat text. (`apps/demo/public/llms.txt`, `docs/benchmark-release.json`)
- **Three delivery tracks:**
  1. **Browser extension (Chrome, Edge & Firefox):** Commercial product. Masks chat text plus attached PDF, Word (DOCX), Excel (XLSX), and text files locally in AI chats (ChatGPT, Claude, Gemini, Microsoft Copilot, Perplexity, Mistral, opt-in internal sites). Chrome Web Store: `https://chromewebstore.google.com/detail/maskera/gjllhfldkkmbdhjhldjkglcihjdicbbe`, Firefox Add-ons: `https://addons.mozilla.org/en-US/firefox/addon/maskera/`. (`apps/demo/public/llms.txt`, `apps/demo/src/extensionBrowsers.ts`)
  2. **AI agents (`@maskera/mcp` v0.5.2, MIT):** Local LLM proxy (`wrap`, `proxy`), stdio/HTTP MCP server (11 tools, 2 prompts, 2 resources), shell/hook `guard`, and `redact` CLI for PDF/DOCX/XLSX. Works with Claude Code, Codex, Cursor, Claude Desktop, OpenCode, T3 Code. (`docs/product-contract.json`, `apps/demo/public/llms.txt`)
  3. **Open-source SDK (`maskera` v0.15.0, `@maskera/core` v0.9.3, MIT):** TypeScript/Node.js and browser library with `profile: "clinical"` option. (`docs/product-contract.json`, `apps/demo/public/llms.txt`)
- **Dormant / excluded:** Hosted Gateway is dormant and hidden behind 404 since 2026-11-25. Never add public Gateway copy, prices, or links. (`AGENTS.md`, `docs/product-contract.json`)

## Primary conversions

1. Browser extension install (Chrome Web Store / Edge / Firefox Add-ons) and upgrade to **Pro** (`149 kr/mån inkl. moms`, 7-day free trial) or **Team** (`249 kr/användare/mån exkl. moms`, min 5 users, shared E2EE protected-word list, MDM via Intune/Jamf/Google Workspace, annual invoice). (`docs/product-contract.json`, `apps/demo/src/components/Services.tsx`)
2. Developer adoption via `npx -y @maskera/mcp` or `npm install maskera`.

## Pricing (`docs/product-contract.json`)

| Plan | Price | Scope |
|---|---|---|
| Free | 0 kr (`SEK 0`) | Unlimited deterministic rules + 20 local AI maskings/month, no account |
| Pro | 149 kr/month incl. VAT | 7-day free trial, unlimited local AI masking, own protected words, offline licences |
| Team | 249 kr/user/month excl. VAT | Min 5 seats, shared E2EE protected-word list, MDM deployment, annual invoice |

## Verified independent benchmark claims (`docs/benchmark-release.json`, `docs/benchmark-independent-v24.json`, published 2026-11-30)

Measured on CPU across 23,980 zero-overlap Swedish texts (SUC 3.0 test, SIC2 Swedish blogs, MultiCoNER v2 Swedish persons, ai4privacy openpii Swedish rows):

| Tool | Size | Names | Lowercase names | Places | Addresses & postcodes | Entity-free hit rate (lower is better) |
|---|---|---|---|---|---|---|
| Maskera v24 q4 | 68 MB | 97.0% | 92.8% | 97.3% | 95.2% | 4.4% |
| Microsoft Presidio 2.2.366 (`sv_core_news_lg`) | 245 MB | 72.3% | 71.4% | 97.1% | 47.0% | 2.5% |
| `swedish-pii` 1.2.0 | 5 MB | 55.3% | 0.3% | 82.7% | 77.3% | 7.0% |
| OpenAI Privacy Filter q4 ONNX | 945 MB | 52.2% | 10.3% | 33.5% | 63.3% | 3.5% |

Rule: Public site copy shows ONLY independent benchmark numbers, never author-written internal release gates.

## Limits (never overclaim)

- Swedish-first (not built for non-Swedish prose).
- No OCR on scanned image-only PDFs (pass extracted text).
- No hosted masking API; no compliance guarantee (NER can miss edge cases; 4.4% over-masking on entity-free sentences).
- No DPA (PUB-avtal) required with Hägvall Labs AB for masked text because customer text never leaves the user's device.

## Verified competitors (2026-12-01 SERP & AI-answer research)

1. **Avidentifiera.se** (DevNordic AB, Stockholm): Ranks #1 in Swedish AI answers for `maskera personuppgifter` / `anonymisera text`. Cloud web UI + API + OCR + 20+ Swedish GDPR/pseudonymization guide articles (`seo/competitors/avidentifiera.se.txt`). Pricing tiers: Free (50 pages/day), Standard (1,000 pages/day), Avancerad (2,500 pages/day + REST/gRPC API), Enterprise (on-prem).
2. **Anonym.legal / Anonymize.dev / Cloak.business**: Ranks in Swedish & English ChatGPT anonymization + MCP PII gateway queries. Ships programmatic comparison pages (`/compare/microsoft-presidio`, etc.) and an MCP gateway (`seo/competitors/anonym.legal.txt`).
3. **Microsoft Presidio** (`microsoft/presidio`): Default open-source Python PII framework cited for Swedish PII (`SE_PERSONNUMMER` + spaCy `sv_core_news_lg`, 245 MB, 72.3% Swedish names vs Maskera 97.0%).
4. **`swedish-pii`** (npm): Lightweight 5 MB Swedish PII library (55.3% names, 0.3% lowercase names).
5. **Open-source MCP PII tools:** `@mattzam/redact-mcp` (listed on GitHub + `mcp.so`), `mcp-server-conceal` (`mcp.so`), `mcpmanager.ai`.
6. **Chrome PII extensions:** Safe Privacy Mask, ChatWall, PiiBlocker (`piiblock.com`), NoeticGuard (`noeticguard.com`).
7. **PDF/doc redactors:** `redactic.eu`, `redactpdf.io`.

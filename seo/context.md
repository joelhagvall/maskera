# Maskera SEO Context

Canonical facts live in code and contracts (do not duplicate numbers here):
- Pricing, plans, versions, domains: `docs/product-contract.json`
- Independent benchmark results: `docs/benchmark-release.json` + `docs/benchmark-independent-v25.json`
- Product summary and entry points: `apps/demo/public/llms.txt`

## Verified competitors (2026-12-01 SERP & AI-answer research)

1. **Avidentifiera.se** (DevNordic AB, Stockholm): Ranks #1 in Swedish AI answers for `maskera personuppgifter` / `anonymisera text`. Cloud web UI + API + OCR + 20+ Swedish GDPR/pseudonymization guide articles (`seo/competitors/avidentifiera.se.txt`). Pricing tiers: Free (50 pages/day), Standard (1,000 pages/day), Avancerad (2,500 pages/day + REST/gRPC API), Enterprise (on-prem).
2. **Anonym.legal / Anonymize.dev / Cloak.business**: Ranks in Swedish & English ChatGPT anonymization + MCP PII gateway queries. Ships programmatic comparison pages (`/compare/microsoft-presidio`, etc.) and an MCP gateway (`seo/competitors/anonym.legal.txt`).
3. **Microsoft Presidio** (`microsoft/presidio`): Default open-source Python PII framework cited for Swedish PII (`SE_PERSONNUMMER` + spaCy `sv_core_news_lg`).
4. **`swedish-pii`** (npm): Lightweight 5 MB Swedish PII library.
5. **Open-source MCP PII tools:** `@mattzam/redact-mcp` (GitHub + `mcp.so`), `mcp-server-conceal` (`mcp.so`), `mcpmanager.ai`.
6. **Chrome PII extensions:** Safe Privacy Mask, ChatWall, PiiBlocker (`piiblock.com`), NoeticGuard (`noeticguard.com`).
7. **PDF/doc redactors:** `redactic.eu`, `redactpdf.io`.

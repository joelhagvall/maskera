# SEO Roast Roadmap: maskera.dev (2026-12-01)

Verdict: Technically in the top 1% for crawlability and AI readability, yet commercially invisible on buyer queries because high-intent pages were disconnected internally, comparison/GDPR landing pages do not exist yet, and Maskera is absent from MCP directories and third-party sources LLMs cite.

| # | Tier | Issue | Revenue impact | Fix | Owner | Status |
|---|---|---|---|---|---|---|
| 1 | REVENUE | `/branscher` (`/en/industries`) and `/om` (`/en/about`) had 0 contextual body inbound links; `/fragor` (`/en/faq`) had 1; `/traffsakerhet` (`/en/accuracy`) had 0 outbound links to `/tjanster`, `/docs/sdk`, or `/branscher`; `/tjanster#agenter` linked to `/docs` instead of `/docs/mcp` | Buyers landing on the Presidio benchmark or GDPR pages hit dead ends instead of reaching extension pricing, Team plans, or `@maskera/mcp` setup | Connected all core commercial, docs, and trust pages with >= 3 contextual `<main>` links each and locked the graph + zero-broken-link invariant in `apps/demo/test/seo.test.ts` | agent | shipped on main |
| 2 | REVENUE | Swedish `/traffsakerhet` `<title>` omitted `Presidio` while English had `Swedish PII benchmark vs Presidio` | Missed Swedish developer searches for `Microsoft Presidio svenska` / `Presidio alternativ` | Updated Swedish `accuracy.metaTitle` to `Svensk PII-benchmark mot Presidio`, regenerated `apps/demo/public/og/sv/accuracy.png` and `social-cards.lock.json` | agent | shipped on main |
| 3 | REVENUE | Non-reciprocal `hreflang` in Worker HTTP `Link` headers (emitted only alternate locale, omitting self and `x-default`) and dead `SpeakableSpecification` CSS selectors (`.hero-lede` on `/` and `.prose-lede` on `/integritet`) | Crawlers reading HTTP `Link` headers could ignore one-way hreflang; AI/voice extractors read nonexistent speakable targets | Emitted full `sv` + `en` + `x-default` set in `apps/demo/worker/index.ts`, fixed selectors in `apps/demo/src/meta.ts` + `apps/demo/index.html`, and added tests in `worker.test.ts` + `seo.test.ts` | agent | shipped on main |
| 4 | COMPOUNDING | Zero commercial presence in MCP and AI-tool directories (`mcp.so`, `glama.ai`, `smithery.ai`, `pulsemcp.com`, `modelcontextprotocol/servers`) while `@mattzam/redact-mcp` and `anonymize.dev` own MCP PII search/AI answers | Developers searching for PII redaction MCP servers for Claude Code/Codex never discover `@maskera/mcp` | Drafted ready-to-paste listings in `seo/directories.md`; founder submits and verifies | founder | next |
| 5 | COMPOUNDING | Missing dedicated comparison pages (`Maskera vs Microsoft Presidio`, `Maskera vs Avidentifiera.se`, `Maskera vs Anonym.legal`) | High-intent switch/evaluation queries convert on `anonym.legal/compare/*` and Presidio docs instead of `maskera.dev` | Ship 2 fair, source-dated comparison pages in `apps/demo` (first: `vs Presidio` in sv + en, second: `vs Avidentifiera` in sv) backed by `docs/benchmark-independent-v24.json` | agent | next |
| 6 | COMPOUNDING | Missing Swedish GDPR/AI guide pages (`Maskera personuppgifter i ChatGPT och Copilot (GDPR)`, `Pseudonymisering vs anonymisering enligt IMY`) | `avidentifiera.se` (20+ Swedish GDPR guides) and `privera.se` capture all top-of-funnel Swedish buyer queries and AI citations | Ship 2-3 high-signal Swedish guides rooted in Maskera's real architecture, zero-DPA model, and local benchmark numbers | agent | queued |
| 7 | COMPOUNDING | Near-zero external referring domains and low crawl frequency (Cloudflare 7-day logs: 4 Googlebot hits, 8 Bingbot hits; `site:maskera.dev` grounded only `hagvall-labs.com`) | Domain authority bottleneck keeps commercial pages off page 1 even with strong technical SEO | Verify Google Search Console + Bing Webmaster Tools, run `pnpm --filter @maskera/demo seo:indexnow` after deploy, submit directories in `seo/directories.md`, and publish technical benchmark writeups on Dev.to / GitHub / LinkedIn | founder | next |

## Passed checks (2026-12-01 live verification)

- **1a. `robots.txt`:** PASS (`Allow: /`, `Content-Signal: search=yes, ai-input=yes, ai-train=yes`, valid `Sitemap: https://maskera.dev/sitemap.xml`, HTTP 200).
- **1b. Locale tree:** PASS (2 fully translated locales `sv` + `en`, 30 pages, reciprocal hreflang in HTML, sitemap, and now HTTP `Link`).
- **1c. SafeSearch:** PASS (zero UGC/NSFW media).
- **1d. Soft 404s & redirects:** PASS (`/no-such-page-xyz` -> `404` + `X-Robots-Tag: noindex`; `http://` -> `301` HTTPS; `www.` -> `308` apex; trailing slash -> `308`).
- **2. Programmatic traps & count drift:** PASS (30 prerendered pages, 965-7,025 body chars each, counts synced from `docs/benchmark-release.json` and `docs/product-contract.json`).
- **3. Above-the-fold & demo wall:** PASS (interactive live Swedish masking demo directly on `/` and `/en` with zero signup).
- **5. AI crawler & pricing HTML visibility:** PASS (`Googlebot`, `Bingbot`, `GPTBot`, `OAI-SearchBot`, `PerplexityBot`, `ClaudeBot` all receive HTTP 200 with plain-text `0 kr / 149 kr / 249 kr` on `/tjanster` and `SEK 0 / SEK 149 / SEK 249` on `/en/services`, matching JSON-LD `Offer` and `llms.txt`).

## Fluff (ignore until rows above ship)

- `apps/demo/public/sitemap.xml` includes `<changefreq>` and `<priority>` tags (ignored by Google, harmless).
- `apps/demo/src/meta.ts` caps `MAX_TITLE_LENGTH` at 50 chars (10 chars shorter than Google's ~60-char display budget); consider raising to 58-60 only when new comparison/guide pages need room for exact-match keywords.

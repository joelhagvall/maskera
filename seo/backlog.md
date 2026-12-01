# SEO Backlog (ordered by expected signups per hour of work)

1. **Submit `@maskera/mcp` to the 5 MCP directories + Chrome Web Store keyword polish** (Owner: founder; copy ready in `seo/directories.md`)
   - Query: `mcp server pii redaction claude code codex`
   - Target: `https://maskera.dev/en/docs/mcp`, `https://maskera.dev/en/services`
   - Why first: `@mattzam/redact-mcp` and `mcp-server-conceal` win AI citations directly from `mcp.so` and GitHub. Zero code required, immediate referring domains + discovery.

2. **Verify Google Search Console + Bing Webmaster Tools + run IndexNow after deploy** (Owner: founder)
   - Target: all 30 URLs in `apps/demo/public/sitemap.xml`
   - Why: Live Cloudflare logs show only 4 Googlebot hits in 7 days and `site:maskera.dev` did not ground `maskera.dev`. Connecting GSC unlocks real impressions, positions, and Page 2 -> Page 1 targets.

3. **Ship comparison page: Maskera vs Microsoft Presidio (sv + en)** (Owner: agent)
   - Queries: `microsoft presidio swedish alternative`, `microsoft presidio alternativ svenska`
   - Target: `/jamfor/presidio` and `/en/vs-presidio`
   - Change: Fair, benchmark-backed comparison using `docs/benchmark-independent-v24.json` (97.0% vs 72.3% names, 95.2% vs 47.0% addresses, 68 MB vs 245 MB, admitting Presidio's 2.5% vs 4.4% entity-free hit rate and multi-language support), plus side-by-side TS vs Python code and 3+ contextual internal links.

4. **Ship Swedish buyer guide: Anonymisera text för ChatGPT och Copilot enligt GDPR** (Owner: agent)
   - Queries: `anonymisera text chatgpt gdpr svenska`, `maskera personuppgifter ai`
   - Target: `/guider/chatgpt-gdpr` (and English `/en/guides/chatgpt-gdpr`)
   - Change: Answer in the first two sentences, explain IMY/GDPR Art. 5(1)(c) + Art. 25, pseudonymisering vs anonymisering, zero-DPA local browser masking, and link directly to `/` live demo and `/tjanster` Chrome/Edge install.

5. **Ship comparison page: Maskera vs Avidentifiera.se (sv)** (Owner: agent)
   - Query: `avidentifiera.se alternativ lokalt`
   - Target: `/jamfor/avidentifiera`
   - Change: Fair dated comparison (as of 2026-12-01): Avidentifiera.se has cloud OCR on scanned images and server-side REST/gRPC API; Maskera runs 100% locally in browser extension + `@maskera/mcp` + MIT SDK with zero server upload and transparent SEK 149/249 pricing.

6. **Ship Swedish PDF/Word local masking landing page** (Owner: agent)
   - Query: `maskera pdf personuppgifter lokalt gratis`
   - Target: `/guider/maskera-pdf`
   - Change: Showcase Maskera's real local PDF (burned pixels + stripped metadata), DOCX, and XLSX redaction in the browser extension and `@maskera/mcp redact` CLI.

7. **Embeddable "Protected with Maskera" README badge + doctor receipt link** (Owner: agent)
   - Target: `packages/mcp/README.md`, `README.md`, `/docs/mcp`
   - Change: Add a clean Markdown badge snippet linking to `https://maskera.dev` with brand anchor `Maskera` so repos using `@maskera/mcp` build organic referring domains.

8. **Technical benchmark writeup for Dev.to / LinkedIn / HN (draft in `seo/social/`)** (Owner: agent drafts, founder posts)
   - Query: `swedish pii benchmark`, `on-device ner onnx`
   - Why: Microsoft Presidio's citations come heavily from `dev.to` and `medium.com`. Publishing Maskera's reproducible 23,980-text Swedish benchmark creates third-party authority LLMs cite.

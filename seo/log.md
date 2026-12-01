# SEO Autopilot Log

- **2026-12-01 (Setup + Roast):** Ran full `seo-roast` 6-point audit and `seo-autopilot` Setup against `https://maskera.dev` and Cloudflare 7-day telemetry. Shipped:
  1. Contextual internal link graph fixes eliminating all orphan commercial/trust pages (`/branscher` 0 -> 6, `/om` 0 -> 4, `/fragor` 1 -> 5, `/tjanster` 5 -> 8, `/traffsakerhet` -> `/tjanster` + `/docs/sdk` + `/branscher`, `/tjanster#agenter` -> `/docs/mcp`) and locked the >= 3 contextual inbound links + zero broken internal links invariant in `apps/demo/test/seo.test.ts`.
  2. Reciprocal `hreflang` (`sv`, `en`, `x-default`) in Cloudflare Worker HTTP `Link` headers (`apps/demo/worker/index.ts`, locked in `apps/demo/test/worker.test.ts`).
  3. Fixed dead `SpeakableSpecification` CSS selectors (`.hero-lede` -> `.lede` on `/` and `#hur-fungerar` on `/integritet`) in `apps/demo/src/meta.ts` + `apps/demo/index.html`, locked across all 30 pages in `apps/demo/test/seo.test.ts`.
  4. Updated Swedish `/traffsakerhet` title to `Svensk PII-benchmark mot Presidio · Maskera` and regenerated OG card `apps/demo/public/og/sv/accuracy.png`.
  5. Created `seo/` persistent state (`roast-roadmap.md`, `context.md`, `keyword-map.csv`, `backlog.md`, `ai-prompts.md`, `directories.md`, `competitors/`, `reports/2026-12-01.md`).
- **2026-12-01 (Deploy, Search Console, Bing, Glama):**
  - Deployed `apps/demo` + Google verification file (`apps/demo/public/googlea944a8263a037c90.html`) to Cloudflare Workers + R2 (`Current Version ID: 66ea6ddd-975e-420e-aa66-f0e927238453`).
  - Verified live reciprocal HTTP `Link` `hreflang` (`sv`, `en`, `x-default`), `/traffsakerhet` title (`Svensk PII-benchmark mot Presidio · Maskera`), and outbound links (`/tjanster`, `/docs/sdk`, `/branscher`).
  - Submitted all 30 URLs via IndexNow (`HTTP 200`).
  - Verified `https://maskera.dev/` in Google Search Console (HTML file) and submitted `sitemap.xml` (`Success`, 30 discovered pages).
  - Connected Bing Webmaster Tools via Google OAuth and imported `https://maskera.dev/` + `https://maskera.dev/sitemap.xml` (`0` errors).
  - Submitted `maskera-mcp` (`https://github.com/joelhagvall/maskera`) to Glama MCP Registry (in review). Documented current 2026 state of `mcp.so` ($39 paid-only), PulseMCP (paused, auto-ingests Official MCP Registry), Smithery (shut down proxy/CLI Oct 31, 2026), `modelcontextprotocol/servers` (no external PRs), and `punkpeye/awesome-mcp-servers` (waits on live Glama URL).
- **2026-12-01 (Content pages + `@maskera/mcp@0.5.3` + Official MCP Registry):**
  - Built, cleaned (`clean-copy`), committed (`87082b1`), and deployed bilingual comparison pages `/jamfor/presidio` (`/en/vs-presidio`) and `/jamfor/avidentifiera` (`/en/vs-avidentifiera`) plus GDPR AI guide `/guider/chatgpt-gdpr` (`/en/guides/chatgpt-gdpr`) with OG cards, `TechArticle` JSON-LD, 36-URL `sitemap.xml`, `llms.txt`, IndexNow (`HTTP 200`, 36 URLs), and social post drafts in `seo/social/`.
  - Released `@maskera/mcp@0.5.3` (`e33fc53`, tag `@maskera/mcp@0.5.3`, GitHub Release, sibling contracts synced) with `"mcpName": "io.github.joelhagvall/maskera"` and `packages/mcp/server.json` locked in `packages/mcp/test/registry-metadata.test.ts`.
  - Published `io.github.joelhagvall/maskera@0.5.3` to Official MCP Registry via `mcp-publisher publish` and verified live (`status: active`) at `https://registry.modelcontextprotocol.io/v0.1/servers?search=io.github.joelhagvall/maskera`.

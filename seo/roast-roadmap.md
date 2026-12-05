# SEO Open Items: maskera.dev

Shipped technical SEO invariants (internal link graph, reciprocal hreflang, speakable selectors, 36-page sitemap) are enforced by `apps/demo/test/seo.test.ts`, `worker.test.ts`, and `agentRoutes.test.ts`. See `seo/log.md` for completed work.

| # | Tier | Open item | Owner | Status |
|---|---|---|---|---|
| 1 | COMPOUNDING | Complete MCP directory listings: open `punkpeye/awesome-mcp-servers` PR once Glama approves `maskera-mcp`. (`io.github.joelhagvall/maskera` is live in Official MCP Registry; `mcp.so` is $39 paid-only; Smithery shut down proxy/CLI Oct 31, 2026; `modelcontextprotocol/servers` rejects third-party PRs.) | agent + founder | waiting on Glama |
| 2 | COMPOUNDING | Build referring domains and third-party authority: publish benchmark writeups on Dev.to / GitHub / LinkedIn (`seo/social/`). | founder | in progress |

## Low-priority note

- `apps/demo/src/meta.ts` caps `MAX_TITLE_LENGTH` at 50 chars; consider raising to 58-60 only when new comparison/guide pages need room for exact-match keywords.

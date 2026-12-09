// Locale-aware route table with no imports, so the Worker and the React app
// share one list of pages without pulling React or i18n JSON into the edge bundle.

export type Locale = "sv" | "en"

export type View = "demo" | "services" | "docs" | "accuracy" | "security" | "vsPresidio" | "privacy"

export const SITE_ORIGIN = "https://maskera.dev"

export const pathsByLocale: Record<Locale, Record<View, string>> = {
  sv: {
    demo: "/",
    services: "/tjanster",
    docs: "/docs",
    accuracy: "/traffsakerhet",
    security: "/sakerhet",
    vsPresidio: "/jamfor/presidio",
    privacy: "/integritetspolicy",
  },
  en: {
    demo: "/en",
    services: "/en/services",
    docs: "/en/docs",
    accuracy: "/en/accuracy",
    security: "/en/security",
    vsPresidio: "/en/vs-presidio",
    privacy: "/en/privacy-policy",
  },
}

/** Every HTML page the site serves, both locales, in sitemap order. */
export const PAGE_PATHS: readonly string[] = [
  ...Object.values(pathsByLocale.sv),
  ...Object.values(pathsByLocale.en),
]

/**
 * The Markdown sibling of a page: `/` -> `/index.md`, `/tjanster` ->
 * `/tjanster.md`, `/en` -> `/en.md`. scripts/prerender.mjs writes these
 * into dist/ and worker/index.ts rewrites `Accept: text/markdown` requests to
 * them; the files are also fetchable directly.
 */
export function markdownPathFor(pagePath: string): string {
  return pagePath === "/" ? "/index.md" : `${pagePath}.md`
}

/** Reverse map from a page's Markdown sibling back to its canonical HTML path. */
export const MARKDOWN_TO_PAGE: Readonly<Record<string, string>> = Object.fromEntries(
  PAGE_PATHS.map((page) => [markdownPathFor(page), page]),
)

/** Reciprocal hreflang partner for every HTML page path. */
export const ALTERNATE_LOCALE_PATH: Readonly<Record<string, { locale: Locale; path: string }>> =
  Object.fromEntries(
    (Object.keys(pathsByLocale.sv) as View[]).flatMap((view) => [
      [pathsByLocale.sv[view], { locale: "en" as const, path: pathsByLocale.en[view] }],
      [pathsByLocale.en[view], { locale: "sv" as const, path: pathsByLocale.sv[view] }],
    ]),
  )

/**
 * Permanent 308 redirects for locale-less aliases and retired sub-pages so
 * external links, bookmarks, and crawlers land on the right canonical section.
 */
export const ALIAS_REDIRECTS: Readonly<Record<string, string>> = {
  // Retired docs sub-pages (consolidated into /docs and /en/docs).
  "/docs/mcp": "/docs#mcp",
  "/docs/klienter": "/docs#klienter",
  "/docs/sdk": "/docs#sdk",
  "/docs/felsokning": "/docs#felsokning",
  "/en/docs/mcp": "/en/docs#mcp",
  "/en/docs/clients": "/en/docs#klienter",
  "/en/docs/sdk": "/en/docs#sdk",
  "/en/docs/troubleshooting": "/en/docs#felsokning",

  // Retired trust/info pages (consolidated into /sakerhet, /tjanster, /traffsakerhet).
  "/integritet": "/sakerhet#vad-maskeras",
  "/en/privacy": "/en/security#vad-maskeras",
  "/testdata": "/sakerhet#vad-maskeras",
  "/en/test-data": "/en/security#vad-maskeras",
  "/om": "/sakerhet#kontakt",
  "/en/about": "/en/security#kontakt",
  "/fragor": "/sakerhet#dpo",
  "/en/faq": "/en/security#dpo",
  "/branscher": "/tjanster",
  "/en/industries": "/en/services",
  "/jamfor/avidentifiera": "/traffsakerhet",
  "/en/vs-avidentifiera": "/en/accuracy",
  "/guider/chatgpt-gdpr": "/sakerhet#dpo",
  "/en/guides/chatgpt-gdpr": "/en/security#dpo",

  // Locale-less convenience aliases.
  "/developers": "/en/docs",
  "/utvecklare": "/docs",
  "/en/developers": "/en/docs",
  "/guider": "/docs#klienter",
  "/en/guides": "/en/docs#klienter",
  "/about": "/en/security#kontakt",
  "/contact": "/en/security#kontakt",
  "/kontakt": "/sakerhet#kontakt",
  "/en/contact": "/en/security#kontakt",
  "/privacy": "/en/privacy-policy",
  "/gdpr": "/sakerhet#dpo",
  "/en/gdpr": "/en/security#dpo",
  "/pub-avtal": "/sakerhet#dpo",
  "/dpa": "/en/security#dpo",
  "/tillagg": "/tjanster",
  "/chrome": "/tjanster#tillagg",
  "/extension": "/en/services",
  "/en/extension": "/en/services",
  "/pricing": "/en/services#jamfor",
  "/en/pricing": "/en/services#jamfor",
  "/priser": "/tjanster#jamfor",
  "/pris": "/tjanster#jamfor",
  "/bransch": "/tjanster",
  "/benchmark": "/traffsakerhet",
  "/benchmarks": "/en/accuracy",
  "/en/benchmarks": "/en/accuracy",
  "/dokumentation": "/docs",
  "/security": "/en/security",
  "/faq": "/en/security#dpo",
  "/mcp": "/en/docs#mcp",
  "/en/mcp": "/en/docs#mcp",
  "/cli": "/en/docs#mcp",
  "/sdk": "/en/docs#sdk",
  "/en/sdk": "/en/docs#sdk",
}

/** External redirects (308) for portal paths visitors type on the apex domain. */
export const EXTERNAL_REDIRECTS: Readonly<Record<string, string>> = {
  "/login": "https://app.maskera.dev/login",
  "/en/login": "https://app.maskera.dev/en/login",
}

/** Machine-readable files served from the site root (public/ or build output). */
export const WELL_KNOWN_FILES: readonly string[] = [
  "/llms.txt",
  "/llms-full.txt",
  "/llms-full-sv.txt",
  "/setup-prompt.md",
  "/sitemap.xml",
  "/robots.txt",
  "/.well-known/security.txt",
  "/.well-known/agent-skills/index.json",
  "/.well-known/agent-skills/maskera/SKILL.md",
  "/.well-known/mcp/server-card.json",
  "/benchmark-release.json",
  "/benchmark-release.schema.json",
  "/whitepaper.pdf",
]

// Locale-aware route table with no imports, so the Vercel routing middleware
// (middleware.ts, bundled for the edge runtime) and the React app can share
// one list of pages without pulling React or the i18n JSON into the edge
// bundle. meta.ts re-exports what the app needs.

export type Locale = "sv" | "en"

export type View =
  | "demo"
  | "docs"
  | "docsMcp"
  | "docsClients"
  | "docsSdk"
  | "docsTroubleshooting"
  | "transparency"
  | "testdata"
  | "privacy"
  | "services"
  | "accuracy"
  | "security"
  | "about"
  | "faq"
  | "industries"
  | "vsPresidio"
  | "vsAvidentifiera"
  | "guideChatgptGdpr"

export const SITE_ORIGIN = "https://maskera.dev"

export const pathsByLocale: Record<Locale, Record<View, string>> = {
  sv: {
    demo: "/",
    docs: "/docs",
    docsMcp: "/docs/mcp",
    docsClients: "/docs/klienter",
    docsSdk: "/docs/sdk",
    docsTroubleshooting: "/docs/felsokning",
    transparency: "/integritet",
    testdata: "/testdata",
    privacy: "/integritetspolicy",
    services: "/tjanster",
    accuracy: "/traffsakerhet",
    security: "/sakerhet",
    about: "/om",
    faq: "/fragor",
    industries: "/branscher",
    vsPresidio: "/jamfor/presidio",
    vsAvidentifiera: "/jamfor/avidentifiera",
    guideChatgptGdpr: "/guider/chatgpt-gdpr",
  },
  en: {
    demo: "/en",
    docs: "/en/docs",
    docsMcp: "/en/docs/mcp",
    docsClients: "/en/docs/clients",
    docsSdk: "/en/docs/sdk",
    docsTroubleshooting: "/en/docs/troubleshooting",
    transparency: "/en/privacy",
    testdata: "/en/test-data",
    privacy: "/en/privacy-policy",
    services: "/en/services",
    accuracy: "/en/accuracy",
    security: "/en/security",
    about: "/en/about",
    faq: "/en/faq",
    industries: "/en/industries",
    vsPresidio: "/en/vs-presidio",
    vsAvidentifiera: "/en/vs-avidentifiera",
    guideChatgptGdpr: "/en/guides/chatgpt-gdpr",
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
 * into dist/ and middleware.ts rewrites `Accept: text/markdown` requests to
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
 * Locale-less aliases that redirect (308) to a real page. Agents, visitors
 * and auditors probe these conventional paths; keeping them here lets the
 * Worker answer with a single permanent redirect and tests keep them valid.
 */
export const ALIAS_REDIRECTS: Readonly<Record<string, string>> = {
  "/developers": "/en/docs",
  // Former pages, merged into the docs on 2026-11-28; old links keep working.
  "/utvecklare": "/docs",
  "/en/developers": "/en/docs",
  "/guider": "/docs/klienter",
  "/en/guides": "/en/docs/clients",
  "/about": "/en/about",
  "/contact": "/en/about#kontakt",
  "/kontakt": "/om#kontakt",
  "/en/contact": "/en/about#kontakt",
  "/privacy": "/en/privacy-policy",
  "/gdpr": "/integritet",
  "/en/gdpr": "/en/privacy",
  "/pub-avtal": "/fragor",
  "/dpa": "/en/faq",
  "/tillagg": "/tjanster",
  "/chrome": "/tjanster#tillagg",
  "/firefox": "/tjanster#tillagg",
  "/extension": "/en/services",
  "/en/extension": "/en/services",
  "/pricing": "/en/services#jamfor",
  "/en/pricing": "/en/services#jamfor",
  "/priser": "/tjanster#jamfor",
  "/pris": "/tjanster#jamfor",
  "/bransch": "/branscher",
  "/benchmark": "/traffsakerhet",
  "/benchmarks": "/en/accuracy",
  "/en/benchmarks": "/en/accuracy",
  "/dokumentation": "/docs",
  "/security": "/en/security",
  "/faq": "/en/faq",
  "/mcp": "/en/docs/mcp",
  "/en/mcp": "/en/docs/mcp",
  "/cli": "/en/docs/mcp",
  "/sdk": "/en/docs/sdk",
  "/en/sdk": "/en/docs/sdk",
}

/** External redirects (308) for portal paths visitors type on the apex domain. */
export const EXTERNAL_REDIRECTS: Readonly<Record<string, string>> = {
  "/login": "https://app.maskera.dev/login",
  "/en/login": "https://app.maskera.dev/en/login",
}

/** Read-only public metadata JSON endpoints served under /api/v1/* from static build artifacts. */
export const PUBLIC_API_ASSETS: Readonly<Record<string, string>> = {
  "/api/v1/benchmarks": "/benchmark-release.json",
  "/api/v1/mcp-card": "/.well-known/mcp/server-card.json",
  "/api/v1/skills": "/.well-known/agent-skills/index.json",
}

/** Machine-readable files served from the site root (public/ or build output). */
export const WELL_KNOWN_FILES: readonly string[] = [
  "/llms.txt",
  "/llms-full.txt",
  "/llms-full-sv.txt",
  "/setup-prompt.md",
  "/sitemap.xml",
  "/robots.txt",
  "/openapi.json",
  "/.well-known/api-catalog",
  "/.well-known/security.txt",
  "/.well-known/agent-skills/index.json",
  "/.well-known/agent-skills/maskera/SKILL.md",
  "/.well-known/mcp/server-card.json",
  "/benchmark-release.json",
  "/benchmark-release.schema.json",
  "/whitepaper.pdf",
]

// Bodies for the responses the routing middleware generates itself: the
// negotiated 404 (Markdown for agents, JSON for API-style clients, HTML for
// browsers) and the 406 when an Accept header rules out every representation.
// Dependency-free: bundled into the edge middleware.

import { SITE_ORIGIN } from "./paths"

const LINKS = {
  llms: `${SITE_ORIGIN}/llms.txt`,
  llmsFull: `${SITE_ORIGIN}/llms-full.txt`,
  llmsFullSv: `${SITE_ORIGIN}/llms-full-sv.txt`,
  setupPrompt: `${SITE_ORIGIN}/setup-prompt.md`,
  openapi: `${SITE_ORIGIN}/openapi.json`,
  apiCatalog: `${SITE_ORIGIN}/.well-known/api-catalog`,
  agentSkills: `${SITE_ORIGIN}/.well-known/agent-skills/index.json`,
  mcpServerCard: `${SITE_ORIGIN}/.well-known/mcp/server-card.json`,
  sitemap: `${SITE_ORIGIN}/sitemap.xml`,
  docs: `${SITE_ORIGIN}/en/docs`,
  docsMarkdown: `${SITE_ORIGIN}/en/docs.md`,
  extension: `${SITE_ORIGIN}/en/services`,
  about: `${SITE_ORIGIN}/en/about`,
  source: "https://github.com/joelhagvall/maskera",
} as const

const NO_API_HINT =
  "maskera.dev hosts no HTTP masking API: masking runs locally in your browser, with the Maskera browser extension for Firefox (Chrome and Edge via unpacked ZIP, returning soon to the store), in front of AI agents via @maskera/mcp, or in your own Node.js process via the npm packages (maskera, @maskera/core)."

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
}

/** Keeps a requested path safe to echo: printable, bounded, no markup. */
function displayPath(pathname: string): string {
  let decoded = pathname
  try {
    decoded = decodeURIComponent(pathname)
  } catch {
    // Malformed percent-encoding: show the raw path.
  }
  const clean = decoded.replace(/[^\x20-\x7e]/g, "").replace(/[`<>"]/g, "")
  return clean.length > 120 ? `${clean.slice(0, 117)}...` : clean
}

export function notFoundMarkdown(pathname: string): string {
  const path = displayPath(pathname)
  return `# 404: nothing at ${path} on maskera.dev

maskera.dev is the public site for Maskera: Swedish-first, on-device masking of personal data before text reaches AI (a browser extension for AI chats, a local proxy and MCP server for AI agents, and open-source npm packages).

${NO_API_HINT}

Where to look next:

- Start here: ${LINKS.llms} (what Maskera is, when to use it, how to call it)
- Full single-file corpus for LLMs: ${LINKS.llmsFull} (Swedish: ${LINKS.llmsFullSv})
- Agent setup prompt: ${LINKS.setupPrompt}
- Agent skills discovery index: ${LINKS.agentSkills}
- MCP server discovery card: ${LINKS.mcpServerCard}
- Sitemap: ${LINKS.sitemap}
- Browser extension: ${LINKS.extension}
- Documentation: ${LINKS.docs} (Swedish: ${SITE_ORIGIN}/docs), Markdown: ${LINKS.docsMarkdown}
- About and contact: ${LINKS.about}
- Source code: ${LINKS.source}

Every page is also served as Markdown: send \`Accept: text/markdown\` or append \`.md\` to the path (for example \`/index.md\` or \`/en/docs.md\`).
`
}

export function notFoundJson(pathname: string): string {
  return `${JSON.stringify(
    {
      error: {
        code: "not_found",
        status: 404,
        message: `No resource at ${displayPath(pathname)} on maskera.dev.`,
        hint: NO_API_HINT,
        links: LINKS,
      },
    },
    null,
    2,
  )}\n`
}

export function notAcceptableJson(pathname: string, available: readonly string[]): string {
  return `${JSON.stringify(
    {
      error: {
        code: "not_acceptable",
        status: 406,
        message: `${displayPath(pathname)} is available as ${available.join(" or ")}; the Accept header ruled both out.`,
        hint: "Send Accept: text/markdown for the Markdown rendering or Accept: text/html for the page. See /llms.txt for machine-readable entry points.",
        available,
        links: LINKS,
      },
    },
    null,
    2,
  )}\n`
}

export function badRequestJson(pathname: string, detail: string, hint: string): string {
  return `${JSON.stringify(
    {
      error: {
        code: "invalid_parameter",
        status: 400,
        message: `Invalid request for ${displayPath(pathname)}: ${detail}`,
        hint,
        links: LINKS,
      },
    },
    null,
    2,
  )}\n`
}

export function methodNotAllowedJson(pathname: string, allow: string): string {
  return `${JSON.stringify(
    {
      error: {
        code: "method_not_allowed",
        status: 405,
        message: `Method not allowed for ${displayPath(pathname)}. Allowed methods: ${allow}.`,
        hint: `Retry with ${allow}. Public metadata endpoints are read-only; see ${LINKS.openapi}.`,
        links: LINKS,
      },
    },
    null,
    2,
  )}\n`
}

type Strings = {
  lang: string
  title: string
  home: string
  docs: string
  about: string
  llms: string
}

const STRINGS: Record<"sv" | "en", Strings> = {
  sv: {
    lang: "sv",
    title: "Sidan finns inte",
    home: "Till startsidan",
    docs: "Dokumentation",
    about: "Om Maskera och kontakt",
    llms: "Maskinläsbar översikt (llms.txt)",
  },
  en: {
    lang: "en",
    title: "Page not found",
    home: "Go to the start page",
    docs: "Documentation",
    about: "About Maskera and contact",
    llms: "Machine-readable overview (llms.txt)",
  },
}

export function notFoundHtml(pathname: string): string {
  const english = pathname === "/en" || pathname.startsWith("/en/")
  const t = english ? STRINGS.en : STRINGS.sv
  const home = english ? "/en" : "/"
  const docs = english ? "/en/docs" : "/docs"
  const about = english ? "/en/about" : "/om"
  const path = escapeHtml(displayPath(pathname))
  // Same tokens and font as the app's styles.css so the page reads as part of
  // the site; /theme-init.js applies the stored theme before first paint.
  return `<!doctype html>
<html lang="${t.lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>404 · Maskera</title>
<script src="/theme-init.js"></script>
<style>
@font-face{font-family:"Geist";font-style:normal;font-weight:100 900;font-display:optional;src:url("/fonts/geist-latin.woff2") format("woff2")}
:root{color-scheme:light;--bg:#ffffff;--fg:#000000;--muted:#666666;--border:#eaeaea}
html[data-theme="dark"]{color-scheme:dark;--bg:#0a0a0a;--fg:#ededed;--muted:#a1a1a1;--border:#262626}
html,body{margin:0;background:var(--bg);color:var(--fg);font-family:"Geist",-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;-webkit-font-smoothing:antialiased}
main{max-width:640px;margin:0 auto;padding:72px 24px 96px}
h1{font-size:32px;line-height:1.15;letter-spacing:-.03em;margin:0 0 16px}
p{font-size:16px;line-height:1.6;color:var(--muted);margin:0 0 12px}
code{font-family:"Geist Mono",ui-monospace,Menlo,monospace;font-size:14px}
ul{list-style:none;padding:0;margin:28px 0 0;border-top:1px solid var(--border)}
li{border-bottom:1px solid var(--border)}
a{display:block;padding:14px 0;color:var(--fg);text-decoration:none}
a:hover{text-decoration:underline}
</style>
</head>
<body>
<main>
<h1>404 · ${t.title}</h1>
<p><code>${path}</code></p>
<ul>
<li><a href="${home}">${t.home}</a></li>
<li><a href="${docs}">${t.docs}</a></li>
<li><a href="${about}">${t.about}</a></li>
<li><a href="/llms.txt">${t.llms}</a></li>
</ul>
</main>
</body>
</html>
`
}

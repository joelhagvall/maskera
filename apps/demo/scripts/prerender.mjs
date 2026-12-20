// Post-build prerender: injects each route's rendered App markup into its
// dist HTML shell and inlines the CSS bundle, so pages paint from the served
// HTML alone (Lighthouse FCP/LCP) instead of waiting for the JS bundle and a
// render-blocking stylesheet request. main.tsx hydrates the markup on load.
//
// Run after both builds:
//   vite build && vite build --ssr src/entry-server.tsx --outDir dist-ssr
//   node scripts/prerender.mjs

import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import {
  buildAgentSkillsIndex,
  buildApiCatalog,
  buildLlmsFullDocument,
  buildLlmsFullSvHeader,
  buildMcpServerCard,
  buildOpenApiSpec,
  htmlToMarkdownPair,
} from "./html-to-markdown.mjs"

const root = fileURLToPath(new URL("..", import.meta.url))
const dist = join(root, "dist")

const { heroPreviewSizes, heroPreviewSrcSet, renderRoute, routeInfo } = await import(
  pathToFileURL(join(root, "dist-ssr", "entry-server.js")).href
)

function* htmlFiles(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) yield* htmlFiles(path)
    else if (name === "index.html") yield path
  }
}

const STYLESHEET_LINK = /<link rel="stylesheet"[^>]*href="(\/assets\/[^"]+\.css)"[^>]*>\s*/g
const MODULE_PRELOAD = /<link rel="modulepreload"[^>]*>\s*/g
const THEME_INIT_TAG = '<script src="/theme-init.js"></script>'
const MODULE_SCRIPT = /<script type="module" crossorigin src="(\/assets\/[^"]+\.js)"><\/script>/g
const HOISTED_IMAGE_PRELOAD = /<link rel="preload" as="image"[^>]*\/?>/g
const EMPTY_ROOT = '<div id="root"></div>'

// Inlined into every page below, removing the last render-blocking request.
// script-src 'self' alone would block it, so vercel.json carries the
// content's sha256; scripts/check-theme-hash.mjs keeps that hash honest.
const themeInit = readFileSync(join(root, "public", "theme-init.js"), "utf8")
// Replaces Vite's <script type="module"> so the bundle starts after the first
// painted frame; same static-content/static-hash arrangement as theme-init.
const mainLoader = readFileSync(join(root, "public", "main-loader.js"), "utf8")
// Prerenders internal links on hover in Chromium browsers for instant cold
// navigations; hash-verified in vercel.json by scripts/check-theme-hash.mjs.
const speculationRules = readFileSync(join(root, "public", "speculation-rules.json"), "utf8")

const LLMS_VIEW_ORDER = [
  "demo",
  "services",
  "docs",
  "docsMcp",
  "docsClients",
  "docsSdk",
  "docsTroubleshooting",
  "accuracy",
  "vsPresidio",
  "vsAvidentifiera",
  "guideChatgptGdpr",
  "security",
  "industries",
  "faq",
  "transparency",
  "testdata",
  "privacy",
  "about",
]

const llmsPagesByLocale = { en: new Map(), sv: new Map() }
const cssCache = new Map()

let count = 0
for (const file of htmlFiles(dist)) {
  // dist/tjanster/index.html -> /tjanster, dist/index.html -> /
  const dir = relative(dist, dirname(file)).replaceAll("\\", "/")
  const pathname = dir ? `/${dir}` : "/"

  let html = readFileSync(file, "utf8")

  if (!html.includes(THEME_INIT_TAG)) throw new Error(`no theme-init tag in ${file}`)
  html = html.replace(THEME_INIT_TAG, () => `<script>${themeInit}</script>`)

  // Inline every built stylesheet: CSP allows style-src 'unsafe-inline', and
  // the bundle uses absolute /fonts/... URLs, so depth-relative pages are safe.
  const styles = []
  html = html.replace(STYLESHEET_LINK, (_tag, href) => {
    let css = cssCache.get(href)
    if (css === undefined) {
      css = readFileSync(join(dist, href), "utf8")
      cssCache.set(href, css)
    }
    styles.push(css)
    return ""
  })
  if (styles.length === 0) throw new Error(`no stylesheet link found in ${file}`)
  const heroPreload =
    pathname === "/" || pathname === "/en"
      ? `\n    <link rel="preload" as="image" imagesrcset="${heroPreviewSrcSet}" imagesizes="${heroPreviewSizes}" fetchpriority="high" />`
      : ""
  html = html.replace(
    "</head>",
    () =>
      `${heroPreload}\n    <script type="speculationrules">${speculationRules}</script>\n    <style>${styles.join("\n")}</style>\n  </head>`,
  )

  html = html.replace(MODULE_PRELOAD, "")
  let moduleCount = 0
  html = html.replace(MODULE_SCRIPT, (_tag, src) => {
    moduleCount += 1
    return `<script data-src="${src}">${mainLoader}</script>`
  })
  if (moduleCount === 0) throw new Error(`no module script in ${file}`)
  if (/<script\b[^>]*type="module"[^>]*src=/i.test(html)) {
    throw new Error(`unreplaced module script left in ${file}`)
  }

  if (!html.includes(EMPTY_ROOT)) throw new Error(`no empty #root in ${file}`)
  // Strip React 19's automatically hoisted image preloads so we never preload
  // duplicate hero URLs or the mobile-hidden extension popup on phones.
  const markup = renderRoute(pathname).replace(HOISTED_IMAGE_PRELOAD, "")
  html = html.replace(EMPTY_ROOT, () => `<div id="root">${markup}</div>`)

  writeFileSync(file, html)

  // The page's text/markdown representation, next to it in dist/ (/ ->
  // /index.md, /tjanster -> /tjanster.md). worker/index.ts rewrites
  // Accept: text/markdown requests here; the file is also fetchable directly.
  const info = routeInfo(pathname)
  const { full: markdown, withoutFooter } = htmlToMarkdownPair(markup, info)
  if (markdown.length < 500) throw new Error(`markdown for ${pathname} is implausibly short`)
  writeFileSync(join(dist, pathname === "/" ? "index.md" : `${pathname.slice(1)}.md`), markdown)

  llmsPagesByLocale[info.lang].set(info.view, {
    url: info.url,
    markdown: withoutFooter,
  })
  count += 1
}

const llmsOverview = readFileSync(join(root, "public", "llms.txt"), "utf8")
const enPages = LLMS_VIEW_ORDER.map((view) => llmsPagesByLocale.en.get(view)).filter(Boolean)
const svPages = LLMS_VIEW_ORDER.map((view) => llmsPagesByLocale.sv.get(view)).filter(Boolean)
if (enPages.length !== LLMS_VIEW_ORDER.length || svPages.length !== LLMS_VIEW_ORDER.length) {
  throw new Error(
    `llms-full missing pages: en=${enPages.length}/${LLMS_VIEW_ORDER.length}, sv=${svPages.length}/${LLMS_VIEW_ORDER.length}`,
  )
}
const llmsFullEn = buildLlmsFullDocument(llmsOverview, enPages)
const productContract = JSON.parse(
  readFileSync(join(root, "..", "..", "docs", "product-contract.json"), "utf8"),
)
const benchmarkRelease = JSON.parse(
  readFileSync(join(root, "..", "..", "docs", "benchmark-release.json"), "utf8"),
)
const independentBench = JSON.parse(
  readFileSync(
    join(root, "..", "..", "docs", `benchmark-independent-${benchmarkRelease.release}.json`),
    "utf8",
  ),
)
const llmsFullSvHeader = buildLlmsFullSvHeader(productContract, benchmarkRelease, independentBench)
const llmsFullSv = buildLlmsFullDocument(llmsFullSvHeader, svPages)
writeFileSync(join(dist, "llms-full.txt"), llmsFullEn)
writeFileSync(join(dist, "llms-full-sv.txt"), llmsFullSv)

const skillSource = readFileSync(join(root, "..", "..", "skills", "maskera", "SKILL.md"), "utf8")
const agentSkillsIndex = buildAgentSkillsIndex(skillSource)
const skillOutDir = join(dist, ".well-known", "agent-skills", "maskera")
mkdirSync(skillOutDir, { recursive: true })
writeFileSync(join(skillOutDir, "SKILL.md"), skillSource, "utf8")
writeFileSync(
  join(dist, ".well-known", "agent-skills", "index.json"),
  `${JSON.stringify(agentSkillsIndex, null, 2)}\n`,
  "utf8",
)

const mcpServerSource = readFileSync(
  join(root, "..", "..", "packages", "mcp", "src", "server.ts"),
  "utf8",
)
const mcpServerCard = buildMcpServerCard(mcpServerSource, productContract)
const mcpWellKnownDir = join(dist, ".well-known", "mcp")
mkdirSync(mcpWellKnownDir, { recursive: true })
writeFileSync(
  join(mcpWellKnownDir, "server-card.json"),
  `${JSON.stringify(mcpServerCard, null, 2)}\n`,
  "utf8",
)

const openApiSpec = buildOpenApiSpec(productContract)
writeFileSync(join(dist, "openapi.json"), `${JSON.stringify(openApiSpec, null, 2)}\n`, "utf8")

const apiCatalog = buildApiCatalog()
const wellKnownDir = join(dist, ".well-known")
mkdirSync(wellKnownDir, { recursive: true })
writeFileSync(join(wellKnownDir, "api-catalog"), `${JSON.stringify(apiCatalog, null, 2)}\n`, "utf8")

console.log(
  `prerendered ${count} pages (html + markdown) + llms-full.txt (${llmsFullEn.length} bytes) + llms-full-sv.txt (${llmsFullSv.length} bytes) + agent-skills index + mcp server-card + openapi.json + api-catalog`,
)

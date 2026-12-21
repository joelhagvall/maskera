import modelMeta from "./model-meta.json" with { type: "json" }

/**
 * Single source of truth for HTTP security headers, cache lifetimes and MIME
 * overrides on maskera.dev. Consumed by the Cloudflare Worker (worker/index.ts),
 * the generated dist/_headers file for Asset Worker routes (/assets, /fonts,
 * /hero) and the build/CSP verification scripts.
 */
export const CONTENT_SECURITY_POLICY =
  "default-src 'self'; script-src 'self' 'wasm-unsafe-eval' 'sha256-+40iGCJ6tmm+dKx80qSAZsvjCY2absbLOaVHzb78xCQ=' 'sha256-ymE3ZCGDVrbbhyCDMiwfLydzkE8CCwD0R/rhUmPLj1M=' 'sha256-yyCqF6aaJepcfXRKcqDIVwNN/lTfgRIADF27vckRm44='; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; form-action 'none'; frame-ancestors 'none'; upgrade-insecure-requests"

export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "Content-Security-Policy": CONTENT_SECURITY_POLICY,
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Referrer-Policy": "no-referrer",
  "Strict-Transport-Security": "max-age=63072000; includeSubDomains; preload",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), clipboard-write=(self)",
}

export const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable"
export const ORT_CACHE_CONTROL = "public, max-age=86400"
export const PAGE_CACHE_CONTROL = "public, max-age=0, must-revalidate"
export const CONTENT_SIGNAL_VALUE = "search=yes, ai-input=yes, ai-train=yes"
export const MODEL_PATH_PREFIX = `/models/${modelMeta.directory}/`

const CONTENT_SIGNAL_EXACT_PATHS: ReadonlySet<string> = new Set([
  "/llms.txt",
  "/llms-full.txt",
  "/llms-full-sv.txt",
  "/whitepaper.pdf",
  "/benchmark-release.json",
  "/benchmark-release.schema.json",
  "/openapi.json",
])

const NOINDEX_STATIC_PATHS: ReadonlySet<string> = new Set([
  "/sitemap.xml",
  "/indexnow-key.txt",
  "/speculation-rules.json",
  "/manifest.webmanifest",
  "/manifest-en.webmanifest",
])

const GOOGLEBOT_NOINDEX_PATHS: ReadonlySet<string> = new Set([
  "/llms.txt",
  "/llms-full.txt",
  "/llms-full-sv.txt",
  "/benchmark-release.json",
  "/benchmark-release.schema.json",
  "/openapi.json",
])

/**
 * Keeps protocol, machine-discovery and direct `.md` sibling files out of
 * Google Web Search without blocking AI crawlers (which honor `Content-Signal`
 * and ignore `googlebot:`). Direct `.md` URLs must remain crawlable in
 * `robots.txt` so Googlebot observes `googlebot: noindex` and drops any
 * previously indexed `.md` URLs; negotiated `Accept: text/markdown` responses
 * on canonical page URLs bypass this function and omit `noindex`.
 */
export function robotsTagForStaticPath(pathname: string): string | null {
  if (NOINDEX_STATIC_PATHS.has(pathname)) return "noindex"
  if (
    pathname.endsWith(".md") ||
    pathname.startsWith("/.well-known/") ||
    GOOGLEBOT_NOINDEX_PATHS.has(pathname)
  ) {
    return "googlebot: noindex"
  }
  return null
}

function isContentSignalPath(pathname: string): boolean {
  return (
    pathname.endsWith(".md") ||
    pathname.startsWith("/.well-known/") ||
    CONTENT_SIGNAL_EXACT_PATHS.has(pathname)
  )
}

const IMMUTABLE_PREFIXES: readonly string[] = ["/assets/", "/fonts/", "/hero/", MODEL_PATH_PREFIX]

/**
 * Public diagrams, OpenGraph cards and site icons intentionally embedded from
 * external origins (Hugging Face model card, npm README, social link previews).
 * Everything else keeps `Cross-Origin-Resource-Policy: same-origin`.
 */
const CROSS_ORIGIN_EMBED_FILES: readonly string[] = [
  "/layers.svg",
  "/layers-dark.svg",
  "/layers-sv.svg",
  "/layers-sv-dark.svg",
  "/og.png",
  "/og-en.png",
  "/favicon.svg",
  "/favicon.ico",
  "/favicon-96.png",
  "/apple-touch-icon.png",
  "/icon-192.png",
  "/icon-512.png",
  "/icon-maskable-512.png",
]
const CROSS_ORIGIN_EMBED_PATH_SET: ReadonlySet<string> = new Set(CROSS_ORIGIN_EMBED_FILES)
const CROSS_ORIGIN_EMBED_PREFIXES: readonly string[] = ["/og/"]

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  ".onnx": "application/octet-stream",
  ".wasm": "application/wasm",
  ".mjs": "text/javascript; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".gz": "application/gzip",
}

function isImmutablePath(pathname: string): boolean {
  return IMMUTABLE_PREFIXES.some((prefix) => pathname.startsWith(prefix))
}

export function isCrossOriginEmbedPath(pathname: string): boolean {
  return (
    CROSS_ORIGIN_EMBED_PATH_SET.has(pathname) ||
    CROSS_ORIGIN_EMBED_PREFIXES.some((prefix) => pathname.startsWith(prefix))
  )
}

function resourcePolicyForPath(pathname: string): "same-origin" | "cross-origin" {
  return isCrossOriginEmbedPath(pathname) ? "cross-origin" : "same-origin"
}

export function cacheControlForPath(pathname: string): string | null {
  if (isImmutablePath(pathname)) return IMMUTABLE_CACHE_CONTROL
  if (pathname.startsWith("/ort/") || pathname.startsWith("/ocr/")) return ORT_CACHE_CONTROL
  return null
}

export function contentTypeForPath(pathname: string): string | null {
  if (pathname === "/.well-known/api-catalog") {
    return "application/linkset+json; charset=utf-8"
  }
  const dot = pathname.lastIndexOf(".")
  if (dot < 0) return null
  const ext = pathname.slice(dot).toLowerCase()
  return MIME_BY_EXTENSION[ext] ?? null
}

const SECURITY_HEADER_ENTRIES: ReadonlyArray<readonly [string, string]> =
  Object.entries(SECURITY_HEADERS)

export function applySecurityHeaders(headers: Headers): void {
  for (let i = 0; i < SECURITY_HEADER_ENTRIES.length; i++) {
    const entry = SECURITY_HEADER_ENTRIES[i] as readonly [string, string]
    headers.set(entry[0], entry[1])
  }
}

export function applyStaticHeaders(pathname: string, headers: Headers): void {
  applySecurityHeaders(headers)
  headers.set("Cross-Origin-Resource-Policy", resourcePolicyForPath(pathname))
  if (isContentSignalPath(pathname)) {
    headers.set("Content-Signal", CONTENT_SIGNAL_VALUE)
  }
  const robotsTag = robotsTagForStaticPath(pathname)
  if (robotsTag) {
    headers.set("X-Robots-Tag", robotsTag)
  }
  const cacheControl = cacheControlForPath(pathname)
  if (cacheControl) headers.set("Cache-Control", cacheControl)
  if (
    pathname === "/.well-known/api-catalog" ||
    pathname.endsWith(".webmanifest") ||
    pathname.endsWith(".md") ||
    pathname.endsWith(".mjs") ||
    pathname.endsWith(".txt") ||
    pathname.endsWith(".xml") ||
    pathname.endsWith(".json")
  ) {
    const contentType = contentTypeForPath(pathname)
    if (contentType) headers.set("Content-Type", contentType)
  }
}

/**
 * Generates Cloudflare Workers Static Assets `_headers` for routes served
 * directly by the Asset Worker (`/assets/*`, `/fonts/*`, `/hero/*`), keeping
 * them byte-synchronized with `SECURITY_HEADERS` and `IMMUTABLE_CACHE_CONTROL`.
 */
export function renderCloudflareHeadersFile(): string {
  const crossOriginRules = [
    ...CROSS_ORIGIN_EMBED_FILES,
    ...CROSS_ORIGIN_EMBED_PREFIXES.map((prefix) => `${prefix}*`),
  ].flatMap((pattern) => [
    pattern,
    "  ! Cross-Origin-Resource-Policy",
    "  Cross-Origin-Resource-Policy: cross-origin",
    "",
  ])

  const lines: string[] = [
    "# Generated from apps/demo/src/site-headers.ts: do not edit by hand.",
    "/*",
    ...Object.entries(SECURITY_HEADERS).map(([key, value]) => `  ${key}: ${value}`),
    "",
    ...crossOriginRules,
    "/assets/*",
    `  Cache-Control: ${IMMUTABLE_CACHE_CONTROL}`,
    "",
    "/fonts/*",
    `  Cache-Control: ${IMMUTABLE_CACHE_CONTROL}`,
    "",
    "/hero/*",
    `  Cache-Control: ${IMMUTABLE_CACHE_CONTROL}`,
    "",
    `${MODEL_PATH_PREFIX}*`,
    `  Cache-Control: ${IMMUTABLE_CACHE_CONTROL}`,
    "",
    "/*.webmanifest",
    "  Content-Type: application/manifest+json; charset=utf-8",
    "",
    "/*.md",
    "  Content-Type: text/markdown; charset=utf-8",
    "",
    "/*.txt",
    "  Content-Type: text/plain; charset=utf-8",
    "",
    "/.well-known/security.txt",
    "  Content-Type: text/plain; charset=utf-8",
    "",
  ]
  return lines.join("\n")
}

// Cloudflare Worker for maskera.dev.
//
// Owns:
// 1. Canonical host redirect (www.maskera.dev -> https://maskera.dev, 308).
// 2. R2-backed delivery of large binary assets ONLY (active model ONNX weights
//    and ONNX WASM binaries) via an explicit build-time allowlist, fronted by
//    Cloudflare Edge Cache with zero egress cost. Small model metadata and
//    executable /ort/*.mjs loaders stay in immutable Workers Static Assets.
// 3. Markdown content negotiation (Accept: text/markdown) on every page route,
//    serving the prerendered HTML or Markdown sibling from Workers Static
//    Assets with Vary: Accept and Link alternates.
// 4. Permanent 308 redirects for locale-less aliases (ALIAS_REDIRECTS).
// 5. Agent-friendly negotiated 404s (Markdown, JSON, HTML) and JSON 404s on
//    /api/*, plus 406 when Accept rules out all representations.
// 6. Uniform security headers (CSP, COOP/COEP, HSTS, etc.) on every response.

import {
  badRequestJson,
  methodNotAllowedJson,
  notAcceptableJson,
  notFoundHtml,
  notFoundJson,
  notFoundMarkdown,
} from "../src/agent-responses"
import modelMeta from "../src/model-meta.json"
import { selectMediaType } from "../src/negotiate"
import ortIntegrity from "../src/ort-integrity.json"
import {
  ALIAS_REDIRECTS,
  ALTERNATE_LOCALE_PATH,
  EXTERNAL_REDIRECTS,
  MARKDOWN_TO_PAGE,
  markdownPathFor,
  PAGE_PATHS,
  PUBLIC_API_ASSETS,
  SITE_ORIGIN,
} from "../src/paths"
import {
  applySecurityHeaders,
  applyStaticHeaders,
  CONTENT_SIGNAL_VALUE,
  cacheControlForPath,
  contentTypeForPath,
  PAGE_CACHE_CONTROL,
} from "../src/site-headers"

export interface R2ObjectLike {
  readonly size: number
  readonly httpEtag: string
  readonly body?: ReadableStream | null
  writeHttpMetadata?(headers: Headers): void
}

export interface R2BucketLike {
  get(key: string): Promise<R2ObjectLike | null>
  head(key: string): Promise<R2ObjectLike | null>
}

export interface FetcherLike {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>
}

export interface WorkerEnv {
  ASSETS: FetcherLike
  MODELS_BUCKET: R2BucketLike
}

export interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void
}

const PAGE_TYPES = ["text/html", "text/markdown"] as const
const NOT_FOUND_TYPES = ["text/markdown", "application/json", "text/html"] as const
const HAS_EXTENSION = /\.[A-Za-z0-9]+$/
const PAGE_PATH_SET = new Set(PAGE_PATHS)
const LLMS_TOKEN_PATHS = new Set(["/llms.txt", "/llms-full.txt", "/llms-full-sv.txt"])

function estimateMarkdownTokens(byteLength: number): string {
  return String(Math.max(1, Math.ceil(byteLength / 4)))
}

function isTokenCountedMarkdown(pathname: string): boolean {
  return pathname.endsWith(".md") || LLMS_TOKEN_PATHS.has(pathname)
}

function buildMarkdownLinkHeader(canonicalHtmlPath: string): string {
  // Google Search Central ignores rel="canonical" when extra attributes like
  // type="text/html" are attached, so keep the canonical relation bare.
  return `<${SITE_ORIGIN}${canonicalHtmlPath}>; rel="canonical", </llms.txt>; rel="describedby"; type="text/plain"`
}

function buildStaticMarkdownLinkHeader(canonicalHtmlPath: string): string {
  // Direct .md siblings send X-Robots-Tag: googlebot: noindex; link back to
  // the HTML page with rel="alternate" rather than pairing noindex with a
  // cross-URL rel="canonical".
  return `<${SITE_ORIGIN}${canonicalHtmlPath}>; rel="alternate"; type="text/html", </llms.txt>; rel="describedby"; type="text/plain"`
}

function buildPageLinkHeader(pathname: string, markdownPath: string): string {
  const links = [
    `<${SITE_ORIGIN}${pathname}>; rel="canonical"`,
    `<${markdownPath}>; rel="alternate"; type="text/markdown"`,
  ]
  const alt = ALTERNATE_LOCALE_PATH[pathname]
  if (alt) {
    const svPath = alt.locale === "sv" ? alt.path : pathname
    const enPath = alt.locale === "en" ? alt.path : pathname
    links.push(
      `<${SITE_ORIGIN}${svPath}>; rel="alternate"; hreflang="sv"`,
      `<${SITE_ORIGIN}${enPath}>; rel="alternate"; hreflang="en"`,
      `<${SITE_ORIGIN}${svPath}>; rel="alternate"; hreflang="x-default"`,
    )
  }
  links.push(
    `</llms.txt>; rel="describedby"; type="text/plain"`,
    `</sitemap.xml>; rel="sitemap"; type="application/xml"`,
  )
  if (pathname === "/" || pathname === "/en") {
    links.push(
      `</.well-known/api-catalog>; rel="api-catalog"; type="application/linkset+json"`,
      `</openapi.json>; rel="service-desc"; type="application/openapi+json"`,
      `</.well-known/agent-skills/index.json>; rel="https://agentskills.io/rel/index"; type="application/json"`,
      `</.well-known/mcp/server-card.json>; rel="describedby"; type="application/json"; title="MCP Server Card"`,
    )
  }
  return links.join(", ")
}

const MARKDOWN_LINK_HEADERS = new Map<string, string>()
const PAGE_LINK_HEADERS = new Map<string, string>()
for (const pagePath of PAGE_PATHS) {
  MARKDOWN_LINK_HEADERS.set(pagePath, buildMarkdownLinkHeader(pagePath))
  PAGE_LINK_HEADERS.set(pagePath, buildPageLinkHeader(pagePath, markdownPathFor(pagePath)))
}

function getMarkdownLinkHeader(canonicalHtmlPath: string): string {
  return MARKDOWN_LINK_HEADERS.get(canonicalHtmlPath) ?? buildMarkdownLinkHeader(canonicalHtmlPath)
}

function getPageLinkHeader(pathname: string, markdownPath: string): string {
  return PAGE_LINK_HEADERS.get(pathname) ?? buildPageLinkHeader(pathname, markdownPath)
}

async function respondWithMarkdownTokens(
  upstream: Response,
  method: string,
  headers: Headers,
): Promise<Response> {
  if (upstream.status === 304) {
    await cancelStream(upstream.body)
    return new Response(null, { status: 304, headers })
  }
  const rawLength = headers.get("content-length")
  const parsedLength = rawLength && /^\d+$/.test(rawLength) ? Number(rawLength) : null
  if (parsedLength !== null && parsedLength > 0) {
    headers.set("X-Markdown-Tokens", estimateMarkdownTokens(parsedLength))
    if (method === "HEAD") {
      await cancelStream(upstream.body)
      return new Response(null, { status: upstream.status, headers })
    }
    return new Response(upstream.body, { status: upstream.status, headers })
  }
  if (method === "HEAD") {
    await cancelStream(upstream.body)
    return new Response(null, { status: upstream.status, headers })
  }
  const bytes = new Uint8Array(await upstream.arrayBuffer())
  headers.set("X-Markdown-Tokens", estimateMarkdownTokens(bytes.byteLength))
  return new Response(bytes, { status: upstream.status, headers })
}

/**
 * Exact set of R2 object keys this deployment serves. Nonexistent probes and
 * stale keys fail closed before touching MODELS_BUCKET; executable /ort/*.mjs
 * loaders and small model JSON/vocab files are served from immutable ASSETS.
 */
export const ALLOWED_R2_KEYS: ReadonlySet<string> = new Set([
  `models/${modelMeta.directory}/onnx/model_q4.onnx`,
  ...Object.keys(ortIntegrity).map((name) => `ort/${name}`),
])

function hasUnsafePathSyntax(rawPathname: string): boolean {
  let current = rawPathname
  for (let pass = 0; pass < 3; pass += 1) {
    if (current.includes("\\") || current.includes("\0")) return true
    if (/%00|%2e%2e|%2f|%5c/i.test(current)) return true
    if (current.split("/").some((segment) => segment === "." || segment === "..")) return true
    if (!current.includes("%")) return false
    try {
      const next = decodeURIComponent(current)
      if (next === current) return false
      current = next
    } catch {
      return true
    }
  }
  return false
}

function normalizePathname(rawPathname: string): string {
  return rawPathname.replace(/\/{2,}/g, "/").replace(/\/+$/, "") || "/"
}

/**
 * Validates and maps an allowlisted `/models/.../onnx/model_q4.onnx` or
 * `/ort/*.wasm` pathname to its exact R2 object key. Returns null for any
 * traversal, unexpected character, non-R2 file (e.g. `.mjs`/`.json`), or
 * unallowlisted key.
 */
export function r2KeyForPathname(rawPathname: string): string | null {
  if (hasUnsafePathSyntax(rawPathname)) return null
  const normalized = normalizePathname(rawPathname)
  const key = normalized.slice(1)
  return ALLOWED_R2_KEYS.has(key) ? key : null
}

function responseBody(request: Request, text: string): string | null {
  return request.method === "HEAD" ? null : text
}

function notFound(request: Request, pathname: string, forceJson: boolean): Response {
  const accept = request.headers.get("accept")
  const type = forceJson
    ? "application/json"
    : (selectMediaType(accept, NOT_FOUND_TYPES) ?? "text/markdown")
  const headers = new Headers({
    "Content-Type": `${type}; charset=utf-8`,
    Vary: "Accept",
    "Cache-Control": "no-store",
    "X-Robots-Tag": "noindex",
  })
  applySecurityHeaders(headers)
  if (type === "application/json") {
    return new Response(responseBody(request, notFoundJson(pathname)), { status: 404, headers })
  }
  if (type === "text/html") {
    return new Response(responseBody(request, notFoundHtml(pathname)), { status: 404, headers })
  }
  return new Response(responseBody(request, notFoundMarkdown(pathname)), { status: 404, headers })
}

function methodNotAllowed(request?: Request, pathname?: string, jsonBody = false): Response {
  const headers = new Headers({
    Allow: "GET, HEAD",
    "Cache-Control": "no-store",
  })
  if (jsonBody) {
    headers.set("Content-Type", "application/json; charset=utf-8")
    headers.set("X-Robots-Tag", "noindex")
  }
  applySecurityHeaders(headers)
  const body =
    jsonBody && request && pathname
      ? responseBody(request, methodNotAllowedJson(pathname, "GET, HEAD"))
      : null
  return new Response(body, { status: 405, headers })
}

async function handlePublicApi(
  request: Request,
  url: URL,
  pathname: string,
  env: WorkerEnv,
): Promise<Response> {
  const assetPath = PUBLIC_API_ASSETS[pathname]
  if (!assetPath) {
    return notFound(request, pathname, true)
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    return methodNotAllowed(request, pathname, true)
  }
  if (pathname === "/api/v1/benchmarks") {
    const format = url.searchParams.get("format")
    if (format !== null && format !== "json") {
      const headers = new Headers({
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Robots-Tag": "noindex",
      })
      applySecurityHeaders(headers)
      return new Response(
        responseBody(
          request,
          badRequestJson(
            pathname,
            `unsupported format "${format}"`,
            "Omit format or pass format=json. See https://maskera.dev/openapi.json.",
          ),
        ),
        { status: 400, headers },
      )
    }
  }
  const upstream = await fetchStaticAsset(env, url, assetPath, request.method, request.headers)
  if (!upstream.ok && upstream.status !== 304) {
    await cancelStream(upstream.body)
    return notFound(request, pathname, true)
  }
  const headers = new Headers(upstream.headers)
  applySecurityHeaders(headers)
  headers.set("Content-Type", "application/json; charset=utf-8")
  headers.set("Content-Signal", CONTENT_SIGNAL_VALUE)
  headers.set("Cache-Control", "public, max-age=300")
  headers.set("X-Robots-Tag", "googlebot: noindex")
  headers.set("Link", `</openapi.json>; rel="service-desc"; type="application/openapi+json"`)
  if (request.method === "HEAD") {
    await cancelStream(upstream.body)
    return new Response(null, { status: upstream.status, headers })
  }
  return new Response(upstream.body, { status: upstream.status, headers })
}

function etagMatches(ifNoneMatch: string | null, httpEtag: string): boolean {
  if (!ifNoneMatch) return false
  const normalize = (tag: string) => tag.trim().replace(/^W\//i, "")
  const target = normalize(httpEtag)
  return ifNoneMatch
    .split(",")
    .map(normalize)
    .some((candidate) => candidate === "*" || candidate === target)
}

function getEdgeCache(): Cache | null {
  if (typeof caches === "undefined") return null
  const cacheStorage = caches as CacheStorage & { default?: Cache }
  return cacheStorage.default ?? null
}

function buildR2Headers(pathname: string, object: R2ObjectLike): Headers {
  const headers = new Headers()
  object.writeHttpMetadata?.(headers)
  const contentType = contentTypeForPath(pathname) ?? "application/octet-stream"
  headers.set("Content-Type", contentType)
  headers.set("Content-Length", String(object.size))
  headers.set("ETag", object.httpEtag)
  const cacheControl = cacheControlForPath(pathname)
  if (cacheControl) headers.set("Cache-Control", cacheControl)
  applySecurityHeaders(headers)
  return headers
}

async function cancelStream(stream: ReadableStream | null | undefined): Promise<void> {
  if (!stream) return
  try {
    await stream.cancel()
  } catch {
    // Already locked or closed.
  }
}

async function handleR2Asset(
  request: Request,
  url: URL,
  key: string,
  env: WorkerEnv,
  ctx?: ExecutionContextLike,
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") return methodNotAllowed()

  const pathname = `/${key}`
  const ifNoneMatch = request.headers.get("if-none-match")
  const cache = getEdgeCache()
  const cacheKey = new Request(`${url.origin}${pathname}`, { method: "GET" })

  if (cache) {
    const cached = await cache.match(cacheKey).catch(() => undefined)
    if (cached) {
      const headers = new Headers(cached.headers)
      applySecurityHeaders(headers)
      if (etagMatches(ifNoneMatch, headers.get("etag") ?? "")) {
        await cancelStream(cached.body)
        return new Response(null, { status: 304, headers })
      }
      if (request.method === "HEAD") {
        await cancelStream(cached.body)
        return new Response(null, { status: cached.status, headers })
      }
      return new Response(cached.body, {
        status: cached.status,
        headers,
      })
    }
  }

  // On a cold cache miss, use HEAD first for HEAD requests or conditional
  // If-None-Match probes so clients cannot open a 68 MB R2 body stream just
  // to receive 304.
  if (request.method === "HEAD" || ifNoneMatch) {
    const headObj = await env.MODELS_BUCKET.head(key)
    if (!headObj) return notFound(request, pathname, false)
    const headers = buildR2Headers(pathname, headObj)
    if (etagMatches(ifNoneMatch, headObj.httpEtag)) {
      return new Response(null, { status: 304, headers })
    }
    if (request.method === "HEAD") {
      return new Response(null, { status: 200, headers })
    }
  }

  const object = await env.MODELS_BUCKET.get(key)
  if (!object) return notFound(request, pathname, false)

  const headers = buildR2Headers(pathname, object)
  if (etagMatches(ifNoneMatch, object.httpEtag)) {
    await cancelStream(object.body)
    return new Response(null, { status: 304, headers })
  }

  const response = new Response(object.body ?? null, { status: 200, headers })
  if (cache && ctx) {
    ctx.waitUntil(cache.put(cacheKey, response.clone()).catch(() => {}))
  }
  return response
}

async function fetchStaticAsset(
  env: WorkerEnv,
  url: URL,
  assetPath: string,
  method: string,
  incomingHeaders: Headers,
): Promise<Response> {
  const assetUrl = new URL(assetPath, url.origin)
  const forwarded = new Headers()
  for (const name of ["if-none-match", "if-modified-since", "accept-encoding", "range"]) {
    const val = incomingHeaders.get(name)
    if (val) forwarded.set(name, val)
  }
  return env.ASSETS.fetch(new Request(assetUrl.toString(), { method, headers: forwarded }))
}

export async function handleRequest(
  request: Request,
  env: WorkerEnv,
  ctx?: ExecutionContextLike,
): Promise<Response> {
  const url = new URL(request.url)

  // Redirect www.maskera.dev permanently to canonical apex origin.
  if (url.hostname === "www.maskera.dev") {
    const target = `${SITE_ORIGIN}${url.pathname}${url.search}`
    const headers = new Headers({
      Location: target,
      "Cache-Control": "public, max-age=3600",
    })
    applySecurityHeaders(headers)
    return new Response(null, { status: 308, headers })
  }

  const pathname = normalizePathname(url.pathname)

  // Public read-only metadata endpoints under /api/v1/* (zero customer data);
  // all other /api/* probes return structured JSON 404 explaining that masking
  // runs locally on the user's device.
  if (pathname === "/api" || pathname.startsWith("/api/")) {
    return handlePublicApi(request, url, pathname, env)
  }

  // Reject path traversal or malformed encodings before hitting R2 or ASSETS.
  if (hasUnsafePathSyntax(url.pathname)) {
    return notFound(request, pathname, false)
  }

  // Only allowlisted large binary assets (ONNX weights + WASM runtimes) live
  // in R2. Small model metadata and executable /ort/*.mjs loaders fall through
  // to immutable Workers Static Assets below.
  const r2Candidate = pathname.slice(1)
  if (ALLOWED_R2_KEYS.has(r2Candidate)) {
    return handleR2Asset(request, url, r2Candidate, env, ctx)
  }

  // Locale-less redirect aliases (permanent 308).
  const aliasTarget = ALIAS_REDIRECTS[pathname]
  if (aliasTarget) {
    const headers = new Headers({
      Location: aliasTarget,
      "Cache-Control": "public, max-age=3600",
    })
    applySecurityHeaders(headers)
    return new Response(null, { status: 308, headers })
  }

  // Portal redirects for login URLs typed on the apex domain (permanent 308).
  const externalTarget = EXTERNAL_REDIRECTS[pathname]
  if (externalTarget) {
    const headers = new Headers({
      Location: `${externalTarget}${url.search}`,
      "Cache-Control": "public, max-age=3600",
    })
    applySecurityHeaders(headers)
    return new Response(null, { status: 308, headers })
  }

  // Static files with extensions (incl. .md siblings, llms.txt, llms-full.txt,
  // openapi.json, whitepaper.pdf, model JSON/vocab files, /ort/*.mjs loaders)
  // plus extensionless RFC 9727 /.well-known/api-catalog.
  if (HAS_EXTENSION.test(pathname) || pathname === "/.well-known/api-catalog") {
    if (request.method !== "GET" && request.method !== "HEAD") return methodNotAllowed()
    const upstream = await fetchStaticAsset(env, url, pathname, request.method, request.headers)
    if (upstream.status === 404) {
      await cancelStream(upstream.body)
      return notFound(request, pathname, false)
    }
    const headers = new Headers(upstream.headers)
    applyStaticHeaders(pathname, headers)
    const canonicalHtmlPath = MARKDOWN_TO_PAGE[pathname]
    if (canonicalHtmlPath) {
      headers.set("Link", buildStaticMarkdownLinkHeader(canonicalHtmlPath))
    } else if (pathname === "/whitepaper.pdf") {
      headers.set("Link", `<${SITE_ORIGIN}/whitepaper.pdf>; rel="canonical"`)
    }
    if (isTokenCountedMarkdown(pathname)) {
      return respondWithMarkdownTokens(upstream, request.method, headers)
    }
    if (request.method === "HEAD") {
      await cancelStream(upstream.body)
      return new Response(null, { status: upstream.status, headers })
    }
    return new Response(upstream.body, {
      status: upstream.status,
      headers,
    })
  }

  // Unknown extensionless paths get a negotiated 404 instead of an app shell.
  if (!PAGE_PATH_SET.has(pathname)) {
    return notFound(request, pathname, false)
  }

  if (request.method !== "GET" && request.method !== "HEAD") {
    return methodNotAllowed()
  }

  // Canonicalize trailing slashes and duplicate slashes on known page routes
  // with a permanent 308 redirect so crawlers never index duplicate URLs.
  if (url.pathname !== pathname) {
    const headers = new Headers({
      Location: `${pathname}${url.search}`,
      "Cache-Control": "public, max-age=3600",
    })
    applySecurityHeaders(headers)
    return new Response(null, { status: 308, headers })
  }

  const markdownPath = markdownPathFor(pathname)
  const chosen = selectMediaType(request.headers.get("accept"), PAGE_TYPES)
  if (chosen === null) {
    const headers = new Headers({
      "Content-Type": "application/json; charset=utf-8",
      Vary: "Accept",
      "Cache-Control": "no-store",
    })
    applySecurityHeaders(headers)
    return new Response(responseBody(request, notAcceptableJson(pathname, PAGE_TYPES)), {
      status: 406,
      headers,
    })
  }

  if (chosen === "text/markdown") {
    const mdResponse = await fetchStaticAsset(
      env,
      url,
      markdownPath,
      request.method,
      request.headers,
    )
    if (!mdResponse.ok && mdResponse.status !== 304) {
      await cancelStream(mdResponse.body)
      return notFound(request, pathname, false)
    }
    const headers = new Headers(mdResponse.headers)
    applySecurityHeaders(headers)
    headers.set("Content-Signal", CONTENT_SIGNAL_VALUE)
    headers.set("Content-Type", "text/markdown; charset=utf-8")
    headers.set("Cache-Control", PAGE_CACHE_CONTROL)
    headers.set("Vary", "Accept")
    headers.set("Content-Location", markdownPath)
    headers.set("Link", getMarkdownLinkHeader(pathname))
    return respondWithMarkdownTokens(mdResponse, request.method, headers)
  }

  const htmlAssetPath = pathname === "/" ? "/index.html" : `${pathname}/index.html`
  const htmlResponse = await fetchStaticAsset(
    env,
    url,
    htmlAssetPath,
    request.method,
    request.headers,
  )
  if (!htmlResponse.ok && htmlResponse.status !== 304) {
    await cancelStream(htmlResponse.body)
    return notFound(request, pathname, false)
  }
  const headers = new Headers(htmlResponse.headers)
  applySecurityHeaders(headers)
  headers.set("Content-Signal", CONTENT_SIGNAL_VALUE)
  headers.set("Content-Type", "text/html; charset=utf-8")
  headers.set("Cache-Control", PAGE_CACHE_CONTROL)
  headers.set("Vary", "Accept")
  headers.set("Link", getPageLinkHeader(pathname, markdownPath))
  if (request.method === "HEAD") {
    await cancelStream(htmlResponse.body)
    return new Response(null, { status: htmlResponse.status, headers })
  }
  return new Response(htmlResponse.body, {
    status: htmlResponse.status,
    headers,
  })
}

export default {
  fetch: handleRequest,
}

// Cloudflare Worker for maskera.dev.
//
// Owns:
// 1. Canonical host redirect (www.maskera.dev -> https://maskera.dev, 308).
// 2. R2-backed delivery of large model weights (/models/*) and ONNX WASM
//    runtimes (/ort/*) that exceed or approach Cloudflare's 25 MiB static asset
//    file limit, fronted by Cloudflare Edge Cache with zero egress cost.
// 3. Markdown content negotiation (Accept: text/markdown) on every page route,
//    serving the prerendered HTML or Markdown sibling from Workers Static
//    Assets with Vary: Accept and Link alternates.
// 4. Permanent 308 redirects for locale-less aliases (ALIAS_REDIRECTS).
// 5. Agent-friendly negotiated 404s (Markdown, JSON, HTML) and JSON 404s on
//    /api/*, plus 406 when Accept rules out all representations.
// 6. Uniform security headers (CSP, COOP/COEP, HSTS, etc.) on every response.

import {
  notAcceptableJson,
  notFoundHtml,
  notFoundJson,
  notFoundMarkdown,
} from "../src/agent-responses"
import { selectMediaType } from "../src/negotiate"
import { ALIAS_REDIRECTS, markdownPathFor, PAGE_PATHS, SITE_ORIGIN } from "../src/paths"
import {
  applySecurityHeaders,
  applyStaticHeaders,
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
const R2_KEY_PATTERN = /^(?:models|ort)\/[A-Za-z0-9][A-Za-z0-9._/-]*$/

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

export function normalizePathname(rawPathname: string): string {
  return rawPathname.replace(/\/{2,}/g, "/").replace(/\/+$/, "") || "/"
}

/**
 * Validates and maps a `/models/...` or `/ort/...` URL pathname to a safe R2
 * object key. Returns null for any traversal, unexpected character or prefix.
 */
export function r2KeyForPathname(rawPathname: string): string | null {
  if (hasUnsafePathSyntax(rawPathname)) return null
  const normalized = normalizePathname(rawPathname)
  if (!normalized.startsWith("/models/") && !normalized.startsWith("/ort/")) return null
  const key = normalized.slice(1)
  if (key.includes("..") || key.includes("//") || key.endsWith("/")) return null
  if (!R2_KEY_PATTERN.test(key)) return null
  return key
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

function methodNotAllowed(): Response {
  const headers = new Headers({
    Allow: "GET, HEAD",
    "Cache-Control": "no-store",
  })
  applySecurityHeaders(headers)
  return new Response(null, { status: 405, headers })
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

async function handleR2Asset(
  request: Request,
  url: URL,
  env: WorkerEnv,
  ctx?: ExecutionContextLike,
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") return methodNotAllowed()

  const key = r2KeyForPathname(url.pathname)
  if (!key) return notFound(request, normalizePathname(url.pathname), false)

  const pathname = `/${key}`
  const cache = getEdgeCache()
  const cacheKey = new Request(`${url.origin}${pathname}`, { method: "GET" })

  if (cache) {
    const cached = await cache.match(cacheKey).catch(() => undefined)
    if (cached) {
      const headers = new Headers(cached.headers)
      applySecurityHeaders(headers)
      if (etagMatches(request.headers.get("if-none-match"), headers.get("etag") ?? "")) {
        return new Response(null, { status: 304, headers })
      }
      return new Response(request.method === "HEAD" ? null : cached.body, {
        status: cached.status,
        headers,
      })
    }
  }

  const object =
    request.method === "HEAD" ? await env.MODELS_BUCKET.head(key) : await env.MODELS_BUCKET.get(key)

  if (!object) return notFound(request, pathname, false)

  const headers = new Headers()
  object.writeHttpMetadata?.(headers)
  const contentType = contentTypeForPath(pathname) ?? "application/octet-stream"
  headers.set("Content-Type", contentType)
  headers.set("Content-Length", String(object.size))
  headers.set("ETag", object.httpEtag)
  headers.set("Accept-Ranges", "bytes")
  const cacheControl = cacheControlForPath(pathname)
  if (cacheControl) headers.set("Cache-Control", cacheControl)
  applySecurityHeaders(headers)

  if (etagMatches(request.headers.get("if-none-match"), object.httpEtag)) {
    return new Response(null, { status: 304, headers })
  }

  if (request.method === "HEAD") {
    return new Response(null, { status: 200, headers })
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

  // No hosted API exists; answer API-shaped probes in JSON so agents can parse
  // the error and the hint about where masking actually runs.
  if (pathname === "/api" || pathname.startsWith("/api/")) {
    return notFound(request, pathname, true)
  }

  // Reject path traversal or malformed encodings before hitting R2 or ASSETS.
  if (hasUnsafePathSyntax(url.pathname)) {
    return notFound(request, pathname, false)
  }

  // Large model weights and ONNX WASM runtimes live in Cloudflare R2.
  if (pathname.startsWith("/models/") || pathname.startsWith("/ort/")) {
    return handleR2Asset(request, url, env, ctx)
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

  // Static files with extensions (incl. .md siblings, llms.txt, whitepaper.pdf).
  if (HAS_EXTENSION.test(pathname)) {
    if (request.method !== "GET" && request.method !== "HEAD") return methodNotAllowed()
    const upstream = await fetchStaticAsset(env, url, pathname, request.method, request.headers)
    if (upstream.status === 404) return notFound(request, pathname, false)
    const headers = new Headers(upstream.headers)
    applyStaticHeaders(pathname, headers)
    return new Response(request.method === "HEAD" ? null : upstream.body, {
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
      return notFound(request, pathname, false)
    }
    const headers = new Headers(mdResponse.headers)
    applySecurityHeaders(headers)
    headers.set("Content-Type", "text/markdown; charset=utf-8")
    headers.set("Cache-Control", PAGE_CACHE_CONTROL)
    headers.set("Vary", "Accept")
    headers.set("Content-Location", markdownPath)
    headers.set("Link", `<${pathname}>; rel="canonical"; type="text/html"`)
    return new Response(request.method === "HEAD" ? null : mdResponse.body, {
      status: mdResponse.status,
      headers,
    })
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
    return notFound(request, pathname, false)
  }
  const headers = new Headers(htmlResponse.headers)
  applySecurityHeaders(headers)
  headers.set("Content-Type", "text/html; charset=utf-8")
  headers.set("Cache-Control", PAGE_CACHE_CONTROL)
  headers.set("Vary", "Accept")
  headers.set("Link", `<${markdownPath}>; rel="alternate"; type="text/markdown"`)
  return new Response(request.method === "HEAD" ? null : htmlResponse.body, {
    status: htmlResponse.status,
    headers,
  })
}

export default {
  fetch: handleRequest,
}

#!/usr/bin/env node
// Fails when the extension ZIP or any public browser-store listing that
// maskera.dev links is unavailable or taken down. Runs before every production
// build (--if-production) and in nightly production audits (audit-production.mjs),
// so a CWS takedown, AMO disable, or missing ZIP cannot stay live unnoticed.
import { readFileSync } from "node:fs"

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8")

const STORE_URL_PATTERN =
  /https:\/\/(?:chromewebstore\.google\.com\/detail\/[^\s"'<>)]+|addons\.mozilla\.org\/[^\s"'<>)]*\/firefox\/addon\/[^\s"'<>)]+|microsoftedge\.microsoft\.com\/addons\/detail\/[^\s"'<>)]+)/g

function stripJsComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "")
}

/** The ZIP URL extensionBrowsers.ts builds, read from source without a TS loader. */
export function linkedZipUrl(
  browsersSource = read("../src/extensionBrowsers.ts"),
  portalSource = read("../src/portal.ts"),
) {
  const cleanBrowsers = stripJsComments(browsersSource)
  const version = cleanBrowsers.match(/export const EXTENSION_ZIP_VERSION = "([^"]+)"/)?.[1]
  const origin = stripJsComments(portalSource).match(/export const PORTAL_ORIGIN = "([^"]+)"/)?.[1]
  if (!version || !origin) throw new Error("EXTENSION_ZIP_VERSION or PORTAL_ORIGIN not found")
  return `${origin}/downloads/maskera-extension-${version}.zip`
}

/** Every non-null storeUrl configured in EXTENSION_BROWSERS (ignoring comments). */
export function linkedStoreUrls(browsersSource = read("../src/extensionBrowsers.ts")) {
  const clean = stripJsComments(browsersSource)
  const block = clean.match(/export const EXTENSION_BROWSERS\b[\s\S]*?=\s*\[([\s\S]*?)\]/)?.[1]
  if (!block) throw new Error("EXTENSION_BROWSERS block not found")
  const urls = []
  for (const match of block.matchAll(/storeUrl\s*:\s*"(https:\/\/[^"]+)"/g)) {
    urls.push(match[1])
  }
  return urls
}

/** Extracts unique extension store URLs from HTML, Markdown, or llms.txt text. */
export function extractStoreUrls(text) {
  const found = new Set()
  for (const match of text.matchAll(STORE_URL_PATTERN)) {
    const cleaned = match[0].replace(/[.,;]+$/, "")
    found.add(cleaned)
  }
  return [...found]
}

async function fetchWithTimeout(fetchImpl, url, options = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 15_000)
  try {
    return await fetchImpl(url, { ...options, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

async function verifyChromeWebStore(url, fetchImpl) {
  let current = url
  for (let hop = 0; hop < 4; hop += 1) {
    const res = await fetchWithTimeout(fetchImpl, current, {
      method: "HEAD",
      redirect: "manual",
      cache: "no-store",
    })
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location") ?? ""
      if (!loc) return { ok: false, url, detail: `HTTP ${res.status} without Location header` }
      const next = new URL(loc, current).toString()
      if (/\/detail\/empty-title\/|\/error(?:$|[/?#])/i.test(next)) {
        return {
          ok: false,
          url,
          detail: `Chrome Web Store listing unavailable or taken down (redirected to ${next})`,
        }
      }
      current = next
      continue
    }
    if (res.status === 200) {
      return { ok: true, url, detail: "HTTP 200 (public Chrome Web Store listing)" }
    }
    return { ok: false, url, detail: `Chrome Web Store answered HTTP ${res.status}` }
  }
  return { ok: false, url, detail: `Too many redirects (last: ${current})` }
}

async function verifyFirefoxAmo(url, fetchImpl) {
  const slug = url.match(/\/firefox\/addon\/([^/?#]+)/)?.[1]
  if (!slug) return { ok: false, url, detail: "Could not parse Firefox AMO add-on slug" }
  const apiUrl = `https://addons.mozilla.org/api/v5/addons/addon/${encodeURIComponent(slug)}/`
  const res = await fetchWithTimeout(fetchImpl, apiUrl, { cache: "no-store" })
  if (res.status !== 200) {
    return { ok: false, url, detail: `AMO API answered HTTP ${res.status} for ${slug}` }
  }
  const data = await res.json()
  if (data?.status !== "public" || data?.is_disabled === true) {
    return {
      ok: false,
      url,
      detail: `AMO add-on ${slug} is not public (status=${data?.status}, is_disabled=${data?.is_disabled})`,
    }
  }
  const file = data?.current_version?.file
  if (file?.status !== "public" || typeof file?.url !== "string") {
    return {
      ok: false,
      url,
      detail: `AMO add-on ${slug} current file is not public (status=${file?.status})`,
    }
  }
  const xpiRes = await fetchWithTimeout(fetchImpl, file.url, {
    method: "HEAD",
    cache: "no-store",
  })
  if (xpiRes.status !== 200) {
    return { ok: false, url, detail: `AMO XPI answered HTTP ${xpiRes.status} (${file.url})` }
  }
  return {
    ok: true,
    url,
    detail: `AMO public v${data.current_version?.version ?? "?"} (XPI HTTP 200)`,
  }
}

async function verifyGenericStore(url, fetchImpl) {
  let current = url
  for (let hop = 0; hop < 4; hop += 1) {
    const res = await fetchWithTimeout(fetchImpl, current, {
      method: "HEAD",
      redirect: "manual",
      cache: "no-store",
    })
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location") ?? ""
      if (!loc) return { ok: false, url, detail: `HTTP ${res.status} without Location header` }
      const next = new URL(loc, current).toString()
      if (/\/error(?:$|[/?#])/i.test(next)) {
        return { ok: false, url, detail: `Store redirected to error page (${next})` }
      }
      current = next
      continue
    }
    if (res.status === 200) return { ok: true, url, detail: "HTTP 200" }
    return { ok: false, url, detail: `Store answered HTTP ${res.status}` }
  }
  return { ok: false, url, detail: `Too many redirects (last: ${current})` }
}

/** Verifies that one browser extension store listing URL is publicly reachable. */
export async function verifyStoreUrl(url, fetchImpl = fetch) {
  const parsed = new URL(url)
  if (parsed.hostname === "chromewebstore.google.com") {
    return verifyChromeWebStore(url, fetchImpl)
  }
  if (parsed.hostname === "addons.mozilla.org") {
    return verifyFirefoxAmo(url, fetchImpl)
  }
  return verifyGenericStore(url, fetchImpl)
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const isProdDeploy =
    process.env.CLOUDFLARE_ENV === "production" || process.env.VERCEL_ENV === "production"
  if (process.argv.includes("--if-production") && !isProdDeploy) {
    console.log("extension download check: skipped outside a production deployment")
    process.exit(0)
  }

  let failed = false
  const zipUrl = linkedZipUrl()
  const zipRes = await fetchWithTimeout(fetch, zipUrl, { method: "HEAD", cache: "no-store" })
  const bytes = Number(zipRes.headers.get("content-length") ?? 0)
  if (zipRes.status !== 200 || bytes < 1_000_000) {
    console.error(
      `extension download check FAILED: ${zipUrl} answered ${zipRes.status} with ${bytes} bytes`,
    )
    failed = true
  } else {
    console.log(`extension download check: ${zipUrl} serves ${bytes} bytes`)
  }

  const storeUrls = linkedStoreUrls()
  for (const storeUrl of storeUrls) {
    const result = await verifyStoreUrl(storeUrl)
    if (!result.ok) {
      console.error(`extension store check FAILED: ${storeUrl} (${result.detail})`)
      failed = true
    } else {
      console.log(`extension store check: ${storeUrl} (${result.detail})`)
    }
  }

  if (failed) process.exit(1)
}

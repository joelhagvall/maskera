import { describe, expect, it } from "vitest"
import { PAGE_PATHS } from "../src/paths"
import { isCrossOriginEmbedPath, SECURITY_HEADERS } from "../src/site-headers"
import { ALLOWED_R2_KEYS, handleRequest, r2KeyForPathname, type WorkerEnv } from "../worker/index"

/** Deterministic PRNG (Mulberry32) so fuzz regressions reproduce byte-for-byte. */
function mulberry32(seed: number) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 0x100000000
  }
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)] as T
}

const SAFE_CHARS = "abcdefghijklmnopqrstuvwxyz-_." + "9876543210"
const ADVERSARIAL_SEGMENTS = [
  "..",
  ".",
  "%2e%2e",
  "%2E%2e",
  "%2f",
  "%5c",
  "%00",
  "<script>alert(1)</script>",
  '"onmouseover="x',
  "models",
  "ort",
  "api",
  "en",
  "tjanster",
  "index.md",
  "layers.svg",
  "og.png",
  "whitepaper.pdf",
  "foo\\bar",
  "bad%ZZ",
]

const METHODS = ["GET", "HEAD", "POST", "PUT", "DELETE", "OPTIONS"] as const
const ACCEPTS = [
  null,
  "",
  "*/*",
  "text/html",
  "text/markdown",
  "application/json",
  "text/html;q=0, text/markdown;q=0",
  "image/webp",
  "text/html;q=0.5, text/markdown;q=0.9",
  "invalid/;;;q=NaN",
] as const
const HOSTS = ["https://maskera.dev", "https://www.maskera.dev", "https://maskera-demo.workers.dev"]

describe("Cloudflare Worker security property fuzz", () => {
  it("enforces security headers, safe R2 keys, HEAD emptiness and XSS escaping across 300 seeded requests", async () => {
    const rng = mulberry32(0x5a7f_2026)
    const r2KeysSeen: string[] = []

    const env: WorkerEnv = {
      ASSETS: {
        async fetch(input) {
          const url = new URL(
            typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
          )
          if (url.pathname.endsWith("/index.html") || url.pathname === "/index.html") {
            return new Response("<!doctype html><html></html>", {
              status: 200,
              headers: { "Content-Type": "text/html; charset=utf-8" },
            })
          }
          if (url.pathname === "/layers.svg") {
            return new Response("<svg/>", {
              status: 200,
              headers: { "Content-Type": "image/svg+xml" },
            })
          }
          if (url.pathname.endsWith(".md")) {
            return new Response("# page\n", {
              status: 200,
              headers: { "Content-Type": "text/markdown; charset=utf-8" },
            })
          }
          return new Response("Not found", { status: 404 })
        },
      },
      MODELS_BUCKET: {
        async get(key) {
          r2KeysSeen.push(key)
          return null
        },
        async head(key) {
          r2KeysSeen.push(key)
          return null
        },
      },
    }

    const pageSet = new Set(PAGE_PATHS)

    let canonicalLinksChecked = 0
    let directMarkdownNoindexChecked = 0

    for (let i = 0; i < 300; i += 1) {
      const host = pick(rng, HOSTS)
      const method = pick(rng, METHODS)
      const accept = pick(rng, ACCEPTS)

      const segmentCount = 1 + Math.floor(rng() * 4)
      const parts: string[] = []
      for (let s = 0; s < segmentCount; s += 1) {
        if (rng() < 0.65) {
          parts.push(pick(rng, ADVERSARIAL_SEGMENTS))
        } else {
          const len = 1 + Math.floor(rng() * 12)
          let seg = ""
          for (let c = 0; c < len; c += 1) seg += SAFE_CHARS[Math.floor(rng() * SAFE_CHARS.length)]
          parts.push(seg)
        }
      }
      const rawPath = `/${parts.join("/")}`

      const headers = new Headers()
      if (accept !== null) headers.set("accept", accept)

      let req: Request
      try {
        req = new Request(`${host}${rawPath}`, { method, headers })
      } catch {
        continue
      }

      const res = await handleRequest(req, env)

      const normalized =
        new URL(req.url).pathname.replace(/\/{2,}/g, "/").replace(/\/+$/, "") || "/"

      // Invariant 1: every response carries every security header (with cross-origin
      // CORP only for 200 public embeddable assets).
      const expectedCorp =
        res.status === 200 && isCrossOriginEmbedPath(normalized) ? "cross-origin" : "same-origin"
      for (const [key, value] of Object.entries(SECURITY_HEADERS)) {
        const expected = key === "Cross-Origin-Resource-Policy" ? expectedCorp : value
        expect(res.headers.get(key), `iter ${i} ${method} ${host}${rawPath} header ${key}`).toBe(
          expected,
        )
      }

      // Invariant 2: HEAD responses never carry a body.
      const text = await res.text()
      if (method === "HEAD") {
        expect(text, `iter ${i} HEAD body`).toBe("")
      }

      // Invariant 3: 404 responses never echo unescaped script tags.
      if (res.status === 404) {
        expect(text.toLowerCase(), `iter ${i} XSS`).not.toContain("<script>alert")
      }

      // Invariant 4: unknown extensionless paths on apex never return 200.
      if (
        host !== "https://www.maskera.dev" &&
        !pageSet.has(normalized) &&
        !/\.[A-Za-z0-9]+$/.test(normalized)
      ) {
        expect(res.status, `iter ${i} ${normalized}`).not.toBe(200)
      }

      // Invariant 6: HTTP rel="canonical" links stay bare (no type/hreflang/lang/media
      // params that Google ignores) and never pair with X-Robots-Tag noindex.
      const linkHeader = res.headers.get("link")
      if (linkHeader?.includes('rel="canonical"')) {
        canonicalLinksChecked += 1
        const canonicalEntries = linkHeader
          .split(",")
          .map((part) => part.trim())
          .filter((part) => part.includes('rel="canonical"'))
        for (const entry of canonicalEntries) {
          expect(entry, `iter ${i} ${normalized} canonical Link`).toMatch(
            /^<https:\/\/maskera\.dev\/[^>]*>; rel="canonical"$/,
          )
        }
        expect(res.headers.get("x-robots-tag"), `iter ${i} ${normalized} robots`).toBeNull()
      }
      // Invariant 7: direct .md files always send googlebot: noindex and never rel="canonical".
      if (res.status === 200 && normalized.endsWith(".md")) {
        directMarkdownNoindexChecked += 1
        expect(res.headers.get("x-robots-tag"), `iter ${i} ${normalized} md robots`).toBe(
          "googlebot: noindex",
        )
        expect(linkHeader ?? "", `iter ${i} ${normalized} md link`).not.toContain('rel="canonical"')
      }
    }

    expect(canonicalLinksChecked).toBeGreaterThan(0)
    expect(directMarkdownNoindexChecked).toBeGreaterThan(0)

    // Invariant 5: every key that reached R2 is strictly in ALLOWED_R2_KEYS (never .mjs or unknown).
    for (const key of r2KeysSeen) {
      expect(ALLOWED_R2_KEYS.has(key)).toBe(true)
      expect(key.endsWith(".mjs")).toBe(false)
      expect(r2KeyForPathname(`/${key}`)).toBe(key)
    }
  })
})

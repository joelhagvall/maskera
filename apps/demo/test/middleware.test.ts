import { describe, expect, it } from "vitest"
import { ALIAS_REDIRECTS, markdownPathFor, PAGE_PATHS } from "../src/paths"
import { handleRequest, type WorkerEnv } from "../worker/index"

const ORIGIN = "https://maskera.dev"

const STATIC_FILES = new Set([
  "/index.md",
  "/en/docs.md",
  "/llms.txt",
  "/sitemap.xml",
  "/robots.txt",
  "/whitepaper.pdf",
  "/benchmark-release.json",
  "/favicon.ico",
  "/og.png",
  "/theme-init.js",
])

function makeEnv() {
  const fetched: string[] = []
  const env: WorkerEnv = {
    ASSETS: {
      async fetch(input) {
        const url = new URL(
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
        )
        fetched.push(url.pathname)
        if (url.pathname.endsWith(".md")) {
          return new Response(`# ${url.pathname}\n`, {
            status: 200,
            headers: { "Content-Type": "text/markdown; charset=utf-8" },
          })
        }
        if (url.pathname === "/index.html" || url.pathname.endsWith("/index.html")) {
          return new Response(`<!doctype html><html>${url.pathname}</html>`, {
            status: 200,
            headers: { "Content-Type": "text/html; charset=utf-8" },
          })
        }
        if (STATIC_FILES.has(url.pathname)) {
          return new Response("static-content", { status: 200 })
        }
        return new Response("Not found", { status: 404 })
      },
    },
    MODELS_BUCKET: {
      async get() {
        return null
      },
      async head() {
        return null
      },
    },
  }
  return { env, fetched }
}

async function call(path: string, init: { accept?: string | null; method?: string } = {}) {
  const { env, fetched } = makeEnv()
  const headers = new Headers()
  if (init.accept !== undefined && init.accept !== null) headers.set("accept", init.accept)
  const response = await handleRequest(
    new Request(`${ORIGIN}${path}`, { method: init.method ?? "GET", headers }),
    env,
  )
  return { response, fetched }
}

const BROWSER =
  "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8"

describe("Markdown content negotiation (acceptmarkdown.com)", () => {
  for (const page of PAGE_PATHS) {
    it(`${page}: Accept: text/markdown serves ${markdownPathFor(page)}`, async () => {
      const { response, fetched } = await call(page, { accept: "text/markdown" })
      expect(response.status).toBe(200)
      expect(fetched).toEqual([markdownPathFor(page)])
      expect(response.headers.get("content-type")).toBe("text/markdown; charset=utf-8")
      expect(response.headers.get("vary")).toBe("Accept")
      expect(response.headers.get("content-location")).toBe(markdownPathFor(page))
    })
  }

  it("honours q-values and specificity when picking markdown", async () => {
    const preferred = await call("/tjanster", { accept: "text/html;q=0.5, text/markdown;q=0.9" })
    expect(preferred.fetched).toEqual(["/tjanster.md"])
    const rejectedHtml = await call("/tjanster", { accept: "*/*, text/html;q=0" })
    expect(rejectedHtml.fetched).toEqual(["/tjanster.md"])
  })

  it("serves HTML to browsers and advertises the Markdown alternate with Vary: Accept", async () => {
    for (const accept of [BROWSER, null, "*/*", "text/html, text/markdown"]) {
      const { response, fetched } = await call("/", { accept })
      expect(response.status).toBe(200)
      expect(fetched).toEqual(["/index.html"])
      expect(response.headers.get("vary")).toBe("Accept")
      expect(response.headers.get("content-signal")).toBe("search=yes, ai-input=yes, ai-train=yes")
      const link = response.headers.get("link") ?? ""
      expect(link).toContain(`<${ORIGIN}/>; rel="canonical"`)
      expect(link).toContain('</index.md>; rel="alternate"; type="text/markdown"')
      expect(link).toContain(`<${ORIGIN}/en>; rel="alternate"; hreflang="en"`)
      expect(link).toContain('</llms.txt>; rel="describedby"; type="text/plain"')
      expect(link).toContain('</sitemap.xml>; rel="sitemap"; type="application/xml"')
      expect(link).toContain('</.well-known/mcp/server-card.json>; rel="describedby"')
    }
  })

  it("permanently redirects trailing slashes on known page paths to the canonical URL", async () => {
    const { response, fetched } = await call("/en/docs/", { accept: "text/markdown" })
    expect(response.status).toBe(308)
    expect(response.headers.get("location")).toBe("/en/docs")
    expect(fetched).toEqual([])
  })

  it("answers 406 with the available types when Accept rules out both", async () => {
    const { response } = await call("/en", { accept: "application/json" })
    expect(response.status).toBe(406)
    expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8")
    expect(response.headers.get("vary")).toBe("Accept")
    const body = await response.json()
    expect(body.error.code).toBe("not_acceptable")
    expect(body.error.available).toEqual(["text/html", "text/markdown"])
  })

  it("rejects non-GET/HEAD page requests with 405", async () => {
    const { response, fetched } = await call("/", { accept: "text/markdown", method: "POST" })
    expect(response.status).toBe(405)
    expect(response.headers.get("allow")).toBe("GET, HEAD")
    expect(fetched).toEqual([])
  })
})

describe("pass-through and alias redirects", () => {
  for (const file of STATIC_FILES) {
    it(`${file} serves directly from static assets without Vary: Accept`, async () => {
      const { response, fetched } = await call(file, { accept: "text/markdown" })
      expect(response.status).toBe(200)
      expect(fetched).toEqual([file])
      expect(response.headers.get("vary")).toBeNull()
    })
  }

  for (const [alias, destination] of Object.entries(ALIAS_REDIRECTS)) {
    it(`${alias} redirects permanently (308) to ${destination}`, async () => {
      const { response, fetched } = await call(alias, { accept: "text/markdown" })
      expect(response.status).toBe(308)
      expect(response.headers.get("location")).toBe(destination)
      expect(fetched).toEqual([])
    })
  }
})

describe("agent-friendly 404s", () => {
  it("defaults to a Markdown body that points at llms.txt, the sitemap, the browser extension and docs", async () => {
    for (const accept of [null, "*/*", "text/markdown"]) {
      const { response } = await call("/some-path-that-does-not-exist", { accept })
      expect(response.status).toBe(404)
      expect(response.headers.get("content-type")).toBe("text/markdown; charset=utf-8")
      expect(response.headers.get("vary")).toBe("Accept")
      expect(response.headers.get("x-robots-tag")).toBe("noindex")
      const body = await response.text()
      expect(
        body.startsWith("# 404: nothing at /some-path-that-does-not-exist on maskera.dev"),
      ).toBe(true)
      for (const link of [
        "https://maskera.dev/llms.txt",
        "https://maskera.dev/sitemap.xml",
        "https://maskera.dev/en/services",
        "https://maskera.dev/en/docs",
        "https://maskera.dev/en/security#kontakt",
        "Accept: text/markdown",
      ]) {
        expect(body).toContain(link)
      }
    }
  })

  it("returns structured JSON for API-style clients and for anything under /api/", async () => {
    for (const [path, accept] of [
      ["/missing", "application/json"],
      ["/api/v1/mask", null],
      ["/api", BROWSER],
      ["/api/anything", "text/markdown"],
    ] as const) {
      const { response } = await call(path, { accept })
      expect(response.status).toBe(404)
      expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8")
      const body = await response.json()
      expect(body.error.code).toBe("not_found")
      expect(body.error.status).toBe(404)
      expect(body.error.message).toContain(path)
      expect(body.error.hint).toContain("no HTTP masking API")
      expect(body.error.links.extension).toBe("https://maskera.dev/en/services")
      expect(body.error.links.llms).toBe("https://maskera.dev/llms.txt")
    }
  })

  it("gives browsers a localized HTML page", async () => {
    const { response: sv } = await call("/finns-inte", { accept: BROWSER })
    expect(sv.status).toBe(404)
    expect(sv.headers.get("content-type")).toBe("text/html; charset=utf-8")
    const svBody = await sv.text()
    expect(svBody).toContain('<html lang="sv">')
    expect(svBody).toContain("Sidan finns inte")
    expect(svBody).toContain('href="/sakerhet#kontakt"')

    const { response: en } = await call("/en/does-not-exist", { accept: BROWSER })
    const enBody = await en.text()
    expect(enBody).toContain('<html lang="en">')
    expect(enBody).toContain("Page not found")
    expect(enBody).toContain('href="/en/security#kontakt"')
  })

  it("escapes the requested path before echoing it", async () => {
    const { response } = await call("/%3Cscript%3Ealert(1)%3C/script%3E", { accept: BROWSER })
    const body = await response.text()
    expect(body).not.toContain("<script>")
    expect(body).toContain("scriptalert(1)/script")
  })

  it("answers HEAD without a body but with the same status and headers", async () => {
    const { response } = await call("/nothing-here", { accept: "text/markdown", method: "HEAD" })
    expect(response.status).toBe(404)
    expect(response.headers.get("content-type")).toBe("text/markdown; charset=utf-8")
    expect(await response.text()).toBe("")
  })

  it("never serves a 200 app shell for an unknown path", async () => {
    for (const path of ["/unknown", "/en/unknown", "/tjanster/unknown", "/docs/unknown"]) {
      const { response } = await call(path, { accept: BROWSER })
      expect(response.status).toBe(404)
    }
  })
})

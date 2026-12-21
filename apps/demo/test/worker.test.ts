import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import modelMeta from "../src/model-meta.json"
import {
  ALIAS_REDIRECTS,
  EXTERNAL_REDIRECTS,
  markdownPathFor,
  PAGE_PATHS,
  pathsByLocale,
  type View,
} from "../src/paths"
import { ogImagePath } from "../src/routeMeta"
import {
  IMMUTABLE_CACHE_CONTROL,
  ORT_CACHE_CONTROL,
  renderCloudflareHeadersFile,
  SECURITY_HEADERS,
} from "../src/site-headers"
import { handleRequest, type R2ObjectLike, r2KeyForPathname, type WorkerEnv } from "../worker/index"

const ORIGIN = "https://maskera.dev"
const BROWSER =
  "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8"

function makeEnv(
  options: {
    assets?: Record<string, { body: string; contentType?: string }>
    r2?: Record<string, { bytes: Uint8Array; etag?: string }>
  } = {},
) {
  const assetCalls: string[] = []
  const r2Calls: { op: "get" | "head"; key: string }[] = []

  const assets = options.assets ?? {}
  const r2 = options.r2 ?? {}

  const env: WorkerEnv = {
    ASSETS: {
      async fetch(input) {
        const url = new URL(
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
        )
        assetCalls.push(url.pathname)
        const hit = assets[url.pathname]
        if (!hit) return new Response("Not found", { status: 404 })
        return new Response(hit.body, {
          status: 200,
          headers: hit.contentType ? { "Content-Type": hit.contentType } : undefined,
        })
      },
    },
    MODELS_BUCKET: {
      async get(key) {
        r2Calls.push({ op: "get", key })
        const hit = r2[key]
        if (!hit) return null
        const obj: R2ObjectLike = {
          size: hit.bytes.byteLength,
          httpEtag: hit.etag ?? '"etag-test"',
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(hit.bytes)
              controller.close()
            },
          }),
        }
        return obj
      },
      async head(key) {
        r2Calls.push({ op: "head", key })
        const hit = r2[key]
        if (!hit) return null
        return {
          size: hit.bytes.byteLength,
          httpEtag: hit.etag ?? '"etag-test"',
        }
      },
    },
  }

  return { env, assetCalls, r2Calls }
}

function assertSecurityHeaders(res: Response, overrides: Partial<Record<string, string>> = {}) {
  for (const [key, value] of Object.entries(SECURITY_HEADERS)) {
    expect(res.headers.get(key), key).toBe(overrides[key] ?? value)
  }
}

describe("Cloudflare Worker routing", () => {
  it("redirects www.maskera.dev permanently to https://maskera.dev preserving path and query", async () => {
    const { env, assetCalls, r2Calls } = makeEnv()
    const res = await handleRequest(new Request("https://www.maskera.dev/tjanster?ref=test"), env)
    expect(res.status).toBe(308)
    expect(res.headers.get("location")).toBe("https://maskera.dev/tjanster?ref=test")
    assertSecurityHeaders(res)
    expect(assetCalls).toEqual([])
    expect(r2Calls).toEqual([])
  })

  it("serves prerendered HTML and Markdown siblings for every page route", async () => {
    const assets: Record<string, { body: string; contentType: string }> = {}
    for (const page of PAGE_PATHS) {
      const htmlPath = page === "/" ? "/index.html" : `${page}/index.html`
      assets[htmlPath] = { body: `<html>${page}</html>`, contentType: "text/html; charset=utf-8" }
      assets[markdownPathFor(page)] = { body: `# ${page}\n`, contentType: "text/markdown" }
    }
    const { env } = makeEnv({ assets })

    for (const page of PAGE_PATHS) {
      const htmlRes = await handleRequest(
        new Request(`${ORIGIN}${page}`, { headers: { accept: BROWSER } }),
        env,
      )
      expect(htmlRes.status, page).toBe(200)
      expect(htmlRes.headers.get("content-type")).toBe("text/html; charset=utf-8")
      expect(htmlRes.headers.get("vary")).toBe("Accept")
      expect(htmlRes.headers.get("content-signal")).toBe("search=yes, ai-input=yes, ai-train=yes")
      const htmlLink = htmlRes.headers.get("link") ?? ""
      expect(htmlLink).toContain(`<${ORIGIN}${page}>; rel="canonical"`)
      expect(htmlLink).toContain(
        `<${markdownPathFor(page)}>; rel="alternate"; type="text/markdown"`,
      )
      expect(htmlLink).toContain('</llms.txt>; rel="describedby"; type="text/plain"')
      expect(htmlLink).toContain('</sitemap.xml>; rel="sitemap"; type="application/xml"')
      const view = (Object.keys(pathsByLocale.sv) as View[]).find(
        (v) => pathsByLocale.sv[v] === page || pathsByLocale.en[v] === page,
      )
      expect(view, page).toBeTruthy()
      if (view) {
        expect(htmlLink, page).toContain(
          `<${ORIGIN}${pathsByLocale.sv[view]}>; rel="alternate"; hreflang="sv"`,
        )
        expect(htmlLink, page).toContain(
          `<${ORIGIN}${pathsByLocale.en[view]}>; rel="alternate"; hreflang="en"`,
        )
        expect(htmlLink, page).toContain(
          `<${ORIGIN}${pathsByLocale.sv[view]}>; rel="alternate"; hreflang="x-default"`,
        )
      }
      if (page === "/" || page === "/en") {
        expect(htmlLink).toContain(
          '</.well-known/api-catalog>; rel="api-catalog"; type="application/linkset+json"',
        )
        expect(htmlLink).toContain(
          '</openapi.json>; rel="service-desc"; type="application/openapi+json"',
        )
        expect(htmlLink).toContain(
          '</.well-known/agent-skills/index.json>; rel="https://agentskills.io/rel/index"; type="application/json"',
        )
        expect(htmlLink).toContain(
          '</.well-known/mcp/server-card.json>; rel="describedby"; type="application/json"; title="MCP Server Card"',
        )
      }
      expect(htmlRes.headers.get("x-robots-tag")).toBeNull()
      assertSecurityHeaders(htmlRes)
      expect(await htmlRes.text()).toBe(`<html>${page}</html>`)

      const mdRes = await handleRequest(
        new Request(`${ORIGIN}${page}`, { headers: { accept: "text/markdown" } }),
        env,
      )
      expect(mdRes.status, page).toBe(200)
      expect(mdRes.headers.get("content-type")).toBe("text/markdown; charset=utf-8")
      expect(mdRes.headers.get("vary")).toBe("Accept")
      expect(mdRes.headers.get("content-signal")).toBe("search=yes, ai-input=yes, ai-train=yes")
      expect(mdRes.headers.get("content-location")).toBe(markdownPathFor(page))
      expect(Number(mdRes.headers.get("x-markdown-tokens"))).toBeGreaterThan(0)
      expect(mdRes.headers.get("link")).toBe(
        `<${ORIGIN}${page}>; rel="canonical", </llms.txt>; rel="describedby"; type="text/plain"`,
      )
      expect(mdRes.headers.get("x-robots-tag")).toBeNull()
      assertSecurityHeaders(mdRes)
      expect(await mdRes.text()).toBe(`# ${page}\n`)
    }
  })

  it("redirects trailing-slash page URLs with 308 and preserves query strings", async () => {
    const { env, assetCalls } = makeEnv()
    const res = await handleRequest(new Request(`${ORIGIN}/tjanster/?utm_source=test`), env)
    expect(res.status).toBe(308)
    expect(res.headers.get("location")).toBe("/tjanster?utm_source=test")
    assertSecurityHeaders(res)
    expect(assetCalls).toEqual([])
  })

  it("redirects portal login paths on maskera.dev with 308 and preserves query strings", async () => {
    const { env, assetCalls } = makeEnv()
    for (const [source, destination] of Object.entries(EXTERNAL_REDIRECTS)) {
      const res = await handleRequest(new Request(`${ORIGIN}${source}?buy=extension-pro`), env)
      expect(res.status, source).toBe(308)
      expect(res.headers.get("location")).toBe(`${destination}?buy=extension-pro`)
      assertSecurityHeaders(res)
    }
    expect(assetCalls).toEqual([])
  })

  it("emits googlebot noindex and rel=alternate HTML Link on direct .md siblings and X-Robots-Tag on machine files", async () => {
    const mdAssets: Record<string, { body: string; contentType: string }> = {}
    for (const page of PAGE_PATHS) {
      mdAssets[markdownPathFor(page)] = { body: `# ${page}\n`, contentType: "text/markdown" }
    }
    const { env } = makeEnv({
      assets: {
        ...mdAssets,
        "/llms.txt": { body: "# Maskera\n", contentType: "text/plain" },
        "/llms-full.txt": { body: "# Maskera\n", contentType: "text/plain" },
        "/llms-full-sv.txt": { body: "# Maskera\n", contentType: "text/plain" },
        "/setup-prompt.md": { body: "# Setup\n", contentType: "text/markdown" },
        "/benchmark-release.json": { body: '{"release":"v28"}\n', contentType: "application/json" },
        "/benchmark-release.schema.json": {
          body: '{"$schema":"https://json-schema.org/draft/2020-12/schema"}\n',
          contentType: "application/json",
        },
        "/.well-known/security.txt": { body: "Contact: mailto:hej@maskera.dev\n" },
        "/.well-known/agent-skills/index.json": { body: '{"skills":[]}\n' },
        "/.well-known/agent-skills/maskera/SKILL.md": { body: "# Maskera\n" },
        "/.well-known/mcp/server-card.json": { body: '{"serverInfo":{"name":"maskera-mcp"}}\n' },
        "/openapi.json": { body: '{"openapi":"3.1.0"}\n', contentType: "application/json" },
        "/.well-known/api-catalog": { body: '{"linkset":[]}\n' },
        "/whitepaper.pdf": { body: "%PDF-1.7\n", contentType: "application/pdf" },
        "/sitemap.xml": { body: "<urlset/>", contentType: "application/xml" },
        "/indexnow-key.txt": { body: "abc123\n", contentType: "text/plain" },
        "/speculation-rules.json": { body: "{}\n", contentType: "application/json" },
        "/manifest.webmanifest": { body: "{}\n", contentType: "application/manifest+json" },
      },
    })

    for (const page of PAGE_PATHS) {
      const mdPath = markdownPathFor(page)
      const mdRes = await handleRequest(new Request(`${ORIGIN}${mdPath}`), env)
      expect(mdRes.status, mdPath).toBe(200)
      expect(mdRes.headers.get("content-type"), mdPath).toBe("text/markdown; charset=utf-8")
      expect(mdRes.headers.get("content-signal"), mdPath).toBe(
        "search=yes, ai-input=yes, ai-train=yes",
      )
      expect(Number(mdRes.headers.get("x-markdown-tokens")), mdPath).toBeGreaterThan(0)
      expect(mdRes.headers.get("x-robots-tag"), mdPath).toBe("googlebot: noindex")
      // Never combine cross-URL rel="canonical" with noindex; direct .md siblings
      // link back to the HTML page via rel="alternate".
      expect(mdRes.headers.get("link"), mdPath).toBe(
        `<${ORIGIN}${page}>; rel="alternate"; type="text/html", </llms.txt>; rel="describedby"; type="text/plain"`,
      )
    }

    for (const path of [
      "/llms.txt",
      "/llms-full.txt",
      "/llms-full-sv.txt",
      "/.well-known/security.txt",
    ]) {
      const res = await handleRequest(new Request(`${ORIGIN}${path}`), env)
      expect(res.status, path).toBe(200)
      expect(res.headers.get("content-type"), path).toBe("text/plain; charset=utf-8")
      expect(res.headers.get("content-signal"), path).toBe("search=yes, ai-input=yes, ai-train=yes")
      expect(res.headers.get("x-robots-tag"), path).toBe("googlebot: noindex")
      if (path.startsWith("/llms")) {
        expect(Number(res.headers.get("x-markdown-tokens")), path).toBeGreaterThan(0)
      }
    }

    for (const path of [
      "/setup-prompt.md",
      "/benchmark-release.json",
      "/benchmark-release.schema.json",
      "/.well-known/agent-skills/index.json",
      "/.well-known/agent-skills/maskera/SKILL.md",
      "/.well-known/mcp/server-card.json",
    ]) {
      const res = await handleRequest(new Request(`${ORIGIN}${path}`), env)
      expect(res.status, path).toBe(200)
      expect(res.headers.get("content-signal"), path).toBe("search=yes, ai-input=yes, ai-train=yes")
      expect(res.headers.get("x-robots-tag"), path).toBe("googlebot: noindex")
    }

    const mcpCard = await handleRequest(
      new Request(`${ORIGIN}/.well-known/mcp/server-card.json`),
      env,
    )
    expect(mcpCard.status).toBe(200)
    expect(mcpCard.headers.get("content-type")).toBe("application/json; charset=utf-8")
    expect(mcpCard.headers.get("content-signal")).toBe("search=yes, ai-input=yes, ai-train=yes")

    const openApiRes = await handleRequest(new Request(`${ORIGIN}/openapi.json`), env)
    expect(openApiRes.status).toBe(200)
    expect(openApiRes.headers.get("content-type")).toBe("application/json; charset=utf-8")
    expect(openApiRes.headers.get("content-signal")).toBe("search=yes, ai-input=yes, ai-train=yes")
    expect(openApiRes.headers.get("x-robots-tag")).toBe("googlebot: noindex")

    const apiCatalogRes = await handleRequest(new Request(`${ORIGIN}/.well-known/api-catalog`), env)
    expect(apiCatalogRes.status).toBe(200)
    expect(apiCatalogRes.headers.get("content-type")).toBe(
      "application/linkset+json; charset=utf-8",
    )
    expect(apiCatalogRes.headers.get("content-signal")).toBe(
      "search=yes, ai-input=yes, ai-train=yes",
    )
    expect(apiCatalogRes.headers.get("x-robots-tag")).toBe("googlebot: noindex")

    const pdfRes = await handleRequest(new Request(`${ORIGIN}/whitepaper.pdf`), env)
    expect(pdfRes.status).toBe(200)
    expect(pdfRes.headers.get("link")).toBe(`<${ORIGIN}/whitepaper.pdf>; rel="canonical"`)
    expect(pdfRes.headers.get("content-signal")).toBe("search=yes, ai-input=yes, ai-train=yes")
    expect(pdfRes.headers.get("x-robots-tag")).toBeNull()

    const skillsIdx = await handleRequest(
      new Request(`${ORIGIN}/.well-known/agent-skills/index.json`),
      env,
    )
    expect(skillsIdx.status).toBe(200)
    expect(skillsIdx.headers.get("content-type")).toBe("application/json; charset=utf-8")

    const skillMd = await handleRequest(
      new Request(`${ORIGIN}/.well-known/agent-skills/maskera/SKILL.md`),
      env,
    )
    expect(skillMd.status).toBe(200)
    expect(skillMd.headers.get("content-type")).toBe("text/markdown; charset=utf-8")

    const sitemapRes = await handleRequest(new Request(`${ORIGIN}/sitemap.xml`), env)
    expect(sitemapRes.status).toBe(200)
    expect(sitemapRes.headers.get("content-type")).toBe("application/xml; charset=utf-8")
    expect(sitemapRes.headers.get("x-robots-tag")).toBe("noindex")

    for (const path of ["/indexnow-key.txt", "/speculation-rules.json", "/manifest.webmanifest"]) {
      const res = await handleRequest(new Request(`${ORIGIN}${path}`), env)
      expect(res.status, path).toBe(200)
      expect(res.headers.get("x-robots-tag"), path).toBe("noindex")
    }
  })

  it("redirects every locale-less alias with 308", async () => {
    const { env } = makeEnv()
    for (const [source, destination] of Object.entries(ALIAS_REDIRECTS)) {
      const res = await handleRequest(new Request(`${ORIGIN}${source}`), env)
      expect(res.status, source).toBe(308)
      expect(res.headers.get("location")).toBe(destination)
      assertSecurityHeaders(res)
    }
  })

  it("serves R2 model weights and ONNX runtimes with exact metadata, HEAD and 304", async () => {
    const onnxKey = `models/${modelMeta.directory}/onnx/model_q4.onnx`
    const ortKey = "ort/ort-wasm-simd-threaded.jsep.wasm"
    const payload = new Uint8Array([1, 2, 3, 4])
    const { env, assetCalls, r2Calls } = makeEnv({
      r2: {
        [onnxKey]: { bytes: payload, etag: '"onnx-etag"' },
        [ortKey]: { bytes: payload, etag: '"ort-etag"' },
      },
    })

    const onnxRes = await handleRequest(new Request(`${ORIGIN}/${onnxKey}`), env)
    expect(onnxRes.status).toBe(200)
    expect(onnxRes.headers.get("content-type")).toBe("application/octet-stream")
    expect(onnxRes.headers.get("content-length")).toBe("4")
    expect(onnxRes.headers.get("etag")).toBe('"onnx-etag"')
    expect(onnxRes.headers.get("cache-control")).toBe(IMMUTABLE_CACHE_CONTROL)
    assertSecurityHeaders(onnxRes)
    expect(new Uint8Array(await onnxRes.arrayBuffer())).toEqual(payload)

    const headRes = await handleRequest(new Request(`${ORIGIN}/${ortKey}`, { method: "HEAD" }), env)
    expect(headRes.status).toBe(200)
    expect(headRes.headers.get("content-type")).toBe("application/wasm")
    expect(headRes.headers.get("cache-control")).toBe(ORT_CACHE_CONTROL)
    expect(await headRes.text()).toBe("")

    const notModified = await handleRequest(
      new Request(`${ORIGIN}/${onnxKey}`, { headers: { "if-none-match": '"onnx-etag"' } }),
      env,
    )
    expect(notModified.status).toBe(304)
    assertSecurityHeaders(notModified)

    const postRes = await handleRequest(
      new Request(`${ORIGIN}/${onnxKey}`, { method: "POST" }),
      env,
    )
    expect(postRes.status).toBe(405)
    expect(postRes.headers.get("allow")).toBe("GET, HEAD")
    assertSecurityHeaders(postRes)

    expect(assetCalls).toEqual([])
    expect(onnxRes.headers.get("accept-ranges")).toBeNull()
    expect(r2Calls.map((c) => `${c.op}:${c.key}`)).toEqual([
      `get:${onnxKey}`,
      `head:${ortKey}`,
      `head:${onnxKey}`,
    ])
  })

  it("keeps executable /ort/*.mjs and model metadata in static ASSETS and blocks unallowlisted R2 probes", async () => {
    const configPath = `/models/${modelMeta.directory}/config.json`
    const ortLoaderPath = "/ort/ort-wasm-simd-threaded.jsep.mjs"
    const { env, assetCalls, r2Calls } = makeEnv({
      assets: {
        [configPath]: { body: '{"id2label":{}}', contentType: "application/json" },
        [ortLoaderPath]: { body: "export default {};", contentType: "text/javascript" },
      },
    })

    const cfgRes = await handleRequest(new Request(`${ORIGIN}${configPath}`), env)
    expect(cfgRes.status).toBe(200)
    expect(cfgRes.headers.get("cache-control")).toBe(IMMUTABLE_CACHE_CONTROL)
    assertSecurityHeaders(cfgRes)

    const mjsRes = await handleRequest(new Request(`${ORIGIN}${ortLoaderPath}`), env)
    expect(mjsRes.status).toBe(200)
    expect(mjsRes.headers.get("content-type")).toBe("text/javascript; charset=utf-8")
    expect(mjsRes.headers.get("cache-control")).toBe(ORT_CACHE_CONTROL)
    assertSecurityHeaders(mjsRes)

    // Unallowlisted R2 probes (random/stale model or wasm paths) never hit R2.
    for (const probe of [
      "/models/maskera-sv-ner-v21/onnx/model_q4.onnx",
      "/models/random-nonexistent/onnx/model_q4.onnx",
      "/ort/evil.wasm",
    ]) {
      expect(r2KeyForPathname(probe), probe).toBeNull()
      const probeRes = await handleRequest(new Request(`${ORIGIN}${probe}`), env)
      expect(probeRes.status, probe).toBe(404)
      assertSecurityHeaders(probeRes)
    }

    expect(r2Calls).toEqual([])
    expect(assetCalls).toContain(configPath)
    expect(assetCalls).toContain(ortLoaderPath)
  })

  it("uses R2 head (never get) on cold If-None-Match: * and cancels cached streams on 304/HEAD", async () => {
    const onnxKey = `models/${modelMeta.directory}/onnx/model_q4.onnx`
    const payload = new Uint8Array([9, 8, 7])
    const { env, r2Calls } = makeEnv({
      r2: { [onnxKey]: { bytes: payload, etag: '"v22-etag"' } },
    })

    const coldWildcard = await handleRequest(
      new Request(`${ORIGIN}/${onnxKey}`, { headers: { "if-none-match": "*" } }),
      env,
    )
    expect(coldWildcard.status).toBe(304)
    expect(r2Calls).toEqual([{ op: "head", key: onnxKey }])

    let cancelCount = 0
    const fakeCache = {
      async match() {
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(payload)
          },
          cancel() {
            cancelCount += 1
          },
        })
        return new Response(body, {
          status: 200,
          headers: { ETag: '"v22-etag"', "Content-Type": "application/octet-stream" },
        })
      },
      async put() {},
    }
    const prevCaches = (globalThis as { caches?: unknown }).caches
    ;(globalThis as { caches?: unknown }).caches = { default: fakeCache }
    try {
      const cached304 = await handleRequest(
        new Request(`${ORIGIN}/${onnxKey}`, { headers: { "if-none-match": '"v22-etag"' } }),
        env,
      )
      expect(cached304.status).toBe(304)

      const cachedHead = await handleRequest(
        new Request(`${ORIGIN}/${onnxKey}`, { method: "HEAD" }),
        env,
      )
      expect(cachedHead.status).toBe(200)
      expect(await cachedHead.text()).toBe("")
      expect(cancelCount).toBe(2)
    } finally {
      if (prevCaches === undefined) {
        delete (globalThis as { caches?: unknown }).caches
      } else {
        ;(globalThis as { caches?: unknown }).caches = prevCaches
      }
    }
  })

  it("blocks path traversal on R2 and static routes without touching storage", async () => {
    const { env, assetCalls, r2Calls } = makeEnv()
    for (const badRaw of [
      "/models/../secret",
      "/models/%2e%2e/secret",
      "/models/%252e%252e/secret",
      "/ort/..%2fsecret.wasm",
      "/models/foo\\bar.onnx",
      "/models/a%00b.onnx",
      "/%252e%252e/index.html",
    ]) {
      expect(r2KeyForPathname(badRaw), badRaw).toBeNull()
    }
    for (const badUrlPath of [
      "/models/%252e%252e/secret",
      "/ort/..%2fsecret.wasm",
      "/models/a%00b.onnx",
      "/%252e%252e/index.html",
      "/models/bad%ZZ.onnx",
    ]) {
      const res = await handleRequest(new Request(`${ORIGIN}${badUrlPath}`), env)
      expect(res.status, badUrlPath).toBe(404)
      assertSecurityHeaders(res)
    }
    expect(assetCalls).toEqual([])
    expect(r2Calls).toEqual([])
  })

  it("serves read-only /api/v1/* metadata endpoints with structured JSON errors for bad params, methods and unknown paths", async () => {
    const { env } = makeEnv({
      assets: {
        "/benchmark-release.json": { body: '{"release":"v28"}\n', contentType: "application/json" },
        "/.well-known/mcp/server-card.json": { body: '{"serverInfo":{"name":"maskera-mcp"}}\n' },
        "/.well-known/agent-skills/index.json": { body: '{"skills":[]}\n' },
      },
    })

    for (const path of ["/api/v1/benchmarks", "/api/v1/mcp-card", "/api/v1/skills"]) {
      const res = await handleRequest(new Request(`${ORIGIN}${path}`), env)
      expect(res.status, path).toBe(200)
      expect(res.headers.get("content-type"), path).toBe("application/json; charset=utf-8")
      expect(res.headers.get("link"), path).toContain("</openapi.json>")
      assertSecurityHeaders(res)
    }

    const badFormat = await handleRequest(
      new Request(`${ORIGIN}/api/v1/benchmarks?format=xml`),
      env,
    )
    expect(badFormat.status).toBe(400)
    expect(badFormat.headers.get("content-type")).toBe("application/json; charset=utf-8")
    const badBody = (await badFormat.json()) as { error: { code: string; status: number } }
    expect(badBody.error.code).toBe("invalid_parameter")
    expect(badBody.error.status).toBe(400)

    const postApi = await handleRequest(
      new Request(`${ORIGIN}/api/v1/benchmarks`, { method: "POST" }),
      env,
    )
    expect(postApi.status).toBe(405)
    expect(postApi.headers.get("allow")).toBe("GET, HEAD")
    expect(postApi.headers.get("content-type")).toBe("application/json; charset=utf-8")
    const postBody = (await postApi.json()) as { error: { code: string; status: number } }
    expect(postBody.error.code).toBe("method_not_allowed")
    expect(postBody.error.status).toBe(405)

    const apiRes = await handleRequest(
      new Request(`${ORIGIN}/api/v1/mask`, { headers: { accept: BROWSER } }),
      env,
    )
    expect(apiRes.status).toBe(404)
    expect(apiRes.headers.get("content-type")).toBe("application/json; charset=utf-8")
    assertSecurityHeaders(apiRes)

    const notAcceptable = await handleRequest(
      new Request(`${ORIGIN}/en`, { headers: { accept: "application/json" } }),
      env,
    )
    expect(notAcceptable.status).toBe(406)
    assertSecurityHeaders(notAcceptable)

    const methodRes = await handleRequest(new Request(`${ORIGIN}/`, { method: "POST" }), env)
    expect(methodRes.status).toBe(405)
    assertSecurityHeaders(methodRes)
  })

  it("allows cross-origin embedding for public diagrams, OG cards and icons referenced externally", async () => {
    const repoRoot = resolve(__dirname, "../../..")
    const externalCarriers = [
      "training/maskera-sv-ner-card/README.md",
      "packages/ner/README.md",
      "apps/demo/index.html",
    ]
    const embeddedPaths = new Set<string>()
    for (const relPath of externalCarriers) {
      const content = readFileSync(resolve(repoRoot, relPath), "utf8")
      for (const match of content.matchAll(
        /https:\/\/maskera\.dev(\/[^\s)"'>]+\.(?:svg|png|ico))/gi,
      )) {
        embeddedPaths.add(match[1])
      }
    }
    for (const locale of ["sv", "en"] as const) {
      for (const view of Object.keys(pathsByLocale[locale]) as View[]) {
        embeddedPaths.add(ogImagePath(view, locale))
      }
    }
    expect(embeddedPaths.has("/layers.svg")).toBe(true)
    expect(embeddedPaths.has("/og.png")).toBe(true)
    expect(embeddedPaths.has("/og-en.png")).toBe(true)

    const assets: Record<string, { body: string; contentType: string }> = {
      "/main-loader.js": { body: "console.log(1)", contentType: "text/javascript" },
    }
    for (const path of embeddedPaths) {
      assets[path] = {
        body: path.endsWith(".svg") ? "<svg/>" : "png",
        contentType: path.endsWith(".svg") ? "image/svg+xml" : "image/png",
      }
    }
    const { env } = makeEnv({ assets })

    for (const path of embeddedPaths) {
      const res = await handleRequest(new Request(`${ORIGIN}${path}`), env)
      expect(res.status, path).toBe(200)
      assertSecurityHeaders(res, { "Cross-Origin-Resource-Policy": "cross-origin" })
    }

    // Non-embed static assets keep same-origin CORP.
    const scriptRes = await handleRequest(new Request(`${ORIGIN}/main-loader.js`), env)
    expect(scriptRes.status).toBe(200)
    assertSecurityHeaders(scriptRes)
  })

  it("renders _headers with every security header, cross-origin embed overrides and immutable cache prefix", () => {
    const headersFile = renderCloudflareHeadersFile()
    for (const [key, value] of Object.entries(SECURITY_HEADERS)) {
      expect(headersFile).toContain(`${key}: ${value}`)
    }
    expect(headersFile).toContain(
      "/layers.svg\n  ! Cross-Origin-Resource-Policy\n  Cross-Origin-Resource-Policy: cross-origin",
    )
    expect(headersFile).toContain(
      "/og/*\n  ! Cross-Origin-Resource-Policy\n  Cross-Origin-Resource-Policy: cross-origin",
    )
    expect(headersFile).toContain(`/models/${modelMeta.directory}/*`)
    expect(headersFile).toContain(`Cache-Control: ${IMMUTABLE_CACHE_CONTROL}`)
  })
})

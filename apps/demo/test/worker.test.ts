import { describe, expect, it } from "vitest"
import modelMeta from "../src/model-meta.json"
import { ALIAS_REDIRECTS, markdownPathFor, PAGE_PATHS } from "../src/paths"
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

function assertSecurityHeaders(res: Response) {
  for (const [key, value] of Object.entries(SECURITY_HEADERS)) {
    expect(res.headers.get(key), key).toBe(value)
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
      expect(htmlRes.headers.get("link")).toBe(
        `<${markdownPathFor(page)}>; rel="alternate"; type="text/markdown"`,
      )
      assertSecurityHeaders(htmlRes)
      expect(await htmlRes.text()).toBe(`<html>${page}</html>`)

      const mdRes = await handleRequest(
        new Request(`${ORIGIN}${page}`, { headers: { accept: "text/markdown" } }),
        env,
      )
      expect(mdRes.status, page).toBe(200)
      expect(mdRes.headers.get("content-type")).toBe("text/markdown; charset=utf-8")
      expect(mdRes.headers.get("vary")).toBe("Accept")
      expect(mdRes.headers.get("content-location")).toBe(markdownPathFor(page))
      expect(mdRes.headers.get("link")).toBe(`<${page}>; rel="canonical"; type="text/html"`)
      assertSecurityHeaders(mdRes)
      expect(await mdRes.text()).toBe(`# ${page}\n`)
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
    expect(r2Calls.map((c) => `${c.op}:${c.key}`)).toEqual([
      `get:${onnxKey}`,
      `head:${ortKey}`,
      `get:${onnxKey}`,
    ])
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

  it("answers 404 JSON on /api/*, 406 on impossible Accept, and 405 on POST pages", async () => {
    const { env } = makeEnv()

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

  it("renders _headers with every security header and immutable cache prefix", () => {
    const headersFile = renderCloudflareHeadersFile()
    for (const [key, value] of Object.entries(SECURITY_HEADERS)) {
      expect(headersFile).toContain(`${key}: ${value}`)
    }
    expect(headersFile).toContain(`/models/${modelMeta.directory}/*`)
    expect(headersFile).toContain(`Cache-Control: ${IMMUTABLE_CACHE_CONTROL}`)
  })
})

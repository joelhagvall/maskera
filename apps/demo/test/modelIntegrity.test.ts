import { describe, expect, it } from "vitest"
import { createVerifiedFetch, loadVerifiedModelFiles, sha256Hex } from "../src/model-integrity"
import modelIntegrity from "../src/model-integrity.json"
import ortIntegrity from "../src/ort-integrity.json"

function encode(text: string): Uint8Array {
  return new TextEncoder().encode(text)
}

function makeFakeCacheStorage() {
  const store = new Map<string, Uint8Array>()
  const deleted: string[] = []
  const cache: Cache = {
    async match(req: RequestInfo | URL) {
      const key = typeof req === "string" ? req : req instanceof URL ? req.href : req.url
      const bytes = store.get(key)
      if (!bytes) return undefined
      const copy = new Uint8Array(bytes.byteLength)
      copy.set(bytes)
      return new Response(copy.buffer, { status: 200 })
    },
    async put(req: RequestInfo | URL, res: Response) {
      const key = typeof req === "string" ? req : req instanceof URL ? req.href : req.url
      store.set(key, new Uint8Array(await res.arrayBuffer()))
    },
    async delete(req: RequestInfo | URL) {
      const key = typeof req === "string" ? req : req instanceof URL ? req.href : req.url
      deleted.push(key)
      return store.delete(key)
    },
    async add() {},
    async addAll() {},
    async keys() {
      return []
    },
    async matchAll() {
      return []
    },
  }
  const cachesImpl = {
    async open() {
      return cache
    },
    async delete() {
      return true
    },
    async has() {
      return true
    },
    async keys() {
      return []
    },
    async match() {
      return undefined
    },
  } as unknown as CacheStorage
  return { cachesImpl, store, deleted }
}

describe("demo model & ORT WASM integrity verification", () => {
  it("pins all 6 model files and all 4 ORT WASM binaries in model-integrity.json", () => {
    expect(Object.keys(modelIntegrity.files).sort()).toEqual([
      "config.json",
      "onnx/model_q4.onnx",
      "special_tokens_map.json",
      "tokenizer.json",
      "tokenizer_config.json",
      "vocab.txt",
    ])
    expect(modelIntegrity.files["onnx/model_q4.onnx"]).toBe(modelIntegrity.onnxSha256)
    expect(Object.keys(ortIntegrity).sort()).toEqual([
      "ort-wasm-simd-threaded.asyncify.wasm",
      "ort-wasm-simd-threaded.jsep.wasm",
      "ort-wasm-simd-threaded.jspi.wasm",
      "ort-wasm-simd-threaded.wasm",
    ])
  })

  it("evicts a poisoned Cache Storage entry for config.json and re-fetches verified bytes", async () => {
    const goodCfg = encode('{"id2label":{"0":"O","1":"B-PER"}}')
    const goodOnnx = encode("fake-onnx-weights")
    const files = {
      "config.json": await sha256Hex(goodCfg),
      "onnx/model_q4.onnx": await sha256Hex(goodOnnx),
    }

    const { cachesImpl, store, deleted } = makeFakeCacheStorage()
    // Poison config.json in Cache Storage (e.g. remapped labels to disable NER).
    store.set("/models/test-v1/config.json", encode('{"id2label":{"0":"O","1":"O"}}'))

    const fetchCalls: string[] = []
    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
      fetchCalls.push(url)
      if (url === "/models/test-v1/config.json") {
        const copy = new Uint8Array(goodCfg.byteLength)
        copy.set(goodCfg)
        return new Response(copy.buffer, { status: 200 })
      }
      if (url === "/models/test-v1/onnx/model_q4.onnx") {
        const copy = new Uint8Array(goodOnnx.byteLength)
        copy.set(goodOnnx)
        return new Response(copy.buffer, { status: 200 })
      }
      return new Response("not found", { status: 404 })
    }

    let lastLoaded = 0
    const verified = await loadVerifiedModelFiles({
      cacheName: "test-cache",
      directory: "test-v1",
      files,
      fetchImpl,
      cachesImpl,
      onOnnxLoaded: (n) => {
        lastLoaded = n
      },
    })

    expect(deleted).toEqual(["/models/test-v1/config.json"])
    expect(fetchCalls).toEqual([
      "/models/test-v1/config.json",
      "/models/test-v1/onnx/model_q4.onnx",
    ])
    expect(lastLoaded).toBe(goodOnnx.byteLength)
    expect(verified.get("/models/test-v1/config.json")).toEqual(goodCfg)
  })

  it("rejects tampered model metadata before ONNX Runtime ever parses it", async () => {
    const goodCfg = encode('{"id2label":{"0":"O","1":"B-PER"}}')
    const files = { "config.json": await sha256Hex(goodCfg) }

    const fetchImpl: typeof fetch = async () =>
      new Response(new Uint8Array(encode('{"id2label":{"0":"O"}}')), { status: 200 })

    await expect(
      loadVerifiedModelFiles({
        cacheName: "test-cache",
        directory: "test-v1",
        files,
        fetchImpl,
      }),
    ).rejects.toThrow("model checksum mismatch")
  })

  it("verifies R2-hosted /ort/*.wasm bytes and rejects tampered or unexpected WASM files", async () => {
    const goodWasm = encode("\0asm\x01\0\0\0good")
    const ortWasmHashes = {
      "ort-wasm-simd-threaded.wasm": await sha256Hex(goodWasm),
    }

    const baseFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
      if (url.endsWith("good.wasm") || url.endsWith("ort-wasm-simd-threaded.wasm")) {
        const copy = new Uint8Array(goodWasm.byteLength)
        copy.set(goodWasm)
        return new Response(copy.buffer, { status: 200 })
      }
      return new Response("not found", { status: 404 })
    }

    const verifiedFetch = createVerifiedFetch({
      baseFetch,
      verifiedFiles: new Map(),
      ortWasmHashes,
      origin: "https://maskera.dev",
    })

    const okRes = await verifiedFetch("/ort/ort-wasm-simd-threaded.wasm")
    expect(okRes.status).toBe(200)
    expect(okRes.headers.get("content-type")).toBe("application/wasm")
    expect(new Uint8Array(await okRes.arrayBuffer())).toEqual(goodWasm)

    await expect(verifiedFetch("/ort/unexpected.wasm")).rejects.toThrow("unexpected ORT WASM asset")

    const tamperedFetch = createVerifiedFetch({
      baseFetch: async () => new Response(new Uint8Array(encode("tampered-wasm")), { status: 200 }),
      verifiedFiles: new Map(),
      ortWasmHashes,
      origin: "https://maskera.dev",
    })
    await expect(tamperedFetch("/ort/ort-wasm-simd-threaded.wasm")).rejects.toThrow(
      "ORT WASM checksum mismatch",
    )
  })
})

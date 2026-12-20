import modelIntegrity from "./model-integrity.json"
import modelMeta from "./model-meta.json"
import ortIntegrity from "./ort-integrity.json"
import { contentTypeForPath } from "./site-headers"

export type IntegrityManifest = {
  onnxSha256: string
  files?: Record<string, string>
}

function defaultModelFiles(): Record<string, string> {
  const manifest = modelIntegrity as IntegrityManifest
  return manifest.files ?? { "onnx/model_q4.onnx": manifest.onnxSha256 }
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  if (
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
  ) {
    return bytes.buffer
  }
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return copy.buffer
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", toArrayBuffer(bytes))
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("")
}

const MAX_PREALLOC_BYTES = 200_000_000

async function readResponseWithProgress(
  res: Response,
  onLoaded?: (loaded: number) => void,
  fallbackSizeHint?: number,
): Promise<Uint8Array> {
  if (!res.body || !onLoaded) {
    const buf = new Uint8Array(await res.arrayBuffer())
    onLoaded?.(buf.byteLength)
    return buf
  }
  const contentLength = Number(res.headers.get("content-length"))
  const hintedLength =
    Number.isInteger(contentLength) && contentLength > 0
      ? contentLength
      : fallbackSizeHint && Number.isInteger(fallbackSizeHint) && fallbackSizeHint > 0
        ? fallbackSizeHint
        : 0
  const preallocSize = hintedLength > 0 && hintedLength <= MAX_PREALLOC_BYTES ? hintedLength : 0
  const reader = res.body.getReader()
  let direct: Uint8Array | null = preallocSize > 0 ? new Uint8Array(preallocSize) : null
  let chunks: Uint8Array[] | null = direct ? null : []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value && value.byteLength > 0) {
        if (direct) {
          if (total + value.byteLength <= direct.byteLength) {
            direct.set(value, total)
            total += value.byteLength
            onLoaded(total)
            continue
          }
          // Stream exceeded Content-Length: spill safely into chunks without losing bytes.
          chunks = total > 0 ? [direct.subarray(0, total), value] : [value]
          direct = null
        } else if (chunks) {
          chunks.push(value)
        }
        total += value.byteLength
        onLoaded(total)
      }
    }
  } finally {
    reader.releaseLock()
  }
  if (direct) {
    return total === direct.byteLength ? direct : direct.slice(0, total)
  }
  const combined = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks ?? []) {
    combined.set(chunk, offset)
    offset += chunk.byteLength
  }
  return combined
}

export interface LoadVerifiedModelOptions {
  cacheName: string
  directory?: string
  files?: Record<string, string>
  fetchImpl?: typeof fetch
  cachesImpl?: CacheStorage
  onOnnxLoaded?: (loaded: number) => void
}

/**
 * Fetches (or reads from Cache Storage) and SHA-256 verifies every model file
 * BEFORE ONNX Runtime or the tokenizer parses a single byte. If a Cache Storage
 * entry fails verification, it is evicted and re-fetched with cache: "no-store".
 */
export async function loadVerifiedModelFiles(
  options: LoadVerifiedModelOptions,
): Promise<Map<string, Uint8Array>> {
  const directory = options.directory ?? modelMeta.directory
  const files = options.files ?? defaultModelFiles()
  const fetchFn = options.fetchImpl ?? globalThis.fetch.bind(globalThis)
  const cacheStorage = options.cachesImpl ?? (typeof caches !== "undefined" ? caches : undefined)
  const cache = cacheStorage
    ? await cacheStorage.open(options.cacheName).catch(() => undefined)
    : undefined

  const verified = new Map<string, Uint8Array>()
  const entries = Object.entries(files).map(([relPath, expectedHex]) => ({
    relPath,
    expectedHex,
    urlPath: `/models/${directory}/${relPath}`,
    isOnnx: relPath.endsWith(".onnx"),
  }))

  // Phase 1: check Cache Storage and verify SHA-256 in parallel for all files.
  const cachedResults = await Promise.all(
    entries.map(async (entry) => {
      if (!cache) return undefined
      const cached = await cache.match(entry.urlPath).catch(() => undefined)
      if (!cached?.ok) return undefined
      const candidate = new Uint8Array(await cached.arrayBuffer())
      if ((await sha256Hex(candidate)) === entry.expectedHex) {
        if (entry.isOnnx) options.onOnnxLoaded?.(candidate.byteLength)
        return candidate
      }
      await cache.delete(entry.urlPath).catch(() => {})
      return undefined
    }),
  )

  // Phase 2: fetch any uncached/evicted files in parallel (initiating requests in
  // manifest order so callers/tests observe deterministic fetch ordering).
  const resolved = await Promise.all(
    entries.map(async (entry, idx) => {
      const hit = cachedResults[idx]
      if (hit) return hit
      const res = await fetchFn(entry.urlPath, { cache: "no-store" })
      if (!res.ok) throw new Error(`integrity fetch failed for ${entry.urlPath}: ${res.status}`)
      const bytes = await readResponseWithProgress(
        res,
        entry.isOnnx ? options.onOnnxLoaded : undefined,
        entry.isOnnx ? modelMeta.onnxBytes : undefined,
      )
      const actualHex = await sha256Hex(bytes)
      if (actualHex !== entry.expectedHex) {
        throw new Error(`model checksum mismatch for ${entry.urlPath}`)
      }
      if (cache) {
        const contentType = contentTypeForPath(entry.urlPath) ?? "application/octet-stream"
        // Persist verified bytes to Cache Storage asynchronously so session
        // initialization does not block on disk writes; quota errors are ignored.
        void cache
          .put(
            entry.urlPath,
            new Response(toArrayBuffer(bytes), {
              status: 200,
              headers: {
                "Content-Type": contentType,
                "Content-Length": String(bytes.byteLength),
              },
            }),
          )
          .catch(() => {})
      }
      return bytes
    }),
  )

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]
    const bytes = resolved[i]
    if (entry && bytes) verified.set(entry.urlPath, bytes)
  }

  return verified
}

/**
 * Wraps `fetch` so every verified model file is served from the in-memory
 * verified buffer (preventing parse-before-verify and TOCTOU) and every R2
 * `/ort/*.wasm` binary is SHA-256 verified before WebAssembly compiles it.
 */
export function createVerifiedFetch(options: {
  baseFetch: typeof fetch
  verifiedFiles: Map<string, Uint8Array>
  ortWasmHashes?: Record<string, string>
  origin?: string
}): typeof fetch {
  const ortWasmMap = new Map(
    Object.entries(options.ortWasmHashes ?? (ortIntegrity as Record<string, string>)),
  )
  const origin =
    options.origin ??
    (typeof self !== "undefined" && self.location ? self.location.origin : "https://maskera.dev")

  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    let pathname: string
    try {
      pathname = new URL(rawUrl, origin).pathname
    } catch {
      return options.baseFetch(input, init)
    }

    const verifiedBytes = options.verifiedFiles.get(pathname)
    if (verifiedBytes) {
      const method = (
        init?.method ?? (input instanceof Request ? input.method : "GET")
      ).toUpperCase()
      const contentType = contentTypeForPath(pathname) ?? "application/octet-stream"
      const headers = {
        "Content-Type": contentType,
        "Content-Length": String(verifiedBytes.byteLength),
      }
      if (method === "HEAD") {
        return new Response(null, { status: 200, headers })
      }
      return new Response(toArrayBuffer(verifiedBytes), { status: 200, headers })
    }

    if (pathname.startsWith("/ort/") && pathname.endsWith(".wasm")) {
      const filename = pathname.slice("/ort/".length)
      const expectedHex = ortWasmMap.get(filename)
      if (!expectedHex) {
        throw new Error(`unexpected ORT WASM asset: ${pathname}`)
      }
      const res = await options.baseFetch(input, init)
      if (!res.ok) return res
      const bytes = new Uint8Array(await res.arrayBuffer())
      const actualHex = await sha256Hex(bytes)
      if (actualHex !== expectedHex) {
        throw new Error(`ORT WASM checksum mismatch for ${pathname}`)
      }
      return new Response(toArrayBuffer(bytes), {
        status: 200,
        headers: {
          "Content-Type": "application/wasm",
          "Content-Length": String(bytes.byteLength),
        },
      })
    }

    return options.baseFetch(input, init)
  }
}

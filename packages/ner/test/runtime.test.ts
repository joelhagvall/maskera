import { createHash } from "node:crypto"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { sha256Hex } from "../src/chunking"
import {
  createNerRecognizer,
  MASKERA_SV_NER_MODEL,
  MASKERA_SV_NER_REVISION,
  type NerProgressEvent,
} from "../src/index"

interface MockPipelineOptions {
  cache_dir?: string
  device?: string
  revision?: string
  local_files_only?: boolean
  session_options?: Record<string, unknown>
  progress_callback?: (progress: unknown) => void
}

const transformers = vi.hoisted(() => {
  const env: Record<string, unknown> = {}
  const pipeline = vi.fn(async (_task: string, _model: string, _options?: MockPipelineOptions) => {
    const pipe = vi.fn(async () => []) as ReturnType<typeof vi.fn> & {
      tokenizer?: { encode: (text: string) => number[] }
    }
    pipe.tokenizer = { encode: () => [] }
    return pipe
  })
  return { env, pipeline }
})

vi.mock("@huggingface/transformers", () => transformers)

beforeEach(() => {
  for (const key of Object.keys(transformers.env)) delete transformers.env[key]
  transformers.pipeline.mockClear()
})

describe("Transformers runtime integration", () => {
  it("defaults Node inference to CPU and honours an explicit device", async () => {
    await createNerRecognizer().ready
    expect(transformers.pipeline.mock.calls[0]?.[2]?.device).toBe("cpu")

    transformers.pipeline.mockClear()
    await createNerRecognizer({ device: "wasm" }).ready
    expect(transformers.pipeline.mock.calls[0]?.[2]?.device).toBe("wasm")
  })

  // Without a revision Transformers.js resolves `main`, so the Hub decides
  // which weights run inside an already-released version of maskera.
  it("pins maskera's own model to an immutable Hub commit", async () => {
    await createNerRecognizer().ready
    expect(transformers.pipeline.mock.calls[0]?.[2]?.revision).toBe(MASKERA_SV_NER_REVISION)
    expect(MASKERA_SV_NER_REVISION).toMatch(/^[0-9a-f]{40}$/)
  })

  it("leaves a third-party model on the Transformers.js default revision", async () => {
    // maskera's sha names a commit in maskera's repo; sending it to someone
    // else's would request a revision that repo has never had.
    await createNerRecognizer({ model: "Xenova/bert-base-NER" }).ready
    expect(transformers.pipeline.mock.calls[0]?.[2]?.revision).toBeUndefined()
  })

  it("honours an explicit revision, including opting back into main", async () => {
    await createNerRecognizer({ revision: "main" }).ready
    expect(transformers.pipeline.mock.calls[0]?.[2]?.revision).toBe("main")

    transformers.pipeline.mockClear()
    await createNerRecognizer({ model: "Xenova/bert-base-NER", revision: "v2" }).ready
    expect(transformers.pipeline.mock.calls[0]?.[2]?.revision).toBe("v2")
  })

  it("uses coarse progress for self-hosted models by default", async () => {
    const events: NerProgressEvent[] = []

    await createNerRecognizer({
      model: "maskera-sv-ner-v19",
      localModelPath: "/models/",
      allowRemoteModels: false,
      onProgress: (event) => events.push(event),
    }).ready

    expect(transformers.pipeline).toHaveBeenCalledTimes(1)
    const pipelineOptions = transformers.pipeline.mock.calls[0]?.[2]
    expect(pipelineOptions?.progress_callback).toBeUndefined()
    expect(events).toEqual([
      { status: "initiate", name: "maskera-sv-ner-v19", progress: 0 },
      { status: "ready", name: "maskera-sv-ner-v19", progress: 100 },
    ])
  })

  it("allows patched runtimes to opt in to native local progress", async () => {
    const onProgress = vi.fn()

    await createNerRecognizer({
      localModelPath: "/models/",
      nativeLocalProgress: true,
      onProgress,
    }).ready

    const pipelineOptions = transformers.pipeline.mock.calls[0]?.[2]
    expect(pipelineOptions?.progress_callback).toBeTypeOf("function")
    expect(onProgress).not.toHaveBeenCalled()
  })

  it("redirects Yarn PnP's read-only virtual cache", async () => {
    transformers.env.cacheDir = "/node_modules/@huggingface/transformers/.cache/"

    await createNerRecognizer().ready

    expect(transformers.env.cacheDir).toBe(`${process.cwd()}/.cache/transformers`)
  })

  it("honours an explicit cache directory in env and pipeline options", async () => {
    // Project-local, not /tmp: a world-writable cache dir lets another local
    // user swap the model files (verifyModelIntegrity only covers the pinned
    // default model). This path is only asserted, never touched.
    const cacheDir = `${process.cwd()}/.cache/maskera-test-cache-dir`
    await createNerRecognizer({ cacheDir }).ready

    expect(transformers.env.cacheDir).toBe(cacheDir)
    expect(transformers.pipeline.mock.calls[0]?.[2]?.cache_dir).toBe(cacheDir)
  })

  it("reports a model-loading error without claiming the peer is missing", async () => {
    transformers.pipeline.mockRejectedValueOnce(new Error("model response was invalid"))

    await expect(createNerRecognizer().ready).rejects.toThrow(
      'maskera: failed to load model "joelhagvall/maskera-sv-ner".\nError: model response was invalid',
    )
  })

  it("rejects an invalid minScore instead of silently dropping every detection", () => {
    // `avg >= NaN` is always false: a NaN threshold would silently drop ALL
    // model detections, which is fail-open for PII. Throw instead.
    expect(() => createNerRecognizer({ minScore: Number.NaN })).toThrow(
      /minScore must be a finite number between 0 and 1/,
    )
    expect(() => createNerRecognizer({ minScore: -0.1 })).toThrow(/minScore/)
    expect(() => createNerRecognizer({ minScore: 1.5 })).toThrow(/minScore/)
    expect(() => createNerRecognizer({ minScore: Number.POSITIVE_INFINITY })).toThrow(/minScore/)
    expect(() => createNerRecognizer({ minScore: 0 })).not.toThrow()
    expect(() => createNerRecognizer({ minScore: 1 })).not.toThrow()
  })

  it("starts no load at construction, so an unused recognizer cannot crash the process", async () => {
    // An eagerly started load that rejects while the consumer never awaits
    // `ready` is an unhandled rejection, and Node >= 15 crashes the whole
    // process on those. With the lazy getter nothing exists to reject: no
    // load starts until `ready` is accessed or detect() is called.
    const recognizer = createNerRecognizer()
    expect(transformers.pipeline).not.toHaveBeenCalled()
    // Give any stray microtask a chance to reject; vitest fails the run on
    // unhandled rejections, so reaching the end clean IS the assertion.
    await new Promise((resolve) => setTimeout(resolve, 10))
    transformers.pipeline.mockRejectedValueOnce(new Error("boom"))
    await expect(recognizer.ready).rejects.toThrow("maskera: failed to load model")
  })

  it("surfaces a load failure through detect() as a controlled rejection", async () => {
    transformers.pipeline.mockRejectedValueOnce(new Error("boom"))
    await expect(createNerRecognizer().detect("hej")).rejects.toThrow(
      'maskera: failed to load model "joelhagvall/maskera-sv-ner".',
    )
  })

  it("rejects a path-traversal revision, accepts shas and branch names", async () => {
    // The revision is interpolated verbatim into Transformers.js's cache key
    // and path.join normalises "..", so an unvalidated revision is a
    // read/write primitive outside the cache directory.
    for (const bad of ["../../../../etc/x", "..", "/abs/path", "a\\b", "refs/../x", ""]) {
      expect(() => createNerRecognizer({ revision: bad })).toThrow(/invalid revision/)
    }
    await createNerRecognizer({ revision: "b1aa7e799fa4839f8668dda691e893706e971523" }).ready
    expect(transformers.pipeline.mock.calls[0]?.[2]?.revision).toBe(
      "b1aa7e799fa4839f8668dda691e893706e971523",
    )
    transformers.pipeline.mockClear()
    await createNerRecognizer({ revision: "refs/convert/parquet" }).ready
    expect(transformers.pipeline.mock.calls[0]?.[2]?.revision).toBe("refs/convert/parquet")
  })

  it("refuses to load when a cached pinned-model file fails its sha256 check", async () => {
    // The revision pin controls WHAT is downloaded; Transformers.js's
    // FileCache then trusts any file that merely EXISTS. Plant a tampered
    // file where the pinned revision's weights would live: load must fail
    // closed BEFORE the bytes reach the (mocked) pipeline.
    const dir = await mkdtemp(join(tmpdir(), "maskera-integrity-"))
    try {
      const modelDir = join(dir, MASKERA_SV_NER_MODEL, MASKERA_SV_NER_REVISION, "onnx")
      await mkdir(modelDir, { recursive: true })
      await writeFile(join(modelDir, "model_q4.onnx"), "not the real weights")

      await expect(createNerRecognizer({ cacheDir: dir }).ready).rejects.toThrow(
        /model integrity check failed/,
      )
      expect(transformers.pipeline).not.toHaveBeenCalled()

      // The check is opt-out-able, and never applies to third-party models:
      // they have no digest map, so the same tampered bytes pass through.
      await createNerRecognizer({ cacheDir: dir, verifyModelIntegrity: false }).ready
      expect(transformers.pipeline).toHaveBeenCalledTimes(1)
      await createNerRecognizer({ cacheDir: dir, model: "Xenova/bert-base-NER" }).ready
      expect(transformers.pipeline).toHaveBeenCalledTimes(2)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("skips ONNX inference for letterless chunks and reuses the zero-PII chunk cache", async () => {
    const pipeCalls: string[] = []
    transformers.pipeline.mockImplementationOnce(async () => {
      const pipe = vi.fn(async (chunk: string) => {
        pipeCalls.push(chunk)
        const idx = chunk.indexOf("Anna")
        if (idx < 0) return []
        return [{ entity: "B-PER", word: "Anna", index: 1, start: idx, end: idx + 4, score: 0.99 }]
      }) as ReturnType<typeof vi.fn> & {
        tokenizer?: { encode: (text: string) => number[] }
      }
      // Mirror Transformers.js's class-method tokenizer where `encode` reads
      // `this`, so extracting an unbound method fails fast in unit tests.
      pipe.tokenizer = {
        _bound: true,
        encode(this: { _bound?: boolean }, s: string) {
          if (!this?._bound)
            throw new TypeError("Cannot read properties of undefined (reading '_tokenizer')")
          return new Array(Math.ceil(s.length / 4) + 2).fill(0)
        },
      } as { encode: (text: string) => number[] }
      return pipe
    })

    const recognizer = createNerRecognizer()
    // No letters -> never invokes the model
    expect(await recognizer.detect("19900101-2385 / 070-174 06 58")).toEqual([])
    expect(pipeCalls).toHaveLength(0)

    // First call runs the model; second identical call hits the zero-PII chunk cache
    const first = await recognizer.detect("Kontakta Anna idag.")
    const second = await recognizer.detect("Kontakta Anna idag.")
    expect(first).toEqual([{ start: 9, end: 13, value: "Anna", label: "NAMN" }])
    expect(second).toEqual(first)
    expect(pipeCalls).toHaveLength(1)

    // Multi-paragraph document exceeding MAX_TOKENS: editing only the last
    // paragraph reuses cached prefix chunks and only invokes the model on the
    // modified tail chunk.
    pipeCalls.length = 0
    const paraA = `${"Vanlig svensk text om projektet utan namn. ".repeat(35)}Anna är med.`
    const paraB = `${"Ytterligare text om budget och planering. ".repeat(35)}Slut.`
    const paraC1 = "Sista stycket med Anna först."
    const paraC2 = "Sista stycket med Anna ändrat."

    await recognizer.detect(`${paraA}\n\n${paraB}\n\n${paraC1}`)
    const initialCalls = pipeCalls.length
    expect(initialCalls).toBeGreaterThanOrEqual(2)

    pipeCalls.length = 0
    const edited = await recognizer.detect(`${paraA}\n\n${paraB}\n\n${paraC2}`)
    expect(pipeCalls).toHaveLength(1)
    expect(pipeCalls[0]).toContain("ändrat")
    expect(edited.filter((d) => d.value === "Anna")).toHaveLength(2)
  })

  it("falls back to wasm when browser device=auto fails to initialize", async () => {
    const origVersions = process.versions
    vi.stubGlobal("process", { ...process, versions: {} })
    try {
      transformers.pipeline.mockRejectedValueOnce(new Error("WebGPU adapter unavailable"))
      await createNerRecognizer().ready
      expect(transformers.pipeline).toHaveBeenCalledTimes(2)
      expect(transformers.pipeline.mock.calls[0]?.[2]?.device).toBe("auto")
      expect(transformers.pipeline.mock.calls[1]?.[2]?.device).toBe("wasm")
    } finally {
      vi.stubGlobal("process", { ...process, versions: origVersions })
    }
  })

  it("binds tokenizer.decode before enrichWithOffsets so this-dependent tokenizers pin duplicate spans", async () => {
    const pieces = ["", "Ring", "Anna", ".", "Anna", "är", "sjuk", ".", ""]
    transformers.pipeline.mockImplementationOnce(async () => {
      const pipe = vi.fn(async () => [
        { entity: "B-PER", score: 0.99, index: 4, word: "Anna" },
      ]) as ReturnType<typeof vi.fn> & {
        tokenizer?: {
          _bound: boolean
          encode: (text: string) => number[]
          decode: (ids: number[]) => string
        }
      }
      pipe.tokenizer = {
        _bound: true,
        encode(this: { _bound?: boolean }) {
          if (!this?._bound) throw new TypeError("unbound encode")
          return pieces.map((_, idx) => idx)
        },
        decode(this: { _bound?: boolean }, ids: number[]) {
          if (!this?._bound)
            throw new TypeError("Cannot read properties of undefined (reading 'decode_single')")
          return ids.map((id) => pieces[id] ?? "").join("")
        },
      }
      return pipe
    })

    const recognizer = createNerRecognizer()
    const hits = await recognizer.detect("Ring Anna. Anna är sjuk.")
    expect(hits).toEqual([{ start: 11, end: 15, value: "Anna", label: "NAMN" }])
  })

  it("hashes only the active dtype ONNX file and honours allowLocalModels=false", async () => {
    const dir = await mkdtemp(join(tmpdir(), "maskera-dtype-scope-"))
    try {
      const modelDir = join(dir, MASKERA_SV_NER_MODEL, MASKERA_SV_NER_REVISION, "onnx")
      await mkdir(modelDir, { recursive: true })
      // Tamper an unused dtype file (q8) while loading q4: only the active
      // dtype's ONNX artifact is hashed, avoiding 100+ MB of redundant I/O.
      await writeFile(join(modelDir, "model_quantized.onnx"), "not the q8 weights")

      await createNerRecognizer({ cacheDir: dir, dtype: "q4" }).ready
      expect(transformers.pipeline).toHaveBeenCalledTimes(1)
      expect(transformers.pipeline.mock.calls[0]?.[1]).toBe(MASKERA_SV_NER_MODEL)
      expect(transformers.pipeline.mock.calls[0]?.[2]?.local_files_only).toBeUndefined()

      // Loading q8 against the same tampered file must still fail closed.
      await expect(createNerRecognizer({ cacheDir: dir, dtype: "q8" }).ready).rejects.toThrow(
        /model integrity check failed/,
      )

      // allowLocalModels: false must never force local_files_only: true.
      transformers.pipeline.mockClear()
      await createNerRecognizer({
        cacheDir: dir,
        dtype: "q4",
        allowLocalModels: false,
        allowRemoteModels: true,
      }).ready
      expect(transformers.pipeline.mock.calls[0]?.[2]?.local_files_only).toBeUndefined()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("sets default Node CPU session_options and honours sessionOptions overrides", async () => {
    await createNerRecognizer().ready
    const defOpts = transformers.pipeline.mock.calls[0]?.[2]?.session_options
    expect(defOpts?.interOpNumThreads).toBe(1)
    expect(typeof defOpts?.intraOpNumThreads).toBe("number")
    expect((defOpts?.intraOpNumThreads as number) >= 1).toBe(true)
    expect((defOpts?.intraOpNumThreads as number) <= 8).toBe(true)

    transformers.pipeline.mockClear()
    await createNerRecognizer({
      sessionOptions: { intraOpNumThreads: 3, graphOptimizationLevel: "all" },
    }).ready
    expect(transformers.pipeline.mock.calls[0]?.[2]?.session_options).toEqual({
      interOpNumThreads: 1,
      intraOpNumThreads: 3,
      graphOptimizationLevel: "all",
    })
  })

  it("batches paragraphs via direct pipe.model, disposes logits, caches whole docs and edit tails", async () => {
    class MockTensor {
      public readonly type: string
      public readonly data: BigInt64Array | Float32Array | Int32Array
      public readonly dims: number[]
      constructor(type: string, data: BigInt64Array | Float32Array | Int32Array, dims: number[]) {
        this.type = type
        this.data = data
        this.dims = dims
      }
    }
    const vocab = [
      "[PAD]",
      "[CLS]",
      "[SEP]",
      "Stycke",
      "ett",
      "två",
      "tre",
      "med",
      "Anna",
      "Erik",
      "nytt",
      "text",
    ]
    const wordToId = new Map(vocab.map((w, i) => [w, i]))
    const batchDims: Array<[number, number]> = []
    let disposeCount = 0
    let encodeCount = 0

    const tMod = transformers as Record<string, unknown>
    tMod.Tensor = MockTensor
    try {
      transformers.pipeline.mockImplementationOnce(async () => {
        const pipe = vi.fn(async () => {
          throw new Error("should use direct pipe.model fast path")
        }) as ReturnType<typeof vi.fn> & {
          model?: unknown
          tokenizer?: {
            encode: (text: string) => number[]
            decode: (ids: number[]) => string
            pad_token_id: number
          }
        }
        pipe.tokenizer = {
          pad_token_id: 0,
          encode(s: string) {
            encodeCount++
            const words = s.split(/\s+/).filter(Boolean)
            return [1, ...words.map((w) => wordToId.get(w) ?? 11), 2]
          },
          decode(ids: number[]) {
            return ids.map((id) => (id <= 2 ? "" : (vocab[id] ?? "text"))).join("")
          },
        }
        const model = async (inputs: { input_ids: MockTensor; attention_mask?: MockTensor }) => {
          const [bs, seq] = inputs.input_ids.dims as [number, number]
          batchDims.push([bs, seq])
          // Yield a microtask so concurrent single-chunk calls test scratch-buffer safety.
          await Promise.resolve()
          const nLab = 2
          const logitsData = new Float32Array(bs * seq * nLab)
          const idData = inputs.input_ids.data as BigInt64Array
          for (let b = 0; b < bs; b++) {
            for (let j = 0; j < seq; j++) {
              const id = Number(idData[b * seq + j])
              const off = (b * seq + j) * nLab
              if (id === 8 || id === 9) {
                logitsData[off] = 0
                logitsData[off + 1] = 8
              } else {
                logitsData[off] = 8
                logitsData[off + 1] = 0
              }
            }
          }
          return {
            logits: {
              dims: [bs, seq, nLab],
              data: logitsData,
              dispose: () => {
                disposeCount++
              },
            },
          }
        }
        ;(model as unknown as Record<string, unknown>).config = {
          id2label: { 0: "O", 1: "B-PER" },
          pad_token_id: 0,
        }
        ;(model as unknown as Record<string, unknown>).sessions = {
          model: { inputNames: ["input_ids", "attention_mask", "token_type_ids"] },
        }
        pipe.model = model
        return pipe
      })

      const recognizer = createNerRecognizer()
      const p1 = "Stycke ett text text text med Anna text"
      const p2 = "Stycke två text text text med Erik text"
      const p3 = "Stycke tre text text text med Anna text"
      const p3Edited = "Stycke tre nytt text text med Erik text"
      const doc = `${p1}\n\n${p2}\n\n${p3}`

      const res1 = await recognizer.detect(doc)
      expect(res1.map((d) => d.value)).toEqual(["Anna", "Erik", "Anna"])
      // All 3 equal-length paragraphs batched into a single [3, seq] forward pass
      expect(batchDims).toEqual([[3, 10]])
      expect(disposeCount).toBe(1)

      // Whole-document zero-PII LRU hit skips both encode and model inference
      const encodesAfterFirst = encodeCount
      const resCached = await recognizer.detect(doc)
      expect(resCached).toEqual(res1)
      expect(encodeCount).toBe(encodesAfterFirst)
      expect(batchDims).toHaveLength(1)

      // Editing only the tail paragraph reuses p1 and p2 from paragraph cache without re-encoding them
      const resEdited = await recognizer.detect(`${p1}\n\n${p2}\n\n${p3Edited}`)
      expect(resEdited.map((d) => d.value)).toEqual(["Anna", "Erik", "Erik"])
      expect(batchDims).toHaveLength(2)
      expect(batchDims[1]?.[0]).toBe(1)
      expect(encodeCount).toBe(encodesAfterFirst + 1)
      expect(disposeCount).toBe(2)

      // Concurrent single-chunk calls coalesce into a single batched forward pass
      const [cA, cB] = await Promise.all([
        recognizer.detect("Stycke ett med Anna"),
        recognizer.detect("Stycke två med Erik"),
      ])
      expect(cA.map((d) => d.value)).toEqual(["Anna"])
      expect(cB.map((d) => d.value)).toEqual(["Erik"])
      expect(batchDims[2]?.[0]).toBe(2)
      expect(disposeCount).toBe(3)
    } finally {
      delete tMod.Tensor
    }
  })

  it("matches Node SHA-256 across block boundaries, UTF-8, and scratch reuse", () => {
    const samples = [
      "",
      "a",
      "a".repeat(55),
      "a".repeat(56),
      "a".repeat(64),
      "ÅÄÖ åäö Kontakta Anna Svensson på Påhittsgatan 12 i Göteborg!",
      "x".repeat(5000),
      "short again after scratch growth",
    ]
    for (const s of samples) {
      const expected = createHash("sha256").update(s).digest("hex")
      expect(sha256Hex(s)).toBe(expected)
    }
  })
})

import type { Detection, PiiLabel } from "@maskera/core"
import {
  endsAtSentenceBoundary,
  sha256Hex,
  skipSpaces,
  snapChunkEnd,
  snapOverlapStart,
  splitParagraphSpans,
  splitPoint,
} from "./chunking"
import { DEFAULT_DENYLIST, defaultLabelMap, type LabelMap, LETTER } from "./constants"
import { MASKERA_SV_NER_SHA256 } from "./model-hashes"
import { applyDenylist, enrichWithOffsets, reconstruct } from "./reconstruct"

export interface NerProgressEvent {
  status: string
  name?: string
  file?: string
  progress?: number
  loaded?: number
  total?: number
  [key: string]: unknown
}

export interface NerOptions {
  /** Hugging Face model id. DEVELOPER-ONLY config. */
  model?: string
  /** Hub revision pin. DEVELOPER-ONLY config. */
  revision?: string
  /** Quantization dtype passed to Transformers.js. Default: `"q4"`. */
  dtype?: string
  /** Backend. Default: `"cpu"` on Node, `"auto"` in browser. */
  device?: "wasm" | "webgpu" | "cpu" | "auto"
  /** Drop predictions below this confidence. Default: `0.5`. */
  minScore?: number
  /** Whole-surface words to drop (case-insensitive), or `null` to disable. */
  denylist?: Iterable<string> | null
  /** Map raw model entity groups to maskera labels. */
  labelMap?: LabelMap
  /** Progress callback while the model loads. */
  onProgress?: (progress: NerProgressEvent) => void
  /** Base URL/path for self-hosted models (process-global in Transformers.js). */
  localModelPath?: string
  /** Transformers.js cache directory (must be writable only by current user). */
  cacheDir?: string
  /** Process-global `env.allowRemoteModels`. */
  allowRemoteModels?: boolean
  /** Process-global `env.allowLocalModels`. */
  allowLocalModels?: boolean
  /** Forward native per-byte progress for self-hosted models. Default: `false`. */
  nativeLocalProgress?: boolean
  /** Verify SHA-256 digests of cached pinned model files on Node. Default: `true`. */
  verifyModelIntegrity?: boolean
  /** Max entries in zero-PII chunk span cache. Default: `256`. `0` disables caching. */
  maxCacheEntries?: number
}

export interface NerRecognizer {
  /** Lazy load promise: resolves once ready, rejects on load error. */
  readonly ready: Promise<void>
  /** Run the model and return maskera-compatible detections. */
  detect(text: string): Promise<Detection[]>
}

const DTYPE_ONNX_FILE: Readonly<Record<string, string>> = {
  q4: "onnx/model_q4.onnx",
  q8: "onnx/model_quantized.onnx",
  fp32: "onnx/model.onnx",
}

const MAX_TOKENS = 480

type CachedChunkSpan = { readonly start: number; readonly end: number; readonly label: PiiLabel }
type PipeTokenizer = {
  encode?: (s: string) => ArrayLike<number>
  decode?: (ids: number[], options?: { skip_special_tokens?: boolean }) => string
}

export function createNerRecognizerWithDefaults(
  defaultModel: string,
  pinnedRevision: string,
  options: NerOptions = {},
): NerRecognizer {
  const runtimeProcess = (
    globalThis as typeof globalThis & { process?: { versions?: { node?: string } } }
  ).process
  const defaultDevice = runtimeProcess?.versions?.node ? "cpu" : "auto"
  const {
    model = defaultModel,
    revision = model === defaultModel ? pinnedRevision : undefined,
    dtype = "q4",
    device = defaultDevice,
    minScore = 0.5,
    labelMap = defaultLabelMap,
    denylist = DEFAULT_DENYLIST,
    onProgress,
    localModelPath,
    cacheDir,
    allowRemoteModels,
    allowLocalModels,
    nativeLocalProgress = false,
    verifyModelIntegrity = true,
    maxCacheEntries = 256,
  } = options
  const cacheLimit = Math.max(0, Math.floor(maxCacheEntries))

  if (!Number.isFinite(minScore) || minScore < 0 || minScore > 1) {
    throw new Error(`maskera: minScore must be a finite number between 0 and 1, got ${minScore}`)
  }

  if (
    revision !== undefined &&
    (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(revision) ||
      revision.includes("..") ||
      revision.includes("\\"))
  ) {
    throw new Error(
      `maskera: invalid revision "${revision}": expected a Hub commit sha, tag or branch name ` +
        `(letters, digits, ".", "_", "-", "/"; no ".." or "\\", no leading "/").`,
    )
  }

  const denySet = denylist === null ? null : new Set(Array.from(denylist, (w) => w.toLowerCase()))
  let pipePromise: Promise<import("@huggingface/transformers").TokenClassificationPipeline> | null =
    null

  const withCause = (message: string, cause: unknown): Error => {
    const error = new Error(`${message}\n${String(cause)}`) as Error & { cause?: unknown }
    error.cause = cause
    return error
  }

  const configureCache = (transformersEnv: Record<string, unknown>): void => {
    if (cacheDir !== undefined) {
      transformersEnv.cacheDir = cacheDir
      return
    }
    const current = transformersEnv.cacheDir
    const normalized = typeof current === "string" ? current.replaceAll("\\", "/") : ""
    const isVirtualReadOnly =
      normalized.startsWith("/node_modules/") || normalized.includes(".zip/node_modules/")
    const proc = (globalThis as typeof globalThis & { process?: { cwd?: () => string } }).process
    const cwd = proc?.cwd?.()
    if (isVirtualReadOnly && cwd) {
      transformersEnv.cacheDir = `${cwd.replace(/[\\/]$/, "")}/.cache/transformers`
    }
  }

  const integrityApplies =
    verifyModelIntegrity &&
    model === defaultModel &&
    revision === pinnedRevision &&
    localModelPath === undefined

  const activeOnnxFile = DTYPE_ONNX_FILE[dtype]
  const verifiedFileStats = new Map<string, { size: number; mtimeMs: number }>()
  let nodeSha256: ((input: string) => string) | null = null

  const verifyCachedModelFiles = async (
    transformersEnv: Record<string, unknown>,
  ): Promise<string | null> => {
    if (!integrityApplies) return null
    if (typeof runtimeProcess?.versions?.node !== "string") return null
    const base = typeof cacheDir === "string" ? cacheDir : transformersEnv.cacheDir
    if (typeof base !== "string" || base === "") return null

    const [path, fs, { createHash }] = await Promise.all([
      import(/* @vite-ignore */ "node:path"),
      import(/* @vite-ignore */ "node:fs/promises"),
      import(/* @vite-ignore */ "node:crypto"),
    ])
    if (!nodeSha256) {
      nodeSha256 = (s: string) => createHash("sha256").update(s).digest("hex")
    }

    const revisionDir = path.resolve(base, model, revision)
    const requiredFiles = activeOnnxFile
      ? new Set(["config.json", "tokenizer.json", "tokenizer_config.json", activeOnnxFile])
      : null
    const entries = Object.entries(MASKERA_SV_NER_SHA256).filter(
      ([file]) => !activeOnnxFile || !file.startsWith("onnx/") || file === activeOnnxFile,
    )
    const verifiedPresent = new Set<string>()
    await Promise.all(
      entries.map(async ([file, expected]) => {
        const fullPath = path.join(revisionDir, ...file.split("/"))
        let st: { size: number; mtimeMs: number }
        try {
          st = await fs.stat(fullPath)
        } catch {
          return
        }
        const prev = verifiedFileStats.get(fullPath)
        if (prev && prev.size === st.size && prev.mtimeMs === st.mtimeMs) {
          verifiedPresent.add(file)
          return
        }
        const content = await fs.readFile(fullPath)
        const actual = createHash("sha256").update(content).digest("hex")
        if (actual !== expected) {
          throw new Error(
            `maskera: model integrity check failed for "${file}" of ${model}@${revision}.\n` +
              `Expected sha256 ${expected}, got ${actual}. The cached file at "${fullPath}" does ` +
              `not match the weights this release pins. Delete the cache directory and let it ` +
              `re-download, and keep it writable only by this process's user. ` +
              `Set verifyModelIntegrity: false to bypass this check (not recommended).`,
          )
        }
        verifiedFileStats.set(fullPath, { size: st.size, mtimeMs: st.mtimeMs })
        verifiedPresent.add(file)
      }),
    )
    if (!requiredFiles) return null
    for (const req of requiredFiles) {
      if (!verifiedPresent.has(req)) return null
    }
    return revisionDir
  }

  const load = () => {
    if (!pipePromise) {
      pipePromise = import("@huggingface/transformers")
        .catch((err) => {
          throw withCause(
            'maskera: could not import the optional peer dependency "@huggingface/transformers".',
            err,
          )
        })
        .then(async (t) => {
          if (localModelPath !== undefined) t.env.localModelPath = localModelPath
          if (allowRemoteModels !== undefined) t.env.allowRemoteModels = allowRemoteModels
          if (allowLocalModels !== undefined) t.env.allowLocalModels = allowLocalModels
          configureCache(t.env)

          const coarseLocalProgress =
            localModelPath !== undefined && onProgress !== undefined && !nativeLocalProgress
          if (coarseLocalProgress) {
            onProgress({ status: "initiate", name: model, progress: 0 })
          }

          const cachedRevisionDir = await verifyCachedModelFiles(t.env)

          try {
            const isNode = typeof runtimeProcess?.versions?.node === "string"
            if (isNode && !nodeSha256) {
              try {
                const { createHash } = await import(/* @vite-ignore */ "node:crypto")
                nodeSha256 = (s: string) => createHash("sha256").update(s).digest("hex")
              } catch {
                // Fall back to pure-JS sha256Hex.
              }
            }
            const useCachedDir = cachedRevisionDir !== null && t.env.allowLocalModels !== false
            const loadTarget = useCachedDir ? cachedRevisionDir : model
            const pipelineOptions = (targetDevice: "wasm" | "webgpu" | "cpu" | "auto") => ({
              dtype,
              device: targetDevice,
              cache_dir: cacheDir,
              revision,
              ...(useCachedDir ? { local_files_only: true } : {}),
              progress_callback:
                onProgress && (localModelPath === undefined || nativeLocalProgress)
                  ? (p: unknown) => onProgress(p as NerProgressEvent)
                  : undefined,
            })
            let pipe: import("@huggingface/transformers").TokenClassificationPipeline
            if (!isNode && device === "auto") {
              try {
                pipe = await t.pipeline("token-classification", loadTarget, pipelineOptions("auto"))
              } catch {
                pipe = await t.pipeline("token-classification", loadTarget, pipelineOptions("wasm"))
              }
            } else {
              pipe = await t.pipeline("token-classification", loadTarget, pipelineOptions(device))
            }
            if (coarseLocalProgress) {
              onProgress({ status: "ready", name: model, progress: 100 })
            }
            await verifyCachedModelFiles(t.env)
            return pipe
          } catch (err) {
            throw withCause(`maskera: failed to load model "${model}".`, err)
          }
        })
        .catch((err) => {
          pipePromise = null
          throw err
        })
    }
    return pipePromise
  }

  const chunkCache = new Map<string, readonly CachedChunkSpan[]>()
  const decodedTokenCache = new Map<number, string>()

  const runLeafChunk = async (
    pipe: import("@huggingface/transformers").TokenClassificationPipeline,
    tokenizer: PipeTokenizer | undefined,
    chunk: string,
    ids: ArrayLike<number> | undefined,
    offset: number,
    out: Detection[],
  ): Promise<void> => {
    if (chunk.length < 2 || !LETTER.test(chunk)) return

    let cacheKey: string | null = null
    if (cacheLimit > 0) {
      cacheKey = nodeSha256 ? nodeSha256(chunk) : sha256Hex(chunk)
      const cached = chunkCache.get(cacheKey)
      if (cached) {
        chunkCache.delete(cacheKey)
        chunkCache.set(cacheKey, cached)
        for (const s of cached) {
          out.push({
            start: s.start + offset,
            end: s.end + offset,
            label: s.label,
            value: chunk.slice(s.start, s.end),
          })
        }
        return
      }
    }

    const raw = await pipe(chunk, { aggregation_strategy: "none" })
    const boundDecode = tokenizer?.decode ? tokenizer.decode.bind(tokenizer) : undefined
    enrichWithOffsets(boundDecode, ids, chunk, raw, decodedTokenCache)
    const reconstructed = reconstruct(chunk, raw, labelMap, minScore)
    if (cacheKey) {
      if (chunkCache.size >= cacheLimit) {
        const oldest = chunkCache.keys().next().value
        if (oldest !== undefined) chunkCache.delete(oldest)
      }
      chunkCache.set(
        cacheKey,
        reconstructed.map((d) => ({ start: d.start, end: d.end, label: d.label })),
      )
    }
    for (const d of reconstructed) {
      out.push({ ...d, start: d.start + offset, end: d.end + offset })
    }
  }

  const runOverLimitBlock = async (
    pipe: import("@huggingface/transformers").TokenClassificationPipeline,
    tokenizer: PipeTokenizer & { encode: (s: string) => ArrayLike<number> },
    block: string,
    offset: number,
    out: Detection[],
  ): Promise<void> => {
    const OVERLAP = 100
    let cursor = 0
    while (cursor < block.length) {
      const remaining = block.length - cursor
      if (remaining <= MAX_TOKENS * 5) {
        const tail = block.slice(cursor)
        const tailIds = tokenizer.encode(tail)
        if (tailIds.length <= MAX_TOKENS) {
          await runLeafChunk(pipe, tokenizer, tail, tailIds, offset + cursor, out)
          return
        }
        if (tailIds.length <= MAX_TOKENS * 2) {
          const { leftEnd, rightStart } = splitPoint(tail)
          await runChunk(pipe, tail.slice(0, leftEnd), offset + cursor, out)
          await runChunk(pipe, tail.slice(rightStart), offset + cursor + rightStart, out)
          return
        }
      }

      const sampleEnd = Math.min(block.length, cursor + 400)
      const sampleIds = tokenizer.encode(block.slice(cursor, sampleEnd))
      const charsPerToken = (sampleEnd - cursor) / Math.max(1, sampleIds.length - 2)
      const targetLen = Math.min(
        remaining,
        Math.max(64, Math.floor((MAX_TOKENS - 16) * Math.min(charsPerToken, 6))),
      )
      let end = snapChunkEnd(block, cursor, cursor + targetLen)
      let slice = block.slice(cursor, end)
      let ids = tokenizer.encode(slice)

      while (ids.length > MAX_TOKENS && end - cursor > 1) {
        const ratio = (MAX_TOKENS - 8) / ids.length
        const nextLen = Math.max(1, Math.min(end - cursor - 1, Math.floor((end - cursor) * ratio)))
        end = snapChunkEnd(block, cursor, cursor + nextLen)
        if (end <= cursor) end = cursor + nextLen
        slice = block.slice(cursor, end)
        ids = tokenizer.encode(slice)
      }

      await runLeafChunk(pipe, tokenizer, slice, ids, offset + cursor, out)
      if (end >= block.length) return

      const chunkLen = end - cursor
      const cleanSentenceCut = endsAtSentenceBoundary(block, end)
      let nextCursor = cleanSentenceCut
        ? skipSpaces(block, end)
        : end - Math.min(OVERLAP, Math.floor(chunkLen / 4))
      if (!cleanSentenceCut) {
        nextCursor = snapOverlapStart(block, cursor + 1, nextCursor)
      }
      if (nextCursor <= cursor) nextCursor = end
      cursor = nextCursor
    }
  }

  const runChunk = async (
    pipe: import("@huggingface/transformers").TokenClassificationPipeline,
    chunk: string,
    offset: number,
    out: Detection[],
  ): Promise<void> => {
    if (chunk.length < 2 || !LETTER.test(chunk)) return
    const tokenizer = (pipe as unknown as { tokenizer?: PipeTokenizer }).tokenizer
    if (!tokenizer?.encode) {
      await runLeafChunk(pipe, tokenizer, chunk, undefined, offset, out)
      return
    }
    const encTok = tokenizer as PipeTokenizer & { encode: (s: string) => ArrayLike<number> }

    if (chunk.length <= MAX_TOKENS * 5) {
      const ids = encTok.encode(chunk)
      if (ids.length <= MAX_TOKENS) {
        await runLeafChunk(pipe, encTok, chunk, ids, offset, out)
        return
      }
    }

    const paragraphs = splitParagraphSpans(chunk)
    if (paragraphs.length > 1) {
      let groupStart = -1
      let groupEnd = -1
      let groupTokens = 0
      let groupIds: ArrayLike<number> | undefined
      const flushGroup = async () => {
        if (groupStart < 0) return
        const start = groupStart
        const slice = chunk.slice(start, groupEnd)
        const ids = groupIds ?? encTok.encode(slice)
        groupStart = -1
        groupEnd = -1
        groupTokens = 0
        groupIds = undefined
        if (ids.length <= MAX_TOKENS) {
          await runLeafChunk(pipe, encTok, slice, ids, offset + start, out)
        } else {
          await runOverLimitBlock(pipe, encTok, slice, offset + start, out)
        }
      }
      for (const para of paragraphs) {
        const paraSlice = chunk.slice(para.start, para.end)
        const paraIds = paraSlice.length <= MAX_TOKENS * 5 ? encTok.encode(paraSlice) : undefined
        if (!paraIds || paraIds.length > MAX_TOKENS) {
          await flushGroup()
          await runOverLimitBlock(pipe, encTok, paraSlice, offset + para.start, out)
          continue
        }
        if (groupStart < 0) {
          groupStart = para.start
          groupEnd = para.end
          groupTokens = paraIds.length
          groupIds = paraIds
          continue
        }
        const paraBodyTokens = Math.max(0, paraIds.length - 2)
        if (groupTokens + paraBodyTokens + 4 <= MAX_TOKENS) {
          groupEnd = para.end
          groupTokens += paraBodyTokens
          groupIds = undefined
          continue
        }
        const merged = chunk.slice(groupStart, para.end)
        const mergedIds = encTok.encode(merged)
        if (mergedIds.length <= MAX_TOKENS) {
          groupEnd = para.end
          groupTokens = mergedIds.length
          groupIds = mergedIds
          continue
        }
        await flushGroup()
        groupStart = para.start
        groupEnd = para.end
        groupTokens = paraIds.length
        groupIds = paraIds
      }
      await flushGroup()
      return
    }

    await runOverLimitBlock(pipe, encTok, chunk, offset, out)
  }

  return {
    get ready(): Promise<void> {
      return load().then(() => undefined)
    },
    async detect(text: string): Promise<Detection[]> {
      const pipe = await load()
      const collected: Detection[] = []
      await runChunk(pipe, text, 0, collected)
      collected.sort((a, b) => a.start - b.start || b.end - a.end)
      const merged: Detection[] = []
      for (const d of collected) {
        const prev = merged[merged.length - 1]
        if (prev && d.start < prev.end) {
          if (d.end > prev.end) {
            prev.end = d.end
            prev.value = text.slice(prev.start, prev.end)
          }
          continue
        }
        merged.push({ ...d })
      }
      const detections = merged.filter((d) => [...d.value].length > 1)
      if (!denySet) return detections
      return detections.flatMap((d) => applyDenylist(d, denySet))
    },
  }
}

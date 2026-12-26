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
import {
  DEFAULT_DENYLIST,
  defaultLabelMap,
  hasMoreThanOneCodePoint,
  type LabelMap,
  LETTER,
} from "./constants"
import { MASKERA_SV_NER_SHA256 } from "./model-hashes"
import {
  applyDenylist,
  decodeTokenCached,
  enrichWithOffsets,
  type RawToken,
  reconstruct,
} from "./reconstruct"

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
  /** Max entries in zero-PII chunk span cache. Default: `16384`. `0` disables caching. */
  maxCacheEntries?: number
  /** ONNX Runtime session options forwarded to Transformers.js. */
  sessionOptions?: Record<string, unknown>
}

export interface DetectOptions {
  /**
   * Object that identifies who asks, such as one per incoming request. A caller with less
   * than one batch of text does not wait for the long jobs of others. All calls without it
   * count as one caller. Only its identity is used.
   */
  caller?: object
}

export interface NerRecognizer {
  /** Lazy load promise: resolves once ready, rejects on load error. */
  readonly ready: Promise<void>
  /** Run the model and return maskera-compatible detections. */
  detect(text: string, options?: DetectOptions): Promise<Detection[]>
}

const DTYPE_ONNX_FILE: Readonly<Record<string, string>> = {
  q4: "onnx/model_q4.onnx",
  q8: "onnx/model_quantized.onnx",
  fp32: "onnx/model.onnx",
}
const MAX_CACHED_SPANS = 262_144
const MAX_TOKENS = 480
const MIN_PARA_CHARS = 32
const MAX_BATCH_SIZE = 12
const MAX_BATCH_TOKENS = 1024
const verifiedFileStats = new Map<string, { size: number; mtimeMs: number }>()

type CachedSpan = { readonly start: number; readonly end: number; readonly label: PiiLabel }
type PipeTokenizer = {
  encode?: (s: string) => ArrayLike<number>
  decode?: (ids: number[], options?: { skip_special_tokens?: boolean }) => string
  pad_token_id?: number
  model_input_names?: readonly string[]
}
type DirectModelFn = ((
  inputs: Record<string, import("@huggingface/transformers").TensorLike>,
) => Promise<{ logits?: import("@huggingface/transformers").TensorLike }>) & {
  config?: { id2label?: Record<string | number, string>; pad_token_id?: number }
  sessions?: { model?: { inputNames?: readonly string[] } }
}
type DirectRunner = {
  model: DirectModelFn
  Tensor: typeof import("@huggingface/transformers").Tensor
  decode: (ids: number[], options?: { skip_special_tokens?: boolean }) => string
  labels: string[]
  oIdx: number
  padId: bigint
  useMask: boolean
  useTypes: boolean
  sIds: BigInt64Array
  sMask: BigInt64Array
  zeros: BigInt64Array
}
type LeafTask = {
  chunk: string
  ids: ArrayLike<number> | undefined
  offsets: number[]
  key: string | null
}

function buildDirectRunner(
  pipe: import("@huggingface/transformers").TokenClassificationPipeline,
  Tensor: typeof import("@huggingface/transformers").Tensor | undefined,
): DirectRunner | null {
  if (typeof Tensor !== "function") return null
  const { model, tokenizer } = pipe as unknown as {
    model?: DirectModelFn
    tokenizer?: PipeTokenizer
  }
  const id2label = model?.config?.id2label
  if (typeof model !== "function" || !tokenizer?.encode || !tokenizer?.decode || !id2label)
    return null
  const labels: string[] = []
  let oIdx = -1
  for (const [k, v] of Object.entries(id2label)) {
    const i = Number(k)
    if (Number.isInteger(i) && i >= 0 && typeof v === "string") {
      labels[i] = v
      if (v === "O") oIdx = i
    }
  }
  if (labels.length === 0) return null
  const names = model.sessions?.model?.inputNames ?? tokenizer.model_input_names
  return {
    model,
    Tensor,
    decode: tokenizer.decode.bind(tokenizer),
    labels,
    oIdx,
    padId: BigInt(tokenizer.pad_token_id ?? model.config?.pad_token_id ?? 0),
    useMask: !names || names.includes("attention_mask"),
    useTypes: !names || names.includes("token_type_ids"),
    sIds: new BigInt64Array(MAX_TOKENS),
    sMask: new BigInt64Array(MAX_TOKENS).fill(1n),
    zeros: new BigInt64Array(MAX_BATCH_TOKENS),
  }
}

export function createNerRecognizerWithDefaults(
  defaultModel: string,
  pinnedRevision: string,
  options: NerOptions = {},
): NerRecognizer {
  const proc = (
    globalThis as typeof globalThis & {
      process?: { versions?: { node?: string }; cwd?: () => string }
    }
  ).process
  const isNodeRuntime = typeof proc?.versions?.node === "string"
  const {
    model = defaultModel,
    revision = model === defaultModel ? pinnedRevision : undefined,
    dtype = "q4",
    device = isNodeRuntime ? "cpu" : "auto",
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
    maxCacheEntries = 16_384,
    sessionOptions,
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
    throw new Error(`maskera: invalid revision "${revision}"`)
  }

  const denySet =
    denylist === null
      ? null
      : denylist === DEFAULT_DENYLIST
        ? DEFAULT_DENYLIST
        : new Set(Array.from(denylist, (w) => w.toLowerCase()))
  let pipePromise: Promise<import("@huggingface/transformers").TokenClassificationPipeline> | null =
    null
  let direct: DirectRunner | null = null

  const withCause = (msg: string, cause: unknown): Error =>
    Object.assign(new Error(`${msg}\n${String(cause)}`), { cause })

  const integrityApplies =
    verifyModelIntegrity &&
    model === defaultModel &&
    revision === pinnedRevision &&
    localModelPath === undefined
  const activeOnnx = DTYPE_ONNX_FILE[dtype]
  let nodeSha256: ((s: string) => string) | null = null
  const hashText = (s: string) => (nodeSha256 ? nodeSha256(s) : sha256Hex(s))

  const verifyCachedModelFiles = async (env: Record<string, unknown>): Promise<string | null> => {
    if (!integrityApplies || !isNodeRuntime) return null
    const base = typeof cacheDir === "string" ? cacheDir : env.cacheDir
    if (typeof base !== "string" || !base) return null
    const [path, fsp, { createReadStream }, { createHash }] = await Promise.all([
      import(/* @vite-ignore */ "node:path"),
      import(/* @vite-ignore */ "node:fs/promises"),
      import(/* @vite-ignore */ "node:fs"),
      import(/* @vite-ignore */ "node:crypto"),
    ])
    nodeSha256 ??= (s: string) => createHash("sha256").update(s).digest("hex")
    const revDir = path.resolve(base, model, revision)
    const verified = new Set<string>()
    await Promise.all(
      Object.entries(MASKERA_SV_NER_SHA256)
        .filter(([f]) => !activeOnnx || !f.startsWith("onnx/") || f === activeOnnx)
        .map(async ([file, expected]) => {
          const fullPath = path.join(revDir, ...file.split("/"))
          let st: { size: number; mtimeMs: number }
          try {
            st = await fsp.stat(fullPath)
          } catch {
            return
          }
          const k = `${fullPath}\0${expected}`
          const prev = verifiedFileStats.get(k)
          if (prev && prev.size === st.size && prev.mtimeMs === st.mtimeMs) {
            verified.add(file)
            return
          }
          const actual = await new Promise<string>((resolve, reject) => {
            const h = createHash("sha256")
            createReadStream(fullPath)
              .on("data", (c) => h.update(c))
              .on("end", () => resolve(h.digest("hex")))
              .on("error", reject)
          })
          if (actual !== expected) {
            throw new Error(
              `maskera: model integrity check failed for "${file}" of ${model}@${revision}: expected sha256 ${expected}, got ${actual} ("${fullPath}").`,
            )
          }
          verifiedFileStats.set(k, { size: st.size, mtimeMs: st.mtimeMs })
          verified.add(file)
        }),
    )
    return activeOnnx &&
      ["config.json", "tokenizer.json", "tokenizer_config.json", activeOnnx].every((r) =>
        verified.has(r),
      )
      ? revDir
      : null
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
          if (cacheDir !== undefined) t.env.cacheDir = cacheDir
          else {
            const norm =
              typeof t.env.cacheDir === "string" ? t.env.cacheDir.replaceAll("\\", "/") : ""
            const cwd = proc?.cwd?.()
            if ((norm.startsWith("/node_modules/") || norm.includes(".zip/node_modules/")) && cwd)
              t.env.cacheDir = `${cwd.replace(/[\\/]$/, "")}/.cache/transformers`
          }

          const coarse =
            localModelPath !== undefined && onProgress !== undefined && !nativeLocalProgress
          if (coarse) onProgress({ status: "initiate", name: model, progress: 0 })
          const cachedRevDir = await verifyCachedModelFiles(t.env)

          try {
            if (isNodeRuntime && !nodeSha256) {
              try {
                const { createHash } = await import(/* @vite-ignore */ "node:crypto")
                nodeSha256 = (s: string) => createHash("sha256").update(s).digest("hex")
              } catch {}
            }
            let defSess: Record<string, unknown> | undefined
            if (isNodeRuntime && device === "cpu") {
              try {
                const os = await import(/* @vite-ignore */ "node:os")
                const cores = os.availableParallelism?.() ?? os.cpus().length
                defSess = {
                  interOpNumThreads: 1,
                  intraOpNumThreads: Math.min(8, Math.max(1, (cores * 3) >> 2)),
                }
              } catch {}
            }
            const sessOpts =
              defSess || sessionOptions ? { ...defSess, ...sessionOptions } : undefined
            const useCached = cachedRevDir !== null && t.env.allowLocalModels !== false
            const target = useCached ? cachedRevDir : model
            const pipeOpts = (dev: "wasm" | "webgpu" | "cpu" | "auto") => ({
              dtype,
              device: dev,
              cache_dir: cacheDir,
              revision,
              ...(useCached ? { local_files_only: true } : {}),
              ...(sessOpts ? { session_options: sessOpts } : {}),
              progress_callback:
                onProgress && (localModelPath === undefined || nativeLocalProgress)
                  ? (p: unknown) => onProgress(p as NerProgressEvent)
                  : undefined,
            })
            let pipe: import("@huggingface/transformers").TokenClassificationPipeline
            if (!isNodeRuntime && device === "auto") {
              try {
                pipe = await t.pipeline("token-classification", target, pipeOpts("auto"))
              } catch {
                pipe = await t.pipeline("token-classification", target, pipeOpts("wasm"))
              }
            } else pipe = await t.pipeline("token-classification", target, pipeOpts(device))
            let TC: typeof import("@huggingface/transformers").Tensor | undefined
            if (typeof (pipe as unknown as { model?: unknown }).model === "function") {
              try {
                if ("Tensor" in t) TC = t.Tensor
              } catch {}
            }
            direct = buildDirectRunner(pipe, TC)
            if (coarse) onProgress({ status: "ready", name: model, progress: 100 })
            if (!useCached) await verifyCachedModelFiles(t.env)
            return pipe
          } catch (err) {
            throw withCause(`maskera: failed to load model "${model}".`, err)
          }
        })
        .catch((err) => {
          pipePromise = null
          direct = null
          throw err
        })
    }
    return pipePromise
  }

  const spanCache = new Map<string, readonly CachedSpan[]>()
  const decodedCache = new Map<number, string>()

  const lruGet = (key: string) => {
    const v = spanCache.get(key)
    if (v) {
      spanCache.delete(key)
      spanCache.set(key, v)
    }
    return v
  }
  // The entry limit must exceed the paragraphs of a long document: LRU over a smaller
  // cache hits nothing when the same document is read in order again after an edit.
  // Whole documents are cached too, so the span limit is what bounds memory.
  let cachedSpans = 0
  const lruSet = (key: string, spans: readonly CachedSpan[]) => {
    cachedSpans += spans.length - (spanCache.get(key)?.length ?? 0)
    spanCache.delete(key)
    spanCache.set(key, spans)
    for (const [oldest, old] of spanCache) {
      if (spanCache.size <= cacheLimit && (cachedSpans <= MAX_CACHED_SPANS || spanCache.size === 1))
        break
      spanCache.delete(oldest)
      cachedSpans -= old.length
    }
  }
  const emitCached = (
    spans: readonly CachedSpan[],
    text: string,
    offset: number,
    out: Detection[],
  ) => {
    for (const s of spans) {
      out.push({
        start: s.start + offset,
        end: s.end + offset,
        label: s.label,
        value: text.slice(s.start, s.end),
      })
    }
  }

  const finalizeLeaf = (
    leaf: LeafTask,
    raw: RawToken[],
    decode: PipeTokenizer["decode"],
  ): Detection[] => {
    enrichWithOffsets(decode, leaf.ids, leaf.chunk, raw, decodedCache)
    const dets = reconstruct(leaf.chunk, raw, labelMap, minScore)
    if (leaf.key)
      lruSet(
        leaf.key,
        dets.map((d) => ({ start: d.start, end: d.end, label: d.label })),
      )
    return dets
  }

  const emitDets = (dets: readonly Detection[], offsets: readonly number[], out: Detection[]) => {
    for (const off of offsets) {
      for (const d of dets) {
        out.push({ start: d.start + off, end: d.end + off, value: d.value, label: d.label })
      }
    }
  }

  const runDirectBatch = async (
    r: DirectRunner,
    batch: readonly LeafTask[],
  ): Promise<Detection[][]> => {
    const bs = batch.length
    let sl = 0
    for (const it of batch) {
      const n = it.ids?.length ?? 0
      if (n > sl) sl = n
    }
    if (!sl) return batch.map(() => [])

    const tot = bs * sl
    let iBuf: BigInt64Array, mBuf: BigInt64Array
    if (bs === 1 && sl <= MAX_TOKENS) {
      iBuf = r.sIds.subarray(0, sl)
      const ids = (batch[0] as LeafTask).ids as ArrayLike<number>
      for (let j = 0; j < sl; j++) iBuf[j] = BigInt(ids[j] as number)
      mBuf = r.sMask.subarray(0, sl)
    } else {
      iBuf = new BigInt64Array(tot)
      if (r.padId !== 0n) iBuf.fill(r.padId)
      mBuf = new BigInt64Array(tot)
      for (let b = 0; b < bs; b++) {
        const ids = (batch[b] as LeafTask).ids as ArrayLike<number>,
          base = b * sl
        for (let j = 0; j < ids.length; j++) {
          iBuf[base + j] = BigInt(ids[j] as number)
          mBuf[base + j] = 1n
        }
      }
    }

    const mk = (b: BigInt64Array) => new r.Tensor("int64", b, [bs, sl])
    const inp: Record<string, import("@huggingface/transformers").TensorLike> = {
      input_ids: mk(iBuf),
    }
    if (r.useMask) inp.attention_mask = mk(mBuf)
    if (r.useTypes) {
      if (tot > r.zeros.length) r.zeros = new BigInt64Array(tot)
      inp.token_type_ids = mk(r.zeros.subarray(0, tot))
    }

    const logits = (await r.model(inp)).logits
    if (!logits) return batch.map(() => [])
    try {
      const data = logits.data as Float32Array
      const st = logits.dims[1] as number
      const nl = logits.dims[2] as number
      return batch.map((it, b) => {
        const ids = it.ids as ArrayLike<number>
        const len = Math.min(ids.length, st)
        const raw: RawToken[] = []
        const bb = b * st * nl
        for (let j = 0; j < len; j++) {
          const o = bb + j * nl
          let best = 0
          let bv = data[o] as number
          for (let c = 1; c < nl; c++) {
            const v = data[o + c] as number
            if (v > bv) {
              bv = v
              best = c
            }
          }
          if (best === r.oIdx) continue
          const entity = r.labels[best] ?? `LABEL_${best}`
          if (entity === "O") continue
          const word = decodeTokenCached(r.decode, ids[j] as number, decodedCache)
          if (!word) continue
          let sum = 0
          for (let c = 0; c < nl; c++) sum += Math.exp((data[o + c] as number) - bv)
          raw.push({ entity, score: 1 / sum, index: j, word })
        }
        return finalizeLeaf(it, raw, r.decode)
      })
    } finally {
      logits.dispose?.()
    }
  }

  type QItem = {
    leaf: LeafTask
    caller: object | undefined
    out: Detection[]
    ok: () => void
    err: (e: unknown) => void
  }
  type Group = { leaf: LeafTask; w: QItem[] }
  /** Texts that run as one wave. They are cut into batches when the lane gets its first run. */
  type Lane = {
    items: QItem[]
    tokens: number
    short: boolean
    gs: Group[] | null
    i: number
  }
  const qP: QItem[] = []
  let qOn = false
  const leafLen = (leaf: LeafTask) => leaf.ids?.length ?? 0

  const serveCached = (it: QItem): boolean => {
    const hit = it.leaf.key ? lruGet(it.leaf.key) : undefined
    if (!hit) return false
    for (const off of it.leaf.offsets) emitCached(hit, it.leaf.chunk, off, it.out)
    it.ok()
    return true
  }

  // A caller with a lane waits for it to finish before its next texts are let in, so its
  // batches do not depend on who else is asking: q8 output varies slightly with the texts
  // that share a batch. Callers with less than one batch share a lane until it starts.
  const admit = (lanes: Lane[]) => {
    const busy = new Set<object | undefined>()
    for (const lane of lanes) for (const it of lane.items) busy.add(it.caller)
    const waiting: QItem[] = []
    const fresh = new Map<object | undefined, Lane>()
    for (const it of qP.splice(0)) {
      if (busy.has(it.caller)) {
        waiting.push(it)
        continue
      }
      if (serveCached(it)) continue
      let lane = fresh.get(it.caller)
      if (!lane) {
        lane = { items: [], tokens: 0, short: false, gs: null, i: 0 }
        fresh.set(it.caller, lane)
      }
      lane.items.push(it)
      lane.tokens += leafLen(it.leaf)
    }
    let shared = lanes.find((l) => l.short && !l.gs)
    for (const lane of fresh.values()) {
      lane.short = lane.items.length <= MAX_BATCH_SIZE && lane.tokens <= MAX_BATCH_TOKENS
      if (lane.short && shared) {
        shared.items.push(...lane.items)
        continue
      }
      if (lane.short) shared = lane
      lanes.push(lane)
    }
    for (const it of waiting) qP.push(it)
  }

  const cutLane = (lane: Lane): Group[] => {
    const gs: Group[] = []
    const byK = new Map<string, Group>()
    for (const it of lane.items) {
      const k = it.leaf.key
      const g = k ? byK.get(k) : undefined
      if (g) {
        g.w.push(it)
        continue
      }
      const ng = { leaf: it.leaf, w: [it] }
      if (k) byK.set(k, ng)
      gs.push(ng)
    }
    return gs.sort((a, b) => leafLen(a.leaf) - leafLen(b.leaf))
  }

  const takeBatch = (lane: Lane, gs: Group[]): Group[] => {
    const sub: Group[] = []
    let ml = 0
    for (; lane.i < gs.length && sub.length < MAX_BATCH_SIZE; lane.i++) {
      const g = gs[lane.i] as Group
      const n = leafLen(g.leaf)
      if (sub.length && (n > ml || n * (sub.length + 1) > MAX_BATCH_TOKENS)) break
      // Another lane may have run the same text since this one was let in.
      if (g.w.every(serveCached)) continue
      if (!sub.length) ml = Math.ceil(n * 1.25)
      sub.push(g)
    }
    return sub
  }

  const drainDirect = async (r: DirectRunner) => {
    // Oldest first, but every second run may go to a short lane, so that a short text does not
    // wait for a long job. Long jobs never take turns with each other: that would delay the
    // older one and finish the newer one no sooner.
    const lanes: Lane[] = []
    let oldestTurn = false
    try {
      while (qP.length || lanes.length) {
        if (qP.length) admit(lanes)
        const skip: Lane | undefined = oldestTurn ? undefined : lanes.find((l) => l.short)
        const lane: Lane | undefined = skip ?? lanes[0]
        if (!lane) continue
        oldestTurn = lane !== lanes[0]
        lane.gs ??= cutLane(lane)
        const sub = takeBatch(lane, lane.gs)
        if (lane.i >= lane.gs.length) lanes.splice(lanes.indexOf(lane), 1)
        if (!sub.length) continue
        try {
          const outs = await runDirectBatch(
            r,
            sub.map((g) => g.leaf),
          )
          for (let b = 0; b < sub.length; b++) {
            const dets = outs[b] as Detection[]
            for (const w of (sub[b] as Group).w) {
              emitDets(dets, w.leaf.offsets, w.out)
              w.ok()
            }
          }
        } catch (e) {
          for (const g of sub) for (const w of g.w) w.err(e)
        }
      }
    } finally {
      qOn = false
      if (qP.length && direct) {
        qOn = true
        queueMicrotask(() => void drainDirect(direct as DirectRunner))
      }
    }
  }

  const inferLeaves = async (
    pipe: import("@huggingface/transformers").TokenClassificationPipeline,
    tok: PipeTokenizer | undefined,
    leaves: LeafTask[],
    out: Detection[],
    caller: object | undefined,
  ) => {
    if (!leaves.length) return
    const r = direct
    if (!r || !leaves.every((l) => l.ids && l.ids.length > 0 && l.ids.length <= MAX_TOKENS)) {
      const dec = tok?.decode ? tok.decode.bind(tok) : undefined
      for (const l of leaves) {
        emitDets(
          finalizeLeaf(l, await pipe(l.chunk, { aggregation_strategy: "none" }), dec),
          l.offsets,
          out,
        )
      }
      return
    }
    await new Promise<void>((resolve, reject) => {
      let rem = leaves.length,
        bad = false
      const ok = () => {
        if (!bad && --rem === 0) resolve()
      }
      const err = (e: unknown) => {
        if (!bad) {
          bad = true
          reject(e)
        }
      }
      for (const leaf of leaves) qP.push({ leaf, caller, out, ok, err })
      if (!qOn) {
        qOn = true
        queueMicrotask(() => void drainDirect(r))
      }
    })
  }

  const cacheHit = (
    k: string | null,
    chunk: string,
    off: number,
    out: Detection[],
    byKey: Map<string, LeafTask>,
  ) => {
    if (!k) return false
    const hit = lruGet(k)
    if (hit) {
      emitCached(hit, chunk, off, out)
      return true
    }
    const dup = byKey.get(k)
    if (dup) {
      dup.offsets.push(off)
      return true
    }
    return false
  }

  const queueLeaf = (
    chunk: string,
    ids: ArrayLike<number> | undefined,
    offset: number,
    out: Detection[],
    leaves: LeafTask[],
    byKey: Map<string, LeafTask>,
  ) => {
    if (chunk.length < 2 || !LETTER.test(chunk)) return
    const key = cacheLimit > 0 ? hashText(chunk) : null
    if (cacheHit(key, chunk, offset, out, byKey)) return
    const leaf: LeafTask = { chunk, ids, offsets: [offset], key }
    leaves.push(leaf)
    if (key) byKey.set(key, leaf)
  }

  const runOverLimitBlock = async (
    pipe: import("@huggingface/transformers").TokenClassificationPipeline,
    tok: PipeTokenizer & { encode: (s: string) => ArrayLike<number> },
    block: string,
    offset: number,
    out: Detection[],
    leaves: LeafTask[],
    byKey: Map<string, LeafTask>,
    caller: object | undefined,
  ) => {
    let cur = 0,
      cpt = 0
    while (cur < block.length) {
      const rem = block.length - cur
      if (rem <= MAX_TOKENS * 5) {
        const tail = block.slice(cur),
          tIds = tok.encode(tail)
        if (tIds.length <= MAX_TOKENS) {
          queueLeaf(tail, tIds, offset + cur, out, leaves, byKey)
          return
        }
        if (tIds.length <= MAX_TOKENS * 2) {
          const { leftEnd, rightStart } = splitPoint(tail)
          await runChunk(pipe, tail.slice(0, leftEnd), offset + cur, out, caller)
          await runChunk(pipe, tail.slice(rightStart), offset + cur + rightStart, out, caller)
          return
        }
      }
      if (!cpt) {
        const se = Math.min(block.length, cur + 400)
        cpt = (se - cur) / Math.max(1, tok.encode(block.slice(cur, se)).length - 2)
      }
      const tgt = Math.min(rem, Math.max(64, Math.floor((MAX_TOKENS - 16) * Math.min(cpt, 6))))
      let end = snapChunkEnd(block, cur, cur + tgt),
        sl = block.slice(cur, end),
        ids = tok.encode(sl)
      while (ids.length > MAX_TOKENS && end - cur > 1) {
        const nl = Math.max(
          1,
          Math.min(end - cur - 1, Math.floor(((end - cur) * (MAX_TOKENS - 8)) / ids.length)),
        )
        end = snapChunkEnd(block, cur, cur + nl)
        if (end <= cur) end = cur + nl
        sl = block.slice(cur, end)
        ids = tok.encode(sl)
      }
      cpt = cpt * 0.5 + ((end - cur) / Math.max(1, ids.length - 2)) * 0.5
      queueLeaf(sl, ids, offset + cur, out, leaves, byKey)
      if (end >= block.length) return
      const nxt = endsAtSentenceBoundary(block, end)
        ? skipSpaces(block, end)
        : snapOverlapStart(block, cur + 1, end - Math.min(100, (end - cur) >> 2))
      cur = nxt <= cur ? end : nxt
    }
  }

  const runChunk = async (
    pipe: import("@huggingface/transformers").TokenClassificationPipeline,
    chunk: string,
    offset: number,
    out: Detection[],
    caller: object | undefined,
  ) => {
    if (chunk.length < 2 || !LETTER.test(chunk)) return
    const tok = (pipe as unknown as { tokenizer?: PipeTokenizer }).tokenizer
    const leaves: LeafTask[] = []
    const byKey = new Map<string, LeafTask>()
    if (!tok?.encode) {
      queueLeaf(chunk, undefined, offset, out, leaves, byKey)
      await inferLeaves(pipe, tok, leaves, out, caller)
      return
    }
    const encTok = tok as PipeTokenizer & { encode: (s: string) => ArrayLike<number> }
    const rawParas = splitParagraphSpans(chunk)
    const spans: Array<{ start: number; end: number }> = []
    if (rawParas.length > 1) {
      for (let i = 0; i < rawParas.length; ) {
        let { start, end } = rawParas[i++]!
        while (
          end - start < MIN_PARA_CHARS &&
          i < rawParas.length &&
          rawParas[i]!.end - start <= MAX_TOKENS * 4
        )
          end = rawParas[i++]!.end
        const prev = spans[spans.length - 1]
        if (end - start < MIN_PARA_CHARS && prev && end - prev.start <= MAX_TOKENS * 4)
          prev.end = end
        else spans.push({ start, end })
      }
    } else spans.push({ start: 0, end: chunk.length })

    for (const s of spans) {
      const slice = s.start === 0 && s.end === chunk.length ? chunk : chunk.slice(s.start, s.end)
      if (slice.length < 2 || !LETTER.test(slice)) continue
      const off = offset + s.start
      if (slice.length <= MAX_TOKENS * 5) {
        const key = cacheLimit > 0 ? hashText(slice) : null
        if (cacheHit(key, slice, off, out, byKey)) continue
        const ids = encTok.encode(slice)
        if (ids.length <= MAX_TOKENS) {
          const leaf: LeafTask = { chunk: slice, ids, offsets: [off], key }
          leaves.push(leaf)
          if (key) byKey.set(key, leaf)
          continue
        }
      }
      await runOverLimitBlock(pipe, encTok, slice, off, out, leaves, byKey, caller)
    }
    await inferLeaves(pipe, encTok, leaves, out, caller)
  }

  return {
    get ready(): Promise<void> {
      return load().then(() => undefined)
    },
    async detect(text: string, options: DetectOptions = {}): Promise<Detection[]> {
      const pipe = await load()
      if (text.length < 2 || !LETTER.test(text)) return []
      const docKey = cacheLimit > 0 ? `d:${hashText(text)}` : null
      const cachedDoc = docKey ? lruGet(docKey) : undefined
      if (cachedDoc) {
        const out: Detection[] = []
        emitCached(cachedDoc, text, 0, out)
        return out
      }
      const collected: Detection[] = []
      await runChunk(pipe, text, 0, collected, options.caller)
      collected.sort((a, b) => a.start - b.start || b.end - a.end)
      const merged: Detection[] = []
      for (const d of collected) {
        const p = merged[merged.length - 1]
        if (p && d.start < p.end) {
          if (d.end > p.end) {
            p.end = d.end
            p.value = text.slice(p.start, p.end)
          }
        } else merged.push({ ...d })
      }
      const res: Detection[] = []
      for (const d of merged) {
        if (!hasMoreThanOneCodePoint(d.value)) continue
        if (denySet) res.push(...applyDenylist(d, denySet))
        else res.push(d)
      }
      if (docKey)
        lruSet(
          docKey,
          res.map((d) => ({ start: d.start, end: d.end, label: d.label })),
        )
      return res
    },
  }
}

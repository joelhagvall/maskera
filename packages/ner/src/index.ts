import type { Detection, PiiLabel, RedactOptions, RedactResult } from "@maskera/core"
import {
  adress,
  contextualDetectors,
  defaultDetectors,
  lagenhetsnummer,
  redactFromDetections,
  runDetectors,
} from "@maskera/core"
import { MASKERA_SV_NER_SHA256 } from "./model-hashes"

// Re-export the whole rule layer so one install + one import is enough:
// installing maskera pulls in @maskera/core automatically, and
// everything (redact, restore, detectors, validators) is importable from here.
export * from "@maskera/core"

/**
 * Canonical Hugging Face id for maskera's own Swedish PII model: a 43 MB
 * (q4) distilled KB-BERT for PER / LOC / ORG / ADR, task-trained on
 * privacy-audited synthetic Swedish with casing augmentation. MIT weights.
 * Change the owner to your own HF username if you host your own copy.
 */
export const MASKERA_SV_NER_MODEL = "joelhagvall/maskera-sv-ner"

/**
 * The exact Hub commit {@link MASKERA_SV_NER_MODEL} is pinned to (v22 weights).
 *
 * Without a pin, Transformers.js resolves `main`, so whatever sits on the Hub
 * at download time is what runs. That makes a compromised Hub account enough to
 * swap the weights of a redaction model under every installed consumer, with no
 * npm release and nothing to diff, and it means two runs of the same maskera
 * version can grade differently. Pinning trades automatic model updates for
 * reproducibility: a new model reaches consumers when this constant changes and
 * a release ships, which is also when the benchmark numbers move.
 *
 * Pass `revision: "main"` to opt back into always-latest.
 */
export const MASKERA_SV_NER_REVISION = "1cadac20252626c5b1f786b84c2f5cdb624de5ba"

/**
 * The default model is maskera's own Swedish model. Pass any other
 * Transformers.js token-classification model id via `options.model` if you
 * need different language coverage.
 */
export const DEFAULT_NER_MODEL = MASKERA_SV_NER_MODEL

/**
 * Map a raw model entity group to a maskera label; return `null` to drop the
 * entity. The group arrives as the model emits it minus the BIO prefix
 * ("PER", "LOC", "ORG", "ADR" for maskera-sv-ner), NOT as the Swedish
 * placeholder name: that rename is the default map's job, and a custom map
 * REPLACES it entirely. Compose with {@link defaultLabelMap} to keep the
 * Swedish names while remapping or dropping a group.
 */
export type LabelMap = (entityGroup: string) => PiiLabel | null

const DEFAULT_LABEL_MAP: Record<string, PiiLabel> = {
  // maskera-sv-ner's scheme: PER / LOC / ORG / ADR. Mapped to the same
  // Swedish labels the rule detectors use, so hybrid redaction produces one
  // consistent placeholder vocabulary ([NAMN_1], never [PERSON_1]).
  PER: "NAMN",
  LOC: "PLATS",
  ORG: "ORGANISATION",
  ADR: "ADRESS",
}

/**
 * The default {@link LabelMap}: maps maskera-sv-ner's groups to the Swedish
 * labels the rule detectors use (PER to NAMN, LOC to PLATS, ORG to
 * ORGANISATION, ADR to ADRESS) and upper-cases anything else, so third-party
 * models work out of the box. Exported so a custom `labelMap` can delegate to
 * it instead of re-implementing the rename:
 *
 * ```ts
 * // keep the Swedish placeholder names, but drop organisations
 * labelMap: (group) => {
 *   const label = defaultLabelMap(group)
 *   return label === "ORGANISATION" ? null : label
 * }
 * ```
 */
export const defaultLabelMap: LabelMap = (group) => {
  const key = group
    .replace(/^[BI]-/, "")
    .replace(/[\s_]/g, "")
    .toUpperCase()
  const mapped = DEFAULT_LABEL_MAP[key]
  if (mapped) return mapped
  // An unknown group passes through as the placeholder label verbatim, so a
  // hostile model must not be able to smuggle bracket or placeholder syntax
  // ("]...[NAMN_1]") into redacted output. Keep a safe charset; if nothing
  // survives, fall back to a generic label.
  const safe = key.replace(/[^A-Z0-9-]/g, "")
  return safe === "" ? "PII" : safe
}

/**
 * Common Swedish words the model can tag as PII when they sit in a name-like
 * position ("Kund Maria ...", "Mail: ...", "betalning till bankgiro ...").
 * These are role words, contact-channel words, payment-rail words and
 * unambiguous generic modifiers/service nouns that are never a name, place or
 * organisation on their own, so a detection whose WHOLE surface form
 * (case-insensitively) is one of them is dropped. Named multi-word detections
 * ("Gamla Stan", "Byggfirman AB") are retained unless the exact full phrase
 * is explicitly listed after being observed as a model false positive.
 */
export const DEFAULT_DENYLIST: ReadonlySet<string> = new Set([
  // role words that precede a name
  "kund",
  "kunden",
  "patient",
  "patienten",
  "klient",
  "klienten",
  "kandidat",
  "kandidaten",
  "sökande",
  "sökanden",
  "anhörig",
  "anhöriga",
  "sambo",
  "sambon",
  "make",
  "maken",
  "maka",
  "makan",
  "referens",
  "referensen",
  "motpart",
  "motparten",
  "handläggare",
  "handläggaren",
  "dotter",
  "dottern",
  // unambiguous modifiers and generic service nouns. Named multi-word
  // entities such as "Gamla Stan" or "Testbyns vårdcentral" do not equal a
  // denylist entry and are therefore retained.
  "gamla",
  "olåst",
  "butik",
  "butiken",
  "vårdcentral",
  "vårdcentralen",
  "ombud",
  "ombudet",
  "byrå",
  "byrån",
  // contact channels
  "mail",
  "mailen",
  "maila",
  "mailar",
  "mailade",
  "mejl",
  "mejlen",
  "mejla",
  "mejlar",
  "mejlade",
  "epost",
  "e-post",
  "tel",
  "telefon",
  "telefonnummer",
  "mobil",
  "mobilnummer",
  // payment rails (the numbers themselves are the rule layer's job)
  "bankgiro",
  "bankgirot",
  "plusgiro",
  "plusgirot",
  "postgiro",
  "iban",
  "swish",
  "konto",
  "kontot",
  "kontonummer",
  "betalkonto",
  // v19 tags the clearing label itself as ADR ("clearingnummer 8327-9")
  "clearing",
  "clearingnummer",
  "clearingnr",
  // v19 can merge these two payment labels into one ADR span. Keep the phrase
  // exact: token-by-token filtering could suppress a real multi-word name.
  "betalkonto iban",
  "kortnummer",
  "personnummer",
  "organisationsnummer",
  // greetings and sign-offs: chat text starts with these in name position
  // ("tjena, det är ..."), and the model can tag them as PER
  "hej",
  "hejhej",
  "hejsan",
  "tjena",
  "tjenare",
  "halloj",
  "goddag",
  "mvh",
  "hälsningar",
  // time words and transport/tech nouns the model tags as PER/ORG in
  // name-like slots ("Ring Anna imorgon", "buss 070", "från IP 85.x")
  "imorgon",
  "idag",
  "igår",
  "imorse",
  "inatt",
  "buss",
  "bussen",
  "tåg",
  "tåget",
  "ip",
  // short role/common words observed as high-confidence model false positives
  "aw",
  "dr",
  "vd",
  "ekonomi",
  "oss",
  "vaken",
  "penicillin",
])

/**
 * A model-loading progress event. Hub downloads forward Transformers.js events
 * verbatim. Self-hosted models default to coarse `initiate` / `ready` events to
 * avoid Transformers.js 4.2's duplicate full-file metadata request; opt in to
 * native per-byte events only with {@link NerOptions.nativeLocalProgress}.
 */
export interface NerProgressEvent {
  status: string
  name?: string
  file?: string
  /** Percentage 0-100 (per file for `progress`, aggregate for `progress_total`). */
  progress?: number
  loaded?: number
  total?: number
  [key: string]: unknown
}

export interface NerOptions {
  /**
   * Hugging Face model id. Default: {@link DEFAULT_NER_MODEL}.
   *
   * DEVELOPER-ONLY configuration, like {@link revision} and
   * {@link localModelPath}: these three select WHERE executable weights are
   * loaded from and must never be derived from end-user input.
   */
  model?: string
  /**
   * Hub revision (commit sha, tag or branch) to download the model from.
   *
   * Defaults to {@link MASKERA_SV_NER_REVISION} for maskera's own model, so
   * the weights are immutable per release; `"main"` opts into always-latest.
   * For any other `model` the default is Transformers.js's own (`main`), since
   * maskera's pin says nothing about a third-party repo. Ignored entirely when
   * loading from `localModelPath`.
   *
   * DEVELOPER-ONLY, see {@link model}: Transformers.js interpolates the
   * revision verbatim into its cache path (`<cacheDir>/<model>/<revision>/`),
   * where `path.join` happily normalises `..` segments, so maskera validates
   * the charset and rejects anything containing `..` or `\` or starting with
   * `/` at construction. A user-controlled revision would otherwise be a
   * read/write primitive outside the cache directory.
   */
  revision?: string
  /** Quantization dtype passed to Transformers.js. Default: `"q4"`. */
  dtype?: string
  /** Backend. Default: `"auto"` (WebGPU if available, else WASM). */
  device?: "wasm" | "webgpu" | "cpu" | "auto"
  /** Drop predictions below this confidence. Default: `0.5`. */
  minScore?: number
  /**
   * Words that are dropped when a detection consists of exactly that word
   * (case-insensitive). Default: {@link DEFAULT_DENYLIST}. Pass your own list
   * to extend/replace it, or `null` to disable the filter entirely.
   */
  denylist?: Iterable<string> | null
  /**
   * Map raw model entity groups ("PER", "LOC", ...) to maskera labels; see
   * {@link LabelMap}. Default: {@link defaultLabelMap}.
   */
  labelMap?: LabelMap
  /** Progress callback while the model downloads; see {@link NerProgressEvent}. */
  onProgress?: (progress: NerProgressEvent) => void
  /**
   * Transformers.js `env.localModelPath`: base URL/path for locally hosted
   * models. Set this (plus `model`) to load your own model instead of the Hub.
   *
   * DEVELOPER-ONLY, see {@link model}. PROCESS-GLOBAL, see
   * {@link allowRemoteModels}.
   */
  localModelPath?: string
  /**
   * Transformers.js cache directory. Also applied to `env.cacheDir`, which is
   * required by Yarn PnP because its dependency archive is read-only.
   *
   * The directory must be writable ONLY by the current process's user: the
   * runtime reuses any file that exists here, and although
   * {@link verifyModelIntegrity} catches content that does not match the
   * pinned model, a writable-by-others cache is still a raceable attack
   * surface for any custom `model` (which has no digest map). Never point
   * this at a shared world-writable location such as a bare `/tmp` subdir;
   * use a project- or user-local path with `0700`-style permissions.
   */
  cacheDir?: string
  /**
   * Transformers.js `env.allowRemoteModels` (default left untouched).
   *
   * PROCESS-GLOBAL, like {@link localModelPath} and {@link allowLocalModels}:
   * Transformers.js keeps these on one shared module-level `env`, not per
   * pipeline, so a recognizer writes them for the whole process and the last
   * writer wins. Two recognizers with conflicting values will fight:
   *
   *   A = createNerRecognizer({ localModelPath: "/models/", allowRemoteModels: false })
   *   B = createNerRecognizer({ allowRemoteModels: true })
   *   // B's load leaves allowRemoteModels true. If A has not loaded yet, or
   *   // retries after a failed load, A now resolves against the network,
   *   // against its own setting. A recognizer that sets none of these
   *   // inherits whatever the previous one left behind.
   *
   * So treat them as one process-wide configuration decided once at startup,
   * not as per-recognizer options. If you need `allowRemoteModels: false` as an
   * actual guarantee, enforce it outside the library too (CSP `connect-src`,
   * network policy, an offline container).
   */
  allowRemoteModels?: boolean
  /**
   * Transformers.js `env.allowLocalModels` (default left untouched).
   *
   * PROCESS-GLOBAL, see {@link allowRemoteModels}.
   */
  allowLocalModels?: boolean
  /**
   * Forward native per-byte progress for a self-hosted model. Default: `false`.
   * Transformers.js 4.2 probes local files with an uncancelled full GET when a
   * progress callback is present, so only enable this with a patched/newer
   * runtime known not to race the real download.
   */
  nativeLocalProgress?: boolean
  /**
   * sha256-verify the cached model files against the digests pinned in this
   * package before they reach onnxruntime. Default: `true`.
   *
   * Only maskera's own model loaded from the Hub at
   * {@link MASKERA_SV_NER_REVISION} carries a digest map, so only that exact
   * combination is verified; a custom `model`, `revision` or `localModelPath`
   * inherits nothing and needs its own integrity story (self-host over HTTPS
   * you control, or pin and verify out-of-band). The check exists because the
   * revision pin controls WHAT is downloaded, but Transformers.js's file
   * cache trusts any file that merely EXISTS in the cache directory — a
   * tampered cache means silently suppressed detections, or hostile bytes in
   * onnxruntime's native parser. Node only (the browser Cache API exposes no
   * files to hash); a mismatch throws and refuses to load.
   */
  verifyModelIntegrity?: boolean
  /**
   * Max entries in the recognizer's zero-PII chunk span cache (stores only
   * SHA-256 digests and relative `{ start, end, label }` offsets, never raw
   * PII text). Default: `256`. Set to `0` to disable caching.
   */
  maxCacheEntries?: number
}

export interface NerRecognizer {
  /**
   * Resolves once the model is loaded and ready, rejects with the load error
   * if it fails. LAZY: accessing the property is what starts the load (as
   * does the first `detect()` call), so a recognizer whose `ready` nobody
   * awaits never produces an unhandled rejection — Node ≥ 15 crashes the
   * whole process on those. Not memoized: each access defers to the same
   * underlying load() as `detect()`, including its retry-after-failure
   * behaviour.
   */
  readonly ready: Promise<void>
  /** Run the model and return maskera-compatible detections. */
  detect(text: string): Promise<Detection[]>
}

/**
 * Create an NER recognizer backed by a Transformers.js token-classification
 * model. The model is loaded lazily on first use: construction itself does no
 * I/O, the load starts when `ready` is first accessed or `detect()` is first
 * called.
 *
 * Requires the optional peer dependency `@huggingface/transformers`.
 */
export function createNerRecognizer(options: NerOptions = {}): NerRecognizer {
  const runtimeProcess = (
    globalThis as typeof globalThis & { process?: { versions?: { node?: string } } }
  ).process
  const defaultDevice = runtimeProcess?.versions?.node ? "cpu" : "auto"
  const {
    model = DEFAULT_NER_MODEL,
    // Only maskera's own model carries maskera's pin: forcing our sha onto a
    // caller's `model` would request a commit that repo has never heard of.
    revision = model === MASKERA_SV_NER_MODEL ? MASKERA_SV_NER_REVISION : undefined,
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

  // Scores are probabilities in [0, 1]. An invalid threshold (NaN above all,
  // since `avg >= NaN` is always false) would silently drop EVERY model
  // detection, which is fail-open for PII. Reject bad config loudly instead.
  if (!Number.isFinite(minScore) || minScore < 0 || minScore > 1) {
    throw new Error(`maskera: minScore must be a finite number between 0 and 1, got ${minScore}`)
  }

  // The revision is interpolated VERBATIM into Transformers.js's cache key
  // (buildResourcePaths: pathJoin(repo_id, revision, filename)) and FileCache
  // then path.join()s it onto the cache directory, which normalises ".."
  // segments: a revision like "../../../../etc/x" would read/write outside the
  // cache. revision is developer-only config (see NerOptions) and must never
  // be user-controlled, but enforce the charset loudly anyway — a 40-hex
  // commit sha, tag or branch name all pass, traversal does not.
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

    // Yarn PnP resolves the package from a read-only zip/archive. Transformers
    // derives `/node_modules/.../.cache` from that virtual path and then fails
    // with EROFS. Keep normal npm/pnpm/Bun defaults untouched; only redirect
    // the known virtual/read-only forms to a project-local cache.
    const current = transformersEnv.cacheDir
    const normalized = typeof current === "string" ? current.replaceAll("\\", "/") : ""
    const isVirtualReadOnly =
      normalized.startsWith("/node_modules/") || normalized.includes(".zip/node_modules/")
    const runtimeProcess = (globalThis as typeof globalThis & { process?: { cwd?: () => string } })
      .process
    const cwd = runtimeProcess?.cwd?.()
    if (isVirtualReadOnly && cwd) {
      transformersEnv.cacheDir = `${cwd.replace(/[\\/]$/, "")}/.cache/transformers`
    }
  }

  // Only the exact pinned combination carries a digest map to verify against;
  // a custom model/revision/localModelPath inherits nothing (documented on
  // NerOptions.verifyModelIntegrity).
  const integrityApplies =
    verifyModelIntegrity &&
    model === MASKERA_SV_NER_MODEL &&
    revision === MASKERA_SV_NER_REVISION &&
    localModelPath === undefined

  /**
   * sha256-check every pinned model file present in the Transformers.js
   * FileCache against {@link MASKERA_SV_NER_SHA256}; throw on the first
   * mismatch. Files that do not exist are skipped (before the first download
   * nothing exists yet), and an unreadable/missing cache DIRECTORY skips the
   * whole check: it means this environment has no file cache to poison (the
   * browser Cache API exposes no files, and a stubbed runtime in tests writes
   * none). Node only.
   *
   * Runs TWICE per load: BEFORE t.pipeline(), so a tampered cache never
   * reaches onnxruntime's native parser, and AFTER, so bytes poisoned in
   * transit (the pin fixes which URL is fetched; the network path itself is
   * only TLS-grade) are caught before the first inference.
   */
  const DTYPE_ONNX_FILE: Readonly<Record<string, string>> = {
    q4: "onnx/model_q4.onnx",
    q8: "onnx/model_quantized.onnx",
    fp32: "onnx/model.onnx",
  }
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
          return // not downloaded (yet); nothing to verify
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
              `not match the weights this release pins — delete the cache directory and let it ` +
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
          // Configure env on the exact module instance we use, so a custom
          // model path applies regardless of how the host bundles things.
          if (localModelPath !== undefined) t.env.localModelPath = localModelPath
          if (allowRemoteModels !== undefined) t.env.allowRemoteModels = allowRemoteModels
          if (allowLocalModels !== undefined) t.env.allowLocalModels = allowLocalModels
          configureCache(t.env)

          const coarseLocalProgress =
            localModelPath !== undefined && onProgress !== undefined && !nativeLocalProgress
          if (coarseLocalProgress) {
            onProgress({ status: "initiate", name: model, progress: 0 })
          }

          // Pre-load integrity check: a tampered cache must be rejected BEFORE
          // its bytes reach onnxruntime's native parser. First run finds no
          // files and is a no-op; the post-load check below covers that case.
          const cachedRevisionDir = await verifyCachedModelFiles(t.env)

          try {
            const isNode = typeof runtimeProcess?.versions?.node === "string"
            if (isNode && !nodeSha256) {
              try {
                const { createHash } = await import(/* @vite-ignore */ "node:crypto")
                nodeSha256 = (s: string) => createHash("sha256").update(s).digest("hex")
              } catch {
                // Keep pure-JS sha256Hex fallback if node:crypto is unavailable.
              }
            }
            // When all pinned files are already SHA-256 verified in the local
            // cache and local models are permitted, load directly from the
            // revision directory with local_files_only. This avoids
            // Transformers.js 4.2's un-revisioned tokenizer_config.json Hub
            // probe on every warm start and keeps cached loads 100% offline.
            const useCachedDir = cachedRevisionDir !== null && t.env.allowLocalModels !== false
            const loadTarget = useCachedDir ? cachedRevisionDir : model
            const pipelineOptions = (targetDevice: "wasm" | "webgpu" | "cpu" | "auto") => ({
              dtype,
              device: targetDevice,
              cache_dir: cacheDir,
              revision,
              ...(useCachedDir ? { local_files_only: true } : {}),
              // Transformers.js 4.2 implements progress totals by probing
              // every local file with a full GET. Its 43 MB ONNX probe is not
              // consumed or cancelled in the published package and can race
              // the real download in a fresh Chromium cache. Coarse local
              // progress keeps the safe one-download path for npm consumers.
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
                // Fall back cleanly to WASM if WebGPU adapter/session init
                // fails on an unsupported or flaky browser GPU driver.
                pipe = await t.pipeline("token-classification", loadTarget, pipelineOptions("wasm"))
              }
            } else {
              pipe = await t.pipeline("token-classification", loadTarget, pipelineOptions(device))
            }
            if (coarseLocalProgress) {
              onProgress({ status: "ready", name: model, progress: 100 })
            }
            // Post-load integrity check: the files just downloaded are hashed
            // before the pipeline (and its fresh onnxruntime session) is
            // handed out for a first inference.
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

  // BERT's positional embeddings stop at 512 tokens; longer inputs make the
  // ONNX runtime throw, which would fail the whole redaction (and a fallback
  // to rules-only would silently leak every free-text name). Inputs that do
  // not fit are split at paragraph/sentence/whitespace boundaries with an
  // overlap wide enough that an entity cut by one seam appears whole in the
  // neighbouring chunk.
  const MAX_TOKENS = 480
  type CachedChunkSpan = { readonly start: number; readonly end: number; readonly label: PiiLabel }
  const chunkCache = new Map<string, readonly CachedChunkSpan[]>()
  const decodedTokenCache = new Map<number, string>()

  type PipeTokenizer = {
    encode?: (s: string) => ArrayLike<number>
    decode?: (ids: number[], options?: { skip_special_tokens?: boolean }) => string
  }

  const runLeafChunk = async (
    pipe: import("@huggingface/transformers").TokenClassificationPipeline,
    tokenizer: PipeTokenizer | undefined,
    chunk: string,
    ids: ArrayLike<number> | undefined,
    offset: number,
    out: Detection[],
  ): Promise<void> => {
    // reconstruct() requires LETTER.test(joined) and > 1 code point, so a
    // chunk with no letters at all can never yield a valid detection.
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
    // For very long single blocks (> ~2x MAX_TOKENS), step forward in linear
    // O(N) windows anchored at sentence/whitespace boundaries instead of
    // recursively halving: avoids O(N log N) re-tokenizations and keeps prefix
    // chunk boundaries stable when text is appended or edited near the end.
    const OVERLAP = 100
    let cursor = 0
    while (cursor < block.length) {
      const remaining = block.length - cursor
      // When the remaining tail fits in <= 2 chunks, finish with a direct leaf
      // check or balanced splitPoint (preserving midpoint overlap behaviour).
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

      // Estimate a window that targets ~MAX_TOKENS tokens without encoding the
      // rest of the document.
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

      // Shrink if token density exceeded the estimate.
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
      // If we ended cleanly on a sentence boundary (`. `, `! `, `? `, `\n`),
      // no entity spans the cut, so zero overlap is needed; otherwise keep
      // the standard seam overlap so entities crossing the cut appear whole.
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

    // Fast path for normal-sized inputs: single encode, single pass.
    if (chunk.length <= MAX_TOKENS * 5) {
      // encode() uses the same defaults the pipeline's own tokenizer call does
      // (special tokens on; a single-text batch pads to itself, i.e. not at
      // all), so ids[k] here is exactly the token the pipeline reports as
      // `index: k` -- that alignment is what the offset enrichment below relies
      // on.
      const ids = encTok.encode(chunk)
      if (ids.length <= MAX_TOKENS) {
        await runLeafChunk(pipe, encTok, chunk, ids, offset, out)
        return
      }
    }

    // For multi-paragraph documents that exceed MAX_TOKENS, pack whole
    // paragraphs left-to-right up to MAX_TOKENS so chunk boundaries stay
    // deterministic when later paragraphs are edited or appended, maximizing
    // zero-PII chunk cache hits without splitting entities across paragraphs.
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
        // Estimate merged token length in O(1) first; only re-encode the merged
        // group when approaching MAX_TOKENS so packing stays O(N) instead of O(K^2).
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
    // Lazy getter, NOT an eagerly started promise: an eager
    // `load().then(() => undefined)` starts the download at construction, and
    // if that load rejects while the consumer only ever calls detect(), the
    // rejection is unhandled and Node >= 15 crashes the whole process. Now no
    // promise (and no load) exists until someone actually awaits `ready` or
    // calls detect(), and a consumer awaiting `ready` sees the exact same
    // rejection as before. Not memoized either: every access defers to
    // load(), so `ready` agrees with detect() on the retry-after-failure
    // behaviour (the .catch in load() resets pipePromise, letting a later
    // call attempt the load again).
    get ready(): Promise<void> {
      return load().then(() => undefined)
    },
    async detect(text: string): Promise<Detection[]> {
      const pipe = await load()
      const collected: Detection[] = []
      await runChunk(pipe, text, 0, collected)
      // Seam dedupe: the same entity can be found by both neighbouring
      // chunks (or partially by one of them); keep the longest span.
      collected.sort((a, b) => a.start - b.start || b.end - a.end)
      const merged: Detection[] = []
      for (const d of collected) {
        const prev = merged[merged.length - 1]
        if (prev && d.start < prev.end) {
          // Two overlapping chunks saw the same entity with different
          // boundaries, which is exactly what the seam overlap exists to
          // produce. Cover the UNION rather than keeping whichever span is
          // longer: `collected` is sorted by ascending start, so a longer `d`
          // can still begin later, and replacing `prev` with it dropped
          // `prev`'s head. A name cut by the seam ("Anna Karlsson" from the
          // left chunk, "Karlsson Bergström" from the right) leaked its first
          // name that way. Extending is safe because the spans touch.
          if (d.end > prev.end) {
            prev.end = d.end
            prev.value = text.slice(prev.start, prev.end)
          }
          continue
        }
        merged.push({ ...d })
      }
      // A single-character span is never meaningful PII on its own (the model
      // tags "Q" in "Q3" as ORG); masking it just mangles the word around it.
      // Counted in code points, not UTF-16 units: one astral symbol is still
      // one character even though its .length is 2.
      const detections = merged.filter((d) => [...d.value].length > 1)
      if (!denySet) return detections
      return detections.flatMap((d) => applyDenylist(d, denySet))
    },
  }
}

export interface RawToken {
  entity?: string
  entity_group?: string
  score: number
  index?: number
  word: string
  start?: number | null
  end?: number | null
}

const baseType = (entity: string) => entity.replace(/^[BI]-/, "")

/**
 * The Transformers.js token-classification pipeline for BERT-wordpiece models
 * yields per-subword tokens (`john`, `kung`, `##sho`, …) with BIO tags but,
 * for tokenizers without offset tracking, no character spans. Exact spans win
 * when they exist (tokenizer-reported, or attached by {@link
 * enrichWithOffsets} on the default pipeline path); otherwise we rebuild
 * entities by merging subword/continuation tokens and locating the surface
 * string back in the original text, with the fail-closed adjacency guard in
 * {@link locateGroup} as the remaining defence against wrong-occurrence
 * matches.
 */
/**
 * Lowercase for position-stable matching. A character whose lowercase form
 * has a different LENGTH (e.g. Turkish "İ" becomes "i" + combining dot) is
 * kept as-is: otherwise every index computed on the lowered string drifts
 * against the original and entities after it are silently dropped (leaked).
 */
const safeLower = (s: string): string => {
  let out = ""
  for (const ch of s) {
    const lc = ch.toLowerCase()
    out += lc.length === ch.length ? lc : ch
  }
  return out
}

export function reconstruct(
  text: string,
  tokens: RawToken[],
  labelMap: LabelMap,
  minScore: number,
): Detection[] {
  if (tokens.length === 0) return []
  let lowerCache: string | null = null
  const getLower = () => {
    if (lowerCache === null) lowerCache = safeLower(text)
    return lowerCache
  }
  const out: Detection[] = []
  let cursor = 0
  // Position evidence for locateGroup: the index of the previously processed
  // token, and whether `cursor` sits exactly at that token's true end. When
  // both are known and the next group head carries the VERY next index (no
  // dropped O tokens in between), wordpiece construction means only
  // whitespace can separate the two tokens -- so locateGroup must not hop over
  // untokenised content to reach an earlier, identically spelled occurrence.
  let prevIndex: number | null = null
  let cursorExact = false
  let i = 0

  while (i < tokens.length) {
    const tok = tokens[i]
    if (!tok) {
      i++
      continue
    }
    const tag = tok.entity ?? tok.entity_group ?? ""
    if (!tag || tag === "O") {
      const nextCursor = advancePastToken(text, getLower, tok, cursor)
      cursorExact = nextCursor !== cursor
      cursor = nextCursor
      prevIndex = typeof tok.index === "number" ? tok.index : null
      i++
      continue
    }
    const base = baseType(tag)
    const group: RawToken[] = [tok]
    let j = i + 1
    const surfaceOf = (t: RawToken): string =>
      typeof t.start === "number" &&
      typeof t.end === "number" &&
      t.end > t.start &&
      t.word.includes("\uFFFD")
        ? text.slice(t.start, t.end).trim()
        : pieceOf(t)
    while (j < tokens.length) {
      const next = tokens[j]
      const prev = tokens[j - 1]
      if (!next || !prev) break
      const isBpeSubword =
        typeof prev.end === "number" &&
        typeof next.start === "number" &&
        (next.start === prev.end || (prev.start === next.start && prev.end === next.end)) &&
        !WHITESPACE.test(next.word[0] ?? "") &&
        LETTER.test(surfaceOf(prev)) &&
        LETTER.test(surfaceOf(next))
      const isSubword = next.word.startsWith("##") || isBpeSubword
      const nextTag = next.entity ?? next.entity_group ?? ""
      const contiguous = (next.index ?? j) === (prev.index ?? j - 1) + 1
      const continuesEntity = nextTag.startsWith("I-") && baseType(nextTag) === base
      // The model can emit a stray B- mid-entity right after a connector
      // ("Karl" B-PER, "-" I-PER, "Gustav" B-PER): splitting there would leave
      // a dangling "Karl-" that fails the whole-word check and leaks. Bridge
      // same-type B- tags only across a non-letter piece, so two full words
      // ("Sofia" + a false-positive "imorgon") are never glued together.
      const bridgesConnector =
        nextTag.startsWith("B-") && baseType(nextTag) === base && !LETTER.test(surfaceOf(prev))
      if (contiguous && (isSubword || continuesEntity || bridgesConnector)) {
        group.push(next)
        j++
      } else {
        break
      }
    }

    // Trim punctuation-only tokens at the edges (a group ending in "-" can
    // never sit on a word boundary and would be rejected wholesale). Keep a
    // trailing house number for ADR when the group already starts with a
    // street-name token: the model reliably emits `I-ADR 44`, and discarding
    // it here used to turn "Maskeragatan 44" into the partial span "Maskeragatan".
    // Numeric-only predictions still fail the LETTER check below, and digits
    // remain forbidden at the leading edge, so this does not revive the bare-
    // number false positives the precision guard was added to suppress.
    while (group.length > 0) {
      const tail = surfaceOf(group[group.length - 1] as RawToken)
      const keepHouseNumber =
        base === "ADR" &&
        DIGIT.test(tail) &&
        group.slice(0, -1).some((part) => LETTER.test(surfaceOf(part)))
      if (LETTER.test(tail) || keepHouseNumber) break
      group.pop()
    }
    while (group.length > 0 && !LETTER.test(surfaceOf(group[0] as RawToken))) group.shift()
    if (group.length === 0) {
      i = j
      continue
    }

    const avg = group.reduce((s, p) => s + p.score, 0) / group.length
    const joined = group.map(surfaceOf).join("")
    let located = false
    if (joined && avg >= minScore && LETTER.test(joined)) {
      // Case-sensitive first. maskera-sv-ner's tokenizer is cased, so the
      // token's `word` still carries the casing the text had, and an exact hit
      // is always the more trustworthy of the two. The folded pass stays as the
      // fallback for tokenizers that lower-case or strip accents.
      //
      // adjacentToPrev is the position evidence described at prevIndex above:
      // a group head whose index is the immediate successor of the token that
      // ended at `cursor` must follow it with nothing but whitespace between.
      const headIndex = group[0]?.index
      const adjacentToPrev =
        cursorExact &&
        prevIndex !== null &&
        typeof headIndex === "number" &&
        headIndex === prevIndex + 1
      const span =
        spanFromOffsets(group, text.length) ??
        locateGroup(text, text, group, cursor, false, adjacentToPrev) ??
        locateGroup(text, getLower(), group, cursor, true, adjacentToPrev)
      if (span) {
        located = true
        let start = span.start
        let end = span.end
        // Byte-BPE tokenizers (e.g. ModernBERT, RoBERTa) attach leading word-boundary
        // spaces to tokens (" Al", " 14"). Trim edge whitespace so offsets land strictly
        // on the entity text rather than swallowing the preceding space.
        while (start < end && WHITESPACE.test(text[start] as string)) start++
        while (end > start && WHITESPACE.test(text[end - 1] as string)) end--
        if (start >= end) {
          i = j
          continue
        }
        // The model can tag a trailing subword of a word it half-recognises
        // (e.g. "##r" in "dr Svensson"). Widen to the word boundary so the
        // whole word is redacted instead of leaked; lone fragments inside a
        // longer word are still rejected by isWholeWord below. Whole code
        // points, not UTF-16 units: half an astral surrogate pair is not a
        // letter, so unit-wise widening could stop in the MIDDLE of one
        // character and invent a word boundary inside it.
        while (start > 0) {
          const before = prevCodePoint(text, start)
          if (!LETTER.test(before)) break
          start -= before.length
        }
        // Swedish genitive: the (vocab-trimmed) model can stop right before
        // the possessive s ("Anna Karlsson" inside "Anna Karlssons"), and the
        // whole-word guard would then reject the span and leak the full name.
        // If exactly one s remains to the word boundary, take it. Anything
        // longer is a genuinely different word and still gets rejected.
        if ((text[end] === "s" || text[end] === "S") && !LETTER.test(nextCodePoint(text, end + 1)))
          end++
        // Swedish apartment/entrance suffixes are commonly written as a
        // detached A-D after the house number ("Maskeragatan 46 C"). q4 can
        // confidently tag the street + number but leave that final letter O.
        // Restrict the extension to A-D and require a non-word boundary after
        // it, so ordinary following words such as "i Stockholm" are untouched.
        if (base === "ADR" && DIGIT.test(prevCodePoint(text, end))) {
          const cadastral = text.slice(end).match(/^:\d{1,5}(?=$|[^\p{L}\p{N}:])/u)?.[0]
          if (cadastral) {
            end += cadastral.length
          } else {
            const suffix = text.slice(end).match(/^(\s+[A-Da-d])(?=$|[^\p{L}\p{N}])/u)
            const suffixText = suffix?.[1]
            if (suffixText) end += suffixText.length
          }
        }
        // The complement: an ADR span that stops at the street words can leave
        // the house number exposed ("Maskeras plats" tagged, the "1"
        // leaked; the 2026-07-14 sweep found the same on saint-prefixed
        // streets). A bare number right after a street span narrows the
        // address materially, so widen to include it (and any detached A-D
        // letter or cadastral `:unit` suffix after it). Ordinary following
        // words are untouched: the extension requires digits immediately after
        // the span.
        if (base === "ADR" && LETTER.test(prevCodePoint(text, end))) {
          const houseNumber = text
            .slice(end)
            .match(/^(\s+(?:nr\s+)?\d{1,4}(?::\d{1,5}|\s?[A-Da-d])?)(?=$|[^\p{L}\p{N}:])/u)
          const houseText = houseNumber?.[1]
          if (houseText) end += houseText.length
        }
        // Identifier-label words: in "Kommun A, org.nr 202100-4748" the model's
        // ORG span can swallow the "org" of the following "org.nr", leaving a
        // dangling ".nr" outside the placeholder. The label word introduces the
        // structured identifier (the rules layer's span), it is never part of
        // the name, so trim it plus the separators before it. Requiring a
        // separator keeps entities that ARE such a word ("Org" as a name)
        // intact, and spans ending in a digit ("Testgatan nr 5") never match.
        // The separator run is bounded rather than `+`: unanchored `[...]+$`
        // backtracks quadratically over a span that is mostly separators.
        // locateGroup caps the whitespace it skips between pieces, so such a
        // span can no longer reach here, but the bound stays as a second line
        // of defence. A real label separator is a comma and a space or two.
        //
        // The search runs against the TAIL of the span, not the whole slice:
        // the longest match the pattern can produce is 16 separators +
        // "personnr" + "." = 25 characters, so anything further from `end`
        // can never participate. Slicing the full span made each iteration
        // O(span), and a hostile token stream (reconstruct is exported) could
        // chain one trim per label-word, i.e. O(span^2) on "org, org, org, …".
        for (;;) {
          const labelWord = text
            .slice(Math.max(start, end - LABEL_WORD_TAIL), end)
            .match(/[\s,;:(]{1,16}(?:org|orgnr|pnr|personnr|nr)\.?$/iu)
          if (!labelWord) break
          end -= labelWord[0].length
        }
        const soloFragment = group.length === 1 && (group[0]?.word.startsWith("##") ?? false)
        if (!soloFragment && isWholeWord(text, start, end)) {
          const label = labelMap(base)
          if (label) {
            out.push({ start, end, value: text.slice(start, end), label })
          }
        }
        // Advance whether or not the group was kept. A rejected group still
        // says where the tokenizer had got to, and a cursor left behind is
        // exactly what lets a later group re-match this same stretch of text.
        if (end > cursor) cursor = end
        // `cursor` is exactly at the group's last token end only when nothing
        // was widened past it (a genitive s, a house number: those characters
        // belong to tokens the stream may still index AFTER this group, so
        // the adjacency evidence would be off by one entity's worth of text).
        cursorExact = cursor === end && end === span.end
      }
    }
    if (!located) {
      let exact = true
      for (const part of group) {
        const nextCursor = advancePastToken(text, getLower, part, cursor)
        if (nextCursor === cursor) exact = false // a part could not be placed
        cursor = nextCursor
      }
      cursorExact = exact
    }
    const lastToken = group[group.length - 1]
    prevIndex = typeof lastToken?.index === "number" ? lastToken.index : null
    i = j
  }
  // q4 can split a multiword address into adjacent same-label groups
  // ("Renstiernas" + "gata 22"). Joining only ADDRESS spans separated by
  // whitespace is safe and restores the full redaction boundary.
  const addressLabel = labelMap("ADR")
  if (!addressLabel) return out
  const merged: Detection[] = []
  for (const detection of out) {
    const previous = merged[merged.length - 1]
    const whitespaceSeparated =
      previous !== undefined && /^\s+$/u.test(text.slice(previous.end, detection.start))
    const continuesStreetAddress =
      detection.label === addressLabel && STREET_ADDRESS_TAIL.test(detection.value)
    if (
      whitespaceSeparated &&
      ((previous.label === addressLabel && detection.label === addressLabel) ||
        continuesStreetAddress)
    ) {
      previous.end = detection.end
      previous.value = text.slice(previous.start, previous.end)
      // A q4 boundary error can label the street-name prefix as another
      // entity ("Renstiernas" ORG + "gata 22" ADR). A numbered street-type
      // tail is strong address evidence, so make the combined span ADDRESS.
      if (continuesStreetAddress) previous.label = addressLabel
    } else {
      merged.push(detection)
    }
  }
  return merged
}

// The house number or cadastral unit reconstruct() appends to an ADR span that ends in letters.
const WIDENED_HOUSE_NUMBER = /\s+(?:nr\s+)?\d{1,4}(?::\d{1,5}|\s?[A-Da-d])?$/u

/**
 * Drops a detection whose whole surface form is a denylisted word. An address
 * that is only a denylisted label word plus the house number the widening step
 * appended ("clearingnummer 8327" from "clearingnummer 8327-9") is narrowed to
 * that number instead: the label word is never an address, but the digits may
 * be PII the rule layer does not recognise, so they stay masked.
 */
function applyDenylist(detection: Detection, denySet: ReadonlySet<string>): Detection[] {
  if (denySet.has(detection.value.toLowerCase())) return []
  if (detection.label !== "ADRESS") return [detection]
  const number = detection.value.match(WIDENED_HOUSE_NUMBER)
  if (!number || number.index === undefined) return [detection]
  if (!denySet.has(detection.value.slice(0, number.index).toLowerCase())) return [detection]
  const offset = number.index + (number[0].length - number[0].trimStart().length)
  const start = detection.start + offset
  return [{ ...detection, start, value: detection.value.slice(offset) }]
}

const LETTER = /\p{L}/u
const DIGIT = /\p{N}/u
const WHITESPACE = /\s/
/**
 * The whole code point immediately before/after a UTF-16 index. Boundary
 * checks must see whole code points: testing one UTF-16 unit makes half of an
 * astral surrogate pair "not a letter", so a unit-wise check invents a word
 * boundary in the middle of a single astral character.
 */
const prevCodePoint = (text: string, i: number): string => {
  if (i <= 0) return ""
  const unit = text.charCodeAt(i - 1)
  if (i >= 2 && unit >= 0xdc00 && unit <= 0xdfff) {
    const high = text.charCodeAt(i - 2)
    if (high >= 0xd800 && high <= 0xdbff) return text.slice(i - 2, i)
  }
  return text.slice(i - 1, i)
}
const nextCodePoint = (text: string, i: number): string => {
  const cp = text.codePointAt(i)
  return cp === undefined ? "" : String.fromCodePoint(cp)
}
/** Max whitespace skipped between two pieces of one entity; see locateGroup. */
const MAX_PIECE_GAP = 32
/**
 * How far back from a span's end an identifier-label word ("…, org.nr") can
 * start: 16 separator chars + "personnr" (8) + a trailing dot. See the trim
 * loop in reconstruct.
 */
const LABEL_WORD_TAIL = 25
const STREET_ADDRESS_TAIL =
  /^(?:gata(?:n)?|väg(?:en)?|gränd(?:en)?|allé(?:n)?|torg(?:et)?|plan)\s+\p{N}/iu

/** The surface text a token contributes, without the subword marker or BPE leading space. */
const pieceOf = (t: RawToken) => (t.word.startsWith("##") ? t.word.slice(2) : t.word.trimStart())

/**
 * Pin every token of a FULL decoded stream (special tokens as empty strings,
 * O tokens included) to its exact character span, walking the text in order.
 *
 * This is the position evidence locateGroup cannot have: the walk's cursor
 * has consumed EVERY preceding token, not just the confirmed entities, so an
 * identically spelled earlier occurrence ("Ring Anna. Anna är sjuk." where
 * the model only tagged the second "Anna") has already been stepped over and
 * can no longer be matched by mistake.
 *
 * Returns one entry per piece (null for zero-width special tokens), or null
 * for the whole stream when any piece cannot be found — an accent-stripping
 * tokenizer decodes to strings that are not in the text at all, and a partial
 * result would be worse than none. Whitespace between pieces is capped at
 * {@link MAX_PIECE_GAP} for the same reason as in locateGroup; a longer run
 * (PDF extraction produces those) bails out to the legacy search too.
 *
 * Exported for tests.
 */
export function locateTokenStream(
  text: string,
  pieces: readonly string[],
): Array<{ start: number; end: number } | null> | null {
  let lower: string | null = null
  const spans: Array<{ start: number; end: number } | null> = []
  let cursor = 0
  const findAt = (candidate: string): number => {
    if (!candidate) return -1
    let pos = text.indexOf(candidate, cursor)
    if (pos < 0) {
      if (lower === null) lower = safeLower(text)
      pos = lower.indexOf(safeLower(candidate), cursor)
    }
    if (pos < 0 || pos - cursor > MAX_PIECE_GAP) return -1
    for (let k = cursor; k < pos; k++) {
      if (!WHITESPACE.test(text[k] as string)) return -1
    }
    return pos
  }
  for (const piece of pieces) {
    if (piece === "") {
      spans.push(null)
      continue
    }
    // Byte-BPE tokenizers with add_prefix_space=true can emit a standalone " "
    // token at position 0 (e.g. ["", " ", "i", ...] for "i malmö") when the
    // text itself does not start with a space.
    if (cursor === 0 && piece === " " && text[0] !== " ") {
      spans.push(null)
      continue
    }
    let needle = piece
    let at = findAt(needle)
    if (at < 0 && needle.length > 1 && needle[0] === " ") {
      // Byte-BPE with add_prefix_space=true prepends a single synthetic space
      // at position 0 (e.g. " i" in "i göteborg och i malmö" or " \n" in
      // "\n\ti göteborg") or before whitespace-separated words. Strip only
      // that single space when the raw piece cannot match right at `cursor`.
      needle = needle.slice(1)
      at = findAt(needle)
    }
    if (at < 0 && needle.startsWith("##") && needle.length > 2) {
      // WordPiece single-id decode preserves the "##" continuation marker.
      needle = needle.slice(2)
      at = findAt(needle)
    }
    if (at < 0) return null
    const end = at + needle.length
    spans.push({ start: at, end })
    cursor = end
  }
  return spans
}

const MAX_DECODED_TOKEN_CACHE = 65_536

function enrichWithOffsets(
  decode: ((ids: number[], options?: { skip_special_tokens?: boolean }) => string) | undefined,
  ids: ArrayLike<number> | undefined,
  chunk: string,
  raw: RawToken[],
  decodedTokenCache?: Map<number, string>,
): void {
  if (!decode || !ids || ids.length === 0 || raw.length === 0) return
  // Group Byte-BPE tokens whose single-id decode contains U+FFFD (a multi-byte UTF-8
  // character like å/ä/ö split across adjacent token ids) so locateTokenStream sees
  // valid UTF-8 strings instead of replacement characters.
  const clusterPieces: string[] = []
  const tokenToCluster: number[] = new Array(ids.length)
  try {
    let k = 0
    while (k < ids.length) {
      const id = ids[k] as number
      let piece = decodedTokenCache?.get(id)
      if (piece === undefined) {
        piece = decode([id], { skip_special_tokens: true })
        if (decodedTokenCache && decodedTokenCache.size < MAX_DECODED_TOKEN_CACHE) {
          decodedTokenCache.set(id, piece)
        }
      }
      const cIdx = clusterPieces.length
      if (piece.includes("\uFFFD") && k + 1 < ids.length) {
        const groupIds = [id]
        let combined = piece
        let m = k + 1
        while (m < ids.length && m - k < 6 && combined.includes("\uFFFD")) {
          groupIds.push(ids[m] as number)
          combined = decode(groupIds, { skip_special_tokens: true })
          m++
        }
        clusterPieces.push(combined)
        for (let t = k; t < m; t++) tokenToCluster[t] = cIdx
        k = m
      } else {
        clusterPieces.push(piece)
        tokenToCluster[k] = cIdx
        k++
      }
    }
  } catch {
    return // a tokenizer that cannot decode single ids gets no enrichment
  }
  const clusterSpans = locateTokenStream(chunk, clusterPieces)
  if (!clusterSpans) return
  for (const tok of raw) {
    const index = tok.index
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= ids.length)
      continue
    const span = clusterSpans[tokenToCluster[index] as number]
    if (span && span.end > span.start) {
      tok.start = span.start
      tok.end = span.end
    }
  }
}

/**
 * The span the tokenizer itself reported, when it reported one.
 *
 * {@link RawToken} has always carried `start`/`end` and `reconstruct` ignored
 * them, searching for the surface string instead. That search exists for BERT
 * wordpiece, which tracks no offsets; where offsets are known — reported by
 * the tokenizer, or attached by {@link enrichWithOffsets} on the default
 * pipeline path — they are exact, and preferring them removes the
 * wrong-occurrence failure mode below outright rather than merely narrowing
 * it.
 */
function spanFromOffsets(group: RawToken[], length: number): { start: number; end: number } | null {
  const start = group[0]?.start
  const end = group[group.length - 1]?.end
  if (typeof start !== "number" || typeof end !== "number") return null
  if (!Number.isInteger(start) || !Number.isInteger(end)) return null
  if (start < 0 || end > length || start >= end) return null
  return { start, end }
}

/**
 * Move the search cursor past one token's surface text.
 *
 * {@link locateGroup} takes the first occurrence at or after `cursor`, so the
 * cursor is what separates an entity from an identically spelled word earlier
 * in the sentence, and its folded fallback pass makes even the casing no help.
 * Tokens tagged `O` used not to move the cursor at all.
 *
 * Transformers.js's token-classification pipeline drops `O` tokens before we
 * see them, so on maskera's own path this never fires; the case-sensitive
 * lookup above is what carries that job. It matters for anyone calling the
 * exported {@link reconstruct} with a full token stream, and it is the only
 * correct thing to do with an `O` token when one does arrive.
 *
 * Only a piece sitting exactly where the next token belongs counts, which is
 * immediately after the previous one with nothing but whitespace between:
 * wordpiece splits on whitespace and punctuation and makes a token of every
 * other character, so consecutive tokens are adjacent by construction. A
 * tokenizer configured to strip accents turns "Åsa" into "asa", which cannot be
 * found at its true position at all, and a plain distance bound would happily
 * let that piece drag the cursor to some later "asa" and skip every real entity
 * in between. Failing to advance is always safe; overshooting is not.
 */
function advancePastToken(
  text: string,
  getLower: () => string,
  token: RawToken,
  cursor: number,
): number {
  const end = token.end
  if (typeof end === "number" && Number.isInteger(end) && end > cursor && end <= text.length) {
    return end
  }
  const piece = pieceOf(token)
  if (!piece) return cursor
  let at = text.indexOf(piece, cursor)
  if (at < 0) at = getLower().indexOf(safeLower(piece), cursor)
  if (at < 0 || at - cursor > MAX_PIECE_GAP) return cursor
  for (let k = cursor; k < at; k++) {
    if (!WHITESPACE.test(text[k] as string)) return cursor
  }
  return at + piece.length
}

/**
 * Locate a token group's span in the original text, starting at `cursor`.
 * The tokenizer discards whitespace, so "Karl-Gustav" comes back as the
 * pieces `Karl`, `-`, `Gustav`, so we match piece by piece, allowing optional
 * whitespace before each new word (but none before a `##` continuation),
 * instead of guessing a single joined surface string.
 *
 * `haystack` is `text` itself for the case-sensitive pass and its {@link
 * safeLower} form for the folded fallback; `fold` says which, so the pieces are
 * normalised the same way the haystack was.
 *
 * The whitespace skip between pieces is capped at {@link MAX_PIECE_GAP}:
 * pieces of one entity sit a space or two apart, and an unbounded skip let
 * the retry loop below re-walk a 200k-space run (PDF extraction produces
 * exactly those) once per anchor of the head piece. Two pieces further apart
 * than the cap are not one entity anyway.
 *
 * `adjacentToCursor` is the fail-closed guard against the wrong-occurrence
 * failure mode: it is set when the group's head token carries the VERY next
 * token index after the token that ended exactly at `cursor` (see prevIndex
 * in reconstruct). Wordpiece emits a token for every non-whitespace
 * character, so between two index-contiguous tokens nothing but whitespace
 * can exist — an anchor that requires hopping over untokenised content to
 * reach an earlier, identically spelled occurrence is provably not this
 * group's occurrence and is skipped. Finding no anchor drops the entity,
 * which is the deliberate trade-off: a dropped model entity leaks at worst,
 * but a WRONGLY located one both mangles an innocent word and still leaks
 * the real one.
 */
function locateGroup(
  text: string,
  haystack: string,
  group: RawToken[],
  cursor: number,
  fold: boolean,
  adjacentToCursor = false,
): { start: number; end: number } | null {
  const norm = fold ? safeLower : identity
  const head = group[0]
  if (!head) return null
  const first = norm(pieceOf(head))
  if (!first) return null

  let start = haystack.indexOf(first, cursor)
  while (start >= 0) {
    if (adjacentToCursor) {
      let hopsContent = false
      for (let k = cursor; k < start; k++) {
        if (!WHITESPACE.test(text[k] as string)) {
          hopsContent = true
          break
        }
      }
      if (hopsContent) {
        start = haystack.indexOf(first, start + 1)
        continue
      }
    }
    let pos = start + first.length
    let ok = true
    for (let k = 1; k < group.length; k++) {
      const tok = group[k]
      if (!tok) {
        ok = false
        break
      }
      if (!tok.word.startsWith("##")) {
        let skipped = 0
        while (skipped < MAX_PIECE_GAP && pos < text.length && WHITESPACE.test(text[pos] ?? "")) {
          pos++
          skipped++
        }
      }
      const piece = norm(pieceOf(tok))
      if (piece && haystack.startsWith(piece, pos)) {
        pos += piece.length
      } else {
        ok = false
        break
      }
    }
    if (ok) return { start, end: pos }
    start = haystack.indexOf(first, start + 1)
  }
  return null
}

const identity = (s: string): string => s

/**
 * Where to cut an over-long chunk in two, with an overlap so an entity sitting
 * on the seam still appears whole in one of the halves.
 *
 * Splitting at whitespace is a PREFERENCE, never a licence to stand still.
 * The search walks up to 200 characters down from the middle, so on a short
 * but token-dense chunk whose only space sits near the start it would land
 * there, `mid - overlap` would clamp to 0, and the right-hand slice would be
 * the input itself: a fixed point that made `detect()` never return. 500
 * characters were enough (CJK and long symbol runs tokenize about 1:1, so they
 * pass MAX_TOKENS while staying short enough for the window to reach the
 * start), and because the runaway recursion floods the microtask queue it
 * starves timers too, so nothing times out and the process never recovers.
 *
 * Exported for tests: `leftEnd < chunk.length` and `0 < rightStart` is the
 * whole termination argument, and it is cheap to verify exhaustively.
 */
export function splitPoint(chunk: string): { leftEnd: number; rightStart: number } {
  const half = Math.floor(chunk.length / 2)
  const overlap = Math.min(100, Math.floor(chunk.length / 8))
  let mid = half
  for (let i = half; i > half - 200 && i > 1; i--) {
    if (WHITESPACE.test(chunk[i] ?? "")) {
      mid = i
      break
    }
  }
  // Fall back to the exact middle, which always leaves both sides shorter.
  if (mid + overlap >= chunk.length || mid <= overlap) mid = half
  return { leftEnd: mid + overlap, rightStart: mid - overlap }
}

function splitParagraphSpans(text: string): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = []
  const sep = /\r?\n[ \t]*\r?\n+/g
  let last = 0
  for (let m = sep.exec(text); m !== null; m = sep.exec(text)) {
    if (m.index > last) spans.push({ start: last, end: m.index })
    last = m.index + m[0].length
  }
  if (last < text.length) spans.push({ start: last, end: text.length })
  return spans
}

/**
 * Snap a proposed chunk end back to the nearest sentence boundary (`. `, `! `,
 * `? `, `\n`) within 200 chars, else the nearest whitespace within 200 chars.
 */
function snapChunkEnd(text: string, start: number, proposedEnd: number): number {
  if (proposedEnd >= text.length) return text.length
  const floor = Math.max(start + 1, proposedEnd - 200)
  let wsFallback = -1
  for (let i = proposedEnd; i > floor; i--) {
    const ch = text[i - 1] ?? ""
    if (ch === "\n") return i
    if ((ch === "." || ch === "!" || ch === "?") && WHITESPACE.test(text[i] ?? "")) {
      return i
    }
    if (wsFallback < 0 && WHITESPACE.test(text[i] ?? "")) {
      wsFallback = i
    }
  }
  return wsFallback > start ? wsFallback : proposedEnd
}

function endsAtSentenceBoundary(text: string, end: number): boolean {
  if (end <= 0 || end >= text.length) return true
  const prev = text[end - 1] ?? ""
  if (prev === "\n") return true
  return (prev === "." || prev === "!" || prev === "?") && WHITESPACE.test(text[end] ?? "")
}

function skipSpaces(text: string, index: number): number {
  let i = index
  while (i < text.length && WHITESPACE.test(text[i] ?? "")) i++
  return i
}

function snapOverlapStart(text: string, minIndex: number, proposedStart: number): number {
  if (proposedStart <= minIndex) return minIndex
  const ceil = Math.min(text.length, proposedStart + 40)
  for (let i = proposedStart; i < ceil; i++) {
    if (WHITESPACE.test(text[i] ?? "")) return i + 1
  }
  return proposedStart
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])
const SHA256_W = new Uint32Array(64)
const UTF8_ENCODER = new TextEncoder()

/**
 * Synchronous, zero-dependency FIPS 180-4 SHA-256 hex digest for the zero-PII
 * chunk span cache. Works identically in Node and browser Web Workers.
 */
function sha256Hex(input: string): string {
  const bytes = UTF8_ENCODER.encode(input)
  const bitLen = bytes.length * 8
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64
  const padded = new Uint8Array(paddedLen)
  padded.set(bytes)
  padded[bytes.length] = 0x80
  const view = new DataView(padded.buffer)
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false)
  view.setUint32(paddedLen - 4, bitLen >>> 0, false)

  let h0 = 0x6a09e667
  let h1 = 0xbb67ae85
  let h2 = 0x3c6ef372
  let h3 = 0xa54ff53a
  let h4 = 0x510e527f
  let h5 = 0x9b05688c
  let h6 = 0x1f83d9ab
  let h7 = 0x5be0cd19

  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) SHA256_W[i] = view.getUint32(off + i * 4, false)
    for (let i = 16; i < 64; i++) {
      const w15 = SHA256_W[i - 15] as number
      const w2 = SHA256_W[i - 2] as number
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3)
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10)
      SHA256_W[i] = ((SHA256_W[i - 16] as number) + s0 + (SHA256_W[i - 7] as number) + s1) >>> 0
    }
    let a = h0
    let b = h1
    let c = h2
    let d = h3
    let e = h4
    let f = h5
    let g = h6
    let h = h7
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))
      const ch = (e & f) ^ (~e & g)
      const t1 = (h + S1 + ch + (SHA256_K[i] as number) + (SHA256_W[i] as number)) >>> 0
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const t2 = (S0 + maj) >>> 0
      h = g
      g = f
      f = e
      e = (d + t1) >>> 0
      d = c
      c = b
      b = a
      a = (t1 + t2) >>> 0
    }
    h0 = (h0 + a) >>> 0
    h1 = (h1 + b) >>> 0
    h2 = (h2 + c) >>> 0
    h3 = (h3 + d) >>> 0
    h4 = (h4 + e) >>> 0
    h5 = (h5 + f) >>> 0
    h6 = (h6 + g) >>> 0
    h7 = (h7 + h) >>> 0
  }

  return (
    h0.toString(16).padStart(8, "0") +
    h1.toString(16).padStart(8, "0") +
    h2.toString(16).padStart(8, "0") +
    h3.toString(16).padStart(8, "0") +
    h4.toString(16).padStart(8, "0") +
    h5.toString(16).padStart(8, "0") +
    h6.toString(16).padStart(8, "0") +
    h7.toString(16).padStart(8, "0")
  )
}

/**
 * The model emits subword pieces, so a fragment can land in the middle of an
 * ordinary word (e.g. "par" inside "Motpart") or be pure digits ("14:20"). We
 * only keep spans that sit on word boundaries, the char on each side must not
 * be a letter, which drops both classes of false positive. Numbers are the
 * rule layer's job anyway. Whole code points on both sides (see
 * prevCodePoint/nextCodePoint): an astral letter is one character even though
 * it occupies two UTF-16 units.
 */
export function isWholeWord(text: string, start: number, end: number): boolean {
  return !LETTER.test(prevCodePoint(text, start)) && !LETTER.test(nextCodePoint(text, end))
}

/** Whether a hybrid detection came from the deterministic or model layer. */
export type HybridDetectionSource = "rule" | "model"

/** Built-in hybrid policies. Omit `profile` for the general default. */
export type RedactionProfile = "general" | "clinical"

/**
 * Optional final precision policy for the hybrid pipeline. Returning `false`
 * drops the detection. The source is explicit because suppressing a
 * deterministic rule has a very different privacy cost from suppressing a
 * probabilistic model guess.
 */
export type HybridDetectionFilter = (
  detection: Detection,
  input: string,
  source: HybridDetectionSource,
) => boolean

const CLINICAL_NON_PII = new Set([
  "diabetes",
  "dietist",
  "hemrehab",
  "ordinera hemrehab",
  "penicillin",
  "pneumoni",
  "vaken",
  "vfu huvudtrauma",
])

const CLINICAL_MEASUREMENT =
  /^(?:af|blodtryck|bt|crp|gcs|glukos|hb|kalium|kreatinin|mottagning|na|natrium|p-glukos|puls|sat|saturation|spo2|temp|temperatur|troponin|vårdas\s+avd)\b[\s:=/-]*(?:x?\d)/iu
const CLINICAL_IDENTIFIER_LABEL =
  /^journal(?:nummer|nr)\b[\s:#-]*(?:(?:[\p{L}\p{N}]{2,12}[-/]){1,3}[\p{L}\p{N}]{2,12}|\d{5,20})$/iu
const MEDICATION_WITH_DOSE = /^\p{L}[\p{L}'’-]*(?:\s+\p{L}[\p{L}'’-]*){0,2}\s+\d+(?:[.,]\d+)?$/u
const CLINICAL_UNIT_AFTER = /^\s*(?:g|ie|mg|mg\/ml|mikrogram|ml|mmhg|mmol\/l|µg|μg)(?=$|[^\p{L}])/iu

/**
 * Opt-in precision policy for clinical text. It removes high-confidence model
 * mistakes that are syntactically clinical measurements, medication doses or
 * unambiguous care terms. Rule detections are retained: structured PII must
 * never become dependent on a medical-language heuristic.
 *
 * Prefer `redactWithNer(text, { recognizer, profile: "clinical" })` for normal
 * journal/clinical workflows. This exported filter is the advanced building
 * block for callers composing their own policy. It is not the global default
 * because a domain filter always trades some recall for utility.
 */
export const clinicalPrecisionFilter: HybridDetectionFilter = (detection, input, source) => {
  if (source === "rule") return true
  const value = detection.value.trim().toLowerCase()
  if (CLINICAL_NON_PII.has(value)) return false
  if (CLINICAL_MEASUREMENT.test(value)) return false
  // The contextual rule still masks the identifier itself. Drop only the model's
  // wider, wrongly typed "Journalnummer <identifier>" span so the label word and
  // surrounding clinical prose stay readable.
  if (CLINICAL_IDENTIFIER_LABEL.test(value)) return false
  if (
    MEDICATION_WITH_DOSE.test(detection.value.trim()) &&
    CLINICAL_UNIT_AFTER.test(input.slice(detection.end, detection.end + 24))
  ) {
    return false
  }
  return true
}

// Lowercase town names are where q4 most often confuses LOC with ORG. Only
// override known Swedish localities and only when the model emitted the whole
// surface in lowercase; cased organisation names that share a city name keep
// the model's label. This changes the placeholder label, never whether the
// value is protected.
const LOWERCASE_SWEDISH_LOCALITIES = new Set([
  "alingsås",
  "borlänge",
  "borås",
  "eskilstuna",
  "falun",
  "gävle",
  "göteborg",
  "halmstad",
  "helsingborg",
  "hudiksvall",
  "härnösand",
  "jönköping",
  "kalmar",
  "karlskrona",
  "karlstad",
  "kiruna",
  "kristianstad",
  "linköping",
  "luleå",
  "lund",
  "malmö",
  "motala",
  "norrköping",
  "nyköping",
  "skellefteå",
  "stockholm",
  "sundsvall",
  "södertälje",
  "trollhättan",
  "uddevalla",
  "umeå",
  "uppsala",
  "visby",
  "västerås",
  "växjö",
  "örebro",
  "örnsköldsvik",
  "östersund",
])

const STREET_NAME_SURFACE =
  /(?:allén|backen|gata|gatan|gränd|gränden|gången|kajen|leden|plan|stigen|stranden|stråket|terrassen|torg|torget|väg|vägen)$/iu
const HOUSE_NUMBER_AFTER = /^(\s+(?:nr\s+)?\d{1,4}(?::\d{1,5}|\s?[A-Da-d])?)(?=$|[^\p{L}\p{N}:])/u
const CADASTRAL_UNIT_AFTER = /^:\d{1,5}(?=$|[^\p{L}\p{N}:])/u

/** Repair safe, surface-level q4 boundary/label errors before overlap merging. */
function normalizeModelDetection(input: string, detection: Detection): Detection {
  let normalized = detection
  const lower = detection.value.toLowerCase()
  if (
    detection.label === "ORGANISATION" &&
    detection.value === lower &&
    LOWERCASE_SWEDISH_LOCALITIES.has(lower)
  ) {
    normalized = { ...normalized, label: "PLATS" }
  }

  if (
    (normalized.label === "ADRESS" ||
      normalized.label === "PLATS" ||
      normalized.label === "ORGANISATION") &&
    STREET_NAME_SURFACE.test(normalized.value)
  ) {
    const tail = input.slice(normalized.end).match(HOUSE_NUMBER_AFTER)?.[1]
    if (tail) {
      const end = normalized.end + tail.length
      normalized = {
        ...normalized,
        end,
        value: input.slice(normalized.start, end),
        label: "ADRESS",
      }
    }
  } else if (normalized.label === "ADRESS" && DIGIT.test(prevCodePoint(input, normalized.end))) {
    const unit = input.slice(normalized.end).match(CADASTRAL_UNIT_AFTER)?.[0]
    if (unit) {
      const end = normalized.end + unit.length
      normalized = {
        ...normalized,
        end,
        value: input.slice(normalized.start, end),
      }
    }
  }
  return normalized
}

// Lowercase Swedish nouns and possessive-compatible adjectives that follow the
// sentence-initial possessive pronoun "Hans ..." ("Hans bror", "Hans bankkonto")
// and are never finite verbs following the male given name "Hans".
const POSSESSIVE_HANS_NEXT: ReadonlySet<string> = new Set([
  "bror",
  "broder",
  "syster",
  "sambo",
  "fru",
  "hustru",
  "make",
  "maka",
  "man",
  "partner",
  "fästmö",
  "fästman",
  "son",
  "dotter",
  "barn",
  "mamma",
  "pappa",
  "mor",
  "far",
  "föräldrar",
  "förälder",
  "familj",
  "släkting",
  "släktingar",
  "kusin",
  "moster",
  "faster",
  "morbror",
  "farbror",
  "mormor",
  "morfar",
  "farmor",
  "farfar",
  "barnbarn",
  "svärfar",
  "svärmor",
  "svåger",
  "svägerska",
  "vän",
  "kompis",
  "advokat",
  "ombud",
  "jurist",
  "chef",
  "kollega",
  "kollegor",
  "läkare",
  "psykolog",
  "terapeut",
  "kurator",
  "handläggare",
  "kontaktperson",
  "förvaltare",
  "förmyndare",
  "granne",
  "hyresvärd",
  "arbetsgivare",
  "klient",
  "kund",
  "patient",
  "lärare",
  "rektor",
  "bankkonto",
  "kontonummer",
  "konto",
  "telefon",
  "telefonnummer",
  "mobil",
  "mobilnummer",
  "nummer",
  "adress",
  "bostad",
  "lägenhet",
  "hus",
  "fastighet",
  "bil",
  "fordon",
  "namn",
  "efternamn",
  "förnamn",
  "personnummer",
  "samordningsnummer",
  "mejl",
  "mail",
  "e-post",
  "epost",
  "ärende",
  "avtal",
  "kontrakt",
  "hyresavtal",
  "ansökan",
  "anmälan",
  "journal",
  "diagnos",
  "sjukskrivning",
  "intyg",
  "inkomst",
  "lön",
  "skuld",
  "skulder",
  "försäkring",
  "uppgifter",
  "svar",
  "brev",
  "meddelande",
  "version",
  "berättelse",
  "påstående",
  "krav",
  "önskemål",
  "behov",
  "hälsa",
  "tillstånd",
  "situation",
  "arbete",
  "jobb",
  "skola",
  "företag",
  "bolag",
  "egna",
  "eget",
  "egen",
  "nya",
  "ny",
  "nytt",
  "gamla",
  "tidigare",
  "nuvarande",
  "enda",
  "första",
  "andra",
  "senaste",
  "närmaste",
  "äldsta",
  "yngsta",
])

function isSentenceStartPossessiveHans(input: string, detection: Detection): boolean {
  if (detection.label !== "NAMN" || detection.value !== "Hans") return false
  const atSentenceStart =
    detection.start === 0 ||
    /(?:[.!?…]\s+|\n\s*)$/u.test(input.slice(Math.max(0, detection.start - 16), detection.start))
  if (!atSentenceStart) return false
  const nextWord = input
    .slice(detection.end, detection.end + 32)
    .match(/^[ \t]+([a-zåäö-]+)\b/u)?.[1]
  return nextWord !== undefined && POSSESSIVE_HANS_NEXT.has(nextWord)
}

/**
 * Drop sentence-initial possessive "Hans <noun>" when no actual person named
 * Hans appears elsewhere in the same document. If the document does mention a
 * person named Hans, fail closed and keep the detection masked.
 */
function filterPossessiveHans(input: string, detections: Detection[]): Detection[] {
  const hasRealHans = detections.some((d) => {
    if (d.label !== "NAMN") return false
    const lower = d.value.toLowerCase()
    if (lower.startsWith("hans ")) return true
    if (lower === "hans" && !isSentenceStartPossessiveHans(input, d)) return true
    return false
  })
  if (hasRealHans) return detections
  return detections.filter((d) => !isSentenceStartPossessiveHans(input, d))
}

const ACCENT_FOLD: Readonly<Record<string, string>> = {
  á: "a",
  à: "a",
  â: "a",
  ã: "a",
  ç: "c",
  é: "e",
  è: "e",
  ê: "e",
  ë: "e",
  í: "i",
  ì: "i",
  î: "i",
  ï: "i",
  ñ: "n",
  ó: "o",
  ò: "o",
  ô: "o",
  õ: "o",
  ú: "u",
  ù: "u",
  û: "u",
  ü: "u",
  ý: "y",
  ÿ: "y",
}

/**
 * Fold case and non-Swedish diacritics ("Kallé" -> "kalle") while keeping
 * Swedish å, ä and ö distinct ("Åsa" never folds to "Asa").
 */
function foldNameKey(value: string): string {
  const lower = value.trim().toLowerCase().replace(/\s+/g, " ")
  let out = ""
  for (const ch of lower) {
    out += ACCENT_FOLD[ch] ?? ch
  }
  return out
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function isMixedCase(value: string): boolean {
  return value !== value.toUpperCase() && value !== value.toLowerCase()
}

function preferCanonicalDisplay(current: string, candidate: string): string {
  if (isMixedCase(candidate) && !isMixedCase(current)) return candidate
  return current
}

/**
 * Propagate high-precision name aliases within the same document when a full
 * multi-word NAMN was already detected:
 * - exact full name (case-insensitive, whole-word)
 * - `<FirstName> <LastInitial>` (case-insensitive, whole-word, first name >= 3 chars),
 *   so "(kalle p.)" is masked once "Kalle Parkinson" has been recognised.
 */
function propagateNameAliases(input: string, existing: Detection[]): Detection[] {
  const added: Detection[] = []
  const occupied = [...existing]
  const overlapsAny = (start: number, end: number) =>
    occupied.some((d) => d.start < end && d.end > start)

  const seenPatterns = new Set<string>()
  for (const d of existing) {
    if (d.label !== "NAMN") continue
    const words = d.value.trim().split(/\s+/).filter(Boolean)
    if (words.length < 2) continue
    const first = words[0] as string
    const last = words[words.length - 1] as string

    // 1. Exact full name (case-insensitive)
    const fullPattern = words.map(escapeRegExp).join("\\s+")
    if (!seenPatterns.has(`full:${fullPattern.toLowerCase()}`)) {
      seenPatterns.add(`full:${fullPattern.toLowerCase()}`)
      const re = new RegExp(`(?<!\\p{L})(${fullPattern})(?!\\p{L})`, "giu")
      for (const m of input.matchAll(re)) {
        if (m.index === undefined) continue
        const start = m.index
        const end = start + m[0].length
        if (overlapsAny(start, end)) continue
        const det: Detection = { start, end, value: input.slice(start, end), label: "NAMN" }
        added.push(det)
        occupied.push(det)
      }
    }

    // 2. First name + surname initial (e.g. "kalle p." / "Kalle P")
    if ([...first].length >= 3 && LETTER.test(last[0] ?? "")) {
      const initial = last[0] as string
      const aliasKey = `init:${first.toLowerCase()} ${initial.toLowerCase()}`
      if (!seenPatterns.has(aliasKey)) {
        seenPatterns.add(aliasKey)
        const re = new RegExp(
          `(?<!\\p{L})(${escapeRegExp(first)}\\s+${escapeRegExp(initial)})(?=$|[^\\p{L}])`,
          "giu",
        )
        for (const m of input.matchAll(re)) {
          if (m.index === undefined) continue
          const start = m.index
          const end = start + m[0].length
          if (overlapsAny(start, end)) continue
          const det: Detection = { start, end, value: input.slice(start, end), label: "NAMN" }
          added.push(det)
          occupied.push(det)
        }
      }
    }
  }
  return added
}

interface NameCluster {
  key: string
  canonical: string
  first: string
  firstHyphenHead: string | null
  last: string
  lastInitial: string
}

/**
 * Link unambiguous surface variants of the same person within one document
 * ("Kalle Parkinson", "Kalle", "Kalles", "Kallés", "Kalle P", "kalle p") to
 * one stable placeholder, and keep trailing Swedish genitive `-s` outside the
 * placeholder (`[NAMN_1]s`) when the stem matches an entity in the document.
 *
 * Ambiguous short forms (e.g. "Anna" when both "Anna Andersson" and "Anna Berg"
 * appear in the same document) are never merged.
 */
function resolveNameCoreference(
  input: string,
  detections: Detection[],
): {
  detections: Detection[]
  canonicalKey: (detection: Detection) => string
  canonicalValue: (detection: Detection) => string
} {
  const clustersByKey = new Map<string, NameCluster>()
  const standaloneDisplay = new Map<string, string>()

  for (const d of detections) {
    if (d.label !== "NAMN") continue
    const folded = foldNameKey(d.value)
    const words = folded.split(" ").filter(Boolean)
    if (words.length >= 2) {
      const lastWord = words[words.length - 1] as string
      // Do not treat an initial-only form ("Kalle P") as a full-name cluster.
      if ([...lastWord].length <= 1) continue
      const existing = clustersByKey.get(folded)
      if (existing) {
        existing.canonical = preferCanonicalDisplay(existing.canonical, d.value)
      } else {
        const first = words[0] as string
        const hyphenParts = first.split("-")
        const firstHyphenHead =
          hyphenParts.length > 1 && [...(hyphenParts[0] ?? "")].length >= 3
            ? (hyphenParts[0] as string)
            : null
        clustersByKey.set(folded, {
          key: folded,
          canonical: d.value,
          first,
          firstHyphenHead,
          last: lastWord,
          lastInitial: lastWord[0] ?? "",
        })
      }
    } else if (words.length === 1) {
      const existing = standaloneDisplay.get(folded)
      standaloneDisplay.set(folded, existing ? preferCanonicalDisplay(existing, d.value) : d.value)
    }
  }

  const clusters = [...clustersByKey.values()]

  const matchUniqueCluster = (folded: string): NameCluster | null => {
    const exact = clustersByKey.get(folded)
    if (exact) return exact

    const words = folded.split(" ").filter(Boolean)
    if (words.length === 2 && [...(words[1] as string)].length === 1) {
      const [first, initial] = words as [string, string]
      const hits = clusters.filter(
        (c) => (c.first === first || c.firstHyphenHead === first) && c.lastInitial === initial,
      )
      return hits.length === 1 ? (hits[0] as NameCluster) : null
    }

    if (words.length === 1 && [...(words[0] as string)].length >= 2) {
      const word = words[0] as string
      const hits = clusters.filter(
        (c) => c.first === word || c.firstHyphenHead === word || c.last === word,
      )
      return hits.length === 1 ? (hits[0] as NameCluster) : null
    }

    return null
  }

  const adjusted: Detection[] = []
  const binding = new Map<string, { key: string; display: string }>()

  for (const d of detections) {
    if (d.label !== "NAMN") {
      adjusted.push(d)
      continue
    }

    let current = d
    let folded = foldNameKey(current.value)
    let cluster = matchUniqueCluster(folded)

    // Swedish genitive `-s`: strip trailing s onto the surrounding prose when
    // the stem matches a unique cluster or another standalone NAMN in this text.
    if (
      !cluster &&
      current.value.length >= 3 &&
      (current.value.endsWith("s") || current.value.endsWith("S"))
    ) {
      const stem = current.value.slice(0, -1)
      const foldedStem = foldNameKey(stem)
      const stemCluster = matchUniqueCluster(foldedStem)
      if (stemCluster || standaloneDisplay.has(foldedStem)) {
        const end = current.end - 1
        current = { ...current, end, value: input.slice(current.start, end) }
        folded = foldedStem
        cluster = stemCluster
      }
    }

    adjusted.push(current)
    const spanId = `${current.start}:${current.end}:${current.label}`
    if (cluster) {
      binding.set(spanId, { key: cluster.key, display: cluster.canonical })
    } else {
      const display = standaloneDisplay.get(folded) ?? current.value
      binding.set(spanId, { key: folded, display })
    }
  }

  return {
    detections: adjusted,
    canonicalKey: (detection) => {
      if (detection.label !== "NAMN") return detection.value
      return (
        binding.get(`${detection.start}:${detection.end}:${detection.label}`)?.key ??
        foldNameKey(detection.value)
      )
    },
    canonicalValue: (detection) => {
      if (detection.label !== "NAMN") return detection.value
      return (
        binding.get(`${detection.start}:${detection.end}:${detection.label}`)?.display ??
        detection.value
      )
    },
  }
}

/**
 * The hybrid entry point's default rule set. Whoever calls redactWithNer has
 * free text about people (nobody loads a 43 MB name model for server logs),
 * so the free-text heuristics `adress` and `lagenhetsnummer` are on by
 * default here: both are low-risk (street suffix + house number, literal
 * "lgh" prefix), and the address RULE guarantees the house number is always
 * inside the mask where the model's ADR span sometimes splits it. `regnummer`
 * stays opt-in even here: three letters + three digits is also the shape of
 * booking codes and case ids, exactly what support text is full of. The
 * synchronous rules-only `redact()` keeps the conservative structured
 * defaults.
 */
export const hybridDefaultDetectors = [
  ...defaultDetectors,
  ...contextualDetectors,
  adress,
  lagenhetsnummer,
]

export interface RedactWithNerOptions extends Pick<RedactOptions, "placeholder"> {
  recognizer: NerRecognizer
  /**
   * Named built-in policy. `clinical` preserves common measurements, doses
   * and care terms; omit this option (or use `general`) for the default.
   */
  profile?: RedactionProfile
  /**
   * Rule-based detectors to combine with the model.
   * Default: {@link hybridDefaultDetectors} (all structured built-ins plus
   * the `adress` and `lagenhetsnummer` heuristics).
   */
  detectors?: RedactOptions["detectors"]
  /**
   * Additional custom precision policy applied to both layers before overlap
   * resolution and composed with the selected profile. See
   * {@link clinicalPrecisionFilter}.
   */
  detectionFilter?: HybridDetectionFilter
}

const HYBRID_WORD_CHAR = /[\p{L}\p{N}]/u

/**
 * Hybrid redaction: run the deterministic rule detectors AND the NER model,
 * then merge everything through core's stable-placeholder / overlap engine.
 *
 * **Rules win on overlap.** Structured PII (IBAN, card, phone, personnummer…) is
 * deterministic and authoritative; the model can misread digit groups as
 * addresses, so any model detection overlapping a rule detection is dropped.
 * The model only fills the gaps the rules leave (free-text names/places).
 */
export async function redactWithNer(
  input: string,
  options: RedactWithNerOptions,
): Promise<RedactResult> {
  const profileFilter = options.profile === "clinical" ? clinicalPrecisionFilter : undefined
  const keepDetection = (detection: Detection, source: HybridDetectionSource): boolean =>
    (profileFilter?.(detection, input, source) ?? true) &&
    (options.detectionFilter?.(detection, input, source) ?? true)

  // Same folded view as the synchronous `redact()`, so a zero-width space
  // cannot hide a personnummer from the rule half of the hybrid either.
  const ruleDetections = runDetectors(input, options.detectors ?? hybridDefaultDetectors).filter(
    (detection) => keepDetection(detection, "rule"),
  )

  const modelDetections = filterPossessiveHans(
    input,
    (await options.recognizer.detect(input))
      .map((detection) => normalizeModelDetection(input, detection))
      .filter((detection) => keepDetection(detection, "model")),
  )

  // Rules are authoritative on THEIR spans, but a model span that merely
  // touches a rule span must not be dropped wholesale: the model sometimes
  // glues a name to the e-mail local-part that follows it, and dropping the
  // whole span would leak the name. Clip away the rule intervals and keep
  // whatever meaningful segments remain.
  // Clip by interval subtraction against the rule spans, sorted once, rather
  // than re-walking the whole segment list per rule span: that list grows by
  // one per overlapping rule, so the nested version was quadratic in the rule
  // count under one model span. Measured on a 79 kB log dump with 4k e-mail
  // detections and 50 document-wide model spans: 3.3 s of blocked event loop,
  // doubling the log quadrupled it. The single cursor sweep below visits each
  // rule span once per model span it can actually overlap.
  const sortedRules = [...ruleDetections].sort((a, b) => a.start - b.start || a.end - b.end)
  const keptModel: Detection[] = []
  for (const d of modelDetections) {
    const segments: Array<[number, number]> = []
    let cursor = d.start
    for (const r of sortedRules) {
      if (r.start >= d.end) break
      if (r.end <= cursor) continue
      if (r.start > cursor) segments.push([cursor, Math.min(r.start, d.end)])
      cursor = Math.max(cursor, r.end)
      if (cursor >= d.end) break
    }
    if (cursor < d.end) segments.push([cursor, d.end])
    for (let [s, e] of segments) {
      while (s < e && !HYBRID_WORD_CHAR.test(input[s] ?? "")) s++
      while (e > s && !HYBRID_WORD_CHAR.test(input[e - 1] ?? "")) e--
      if (e - s <= 1) continue
      const value = input.slice(s, e)
      // A CLIPPED remnant is often the keyword stuck to the structured value
      // the rule just took ("IBAN" in "IBAN SE45..."): junk, not PII. The
      // denylist models exactly those words, so clipped remnants (and only
      // those; untouched spans already passed the recognizer's own filter)
      // are checked against it.
      const wasClipped = s !== d.start || e !== d.end
      if (wasClipped && DEFAULT_DENYLIST.has(value.toLowerCase())) continue
      keptModel.push({ start: s, end: e, value, label: d.label })
    }
  }

  const propagated = propagateNameAliases(input, [...ruleDetections, ...keptModel]).filter(
    (detection) => keepDetection(detection, "model"),
  )

  const resolved = resolveNameCoreference(input, [...ruleDetections, ...keptModel, ...propagated])

  return redactFromDetections(input, resolved.detections, {
    placeholder: options.placeholder,
    canonicalKey: resolved.canonicalKey,
    canonicalValue: resolved.canonicalValue,
  })
}

import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { join } from "node:path"
import {
  canonicalize,
  clinicalPrecisionFilter,
  createNerRecognizer,
  type Detection,
  type Detector,
  hybridDefaultDetectors,
  MASKERA_SV_NER_MODEL,
  MASKERA_SV_NER_REVISION,
  type NerOptions,
  type NerRecognizer,
  type PiiLabel,
  type RedactionProfile,
  type RedactResult,
  redactFromDetections,
  redactWithNer,
} from "maskera"

export type MaskMode = "auto" | "rules"
export type NerPhase = "idle" | "loading" | "ready" | "failed"

export interface DetectedSpan {
  readonly start: number
  readonly end: number
  readonly label: PiiLabel
}

export interface ModelLoadEvent {
  phase: "loading" | "ready" | "error"
  model: string
  /** The quantization being loaded (`"q8"` on Node by default, `"q4"` for a local model path). */
  dtype?: string
  elapsedMs?: number
  error?: string
}

export interface EngineOptions {
  /** Default mode when a tool call omits `mode`. Default: `"auto"` (hybrid NER + rules). */
  defaultMode?: MaskMode
  /** Optional custom NerRecognizer (used in tests or custom deployments). */
  recognizer?: NerRecognizer
  /** Forwarded to `createNerRecognizer` when no custom recognizer is passed. */
  nerOptions?: NerOptions
  /** Optional lifecycle hook fired when the local ONNX model starts/finishes loading. */
  onModelStatus?: (event: ModelLoadEvent) => void
  /**
   * Max entries in the in-memory span cache (stores only SHA-256 digest keys
   * and `{ start, end, label }` offsets, never raw PII text). Default: `512`.
   * Set to `0` to disable caching.
   */
  maxCacheEntries?: number
}

export interface RedactInputOptions {
  mode?: MaskMode
  profile?: RedactionProfile
  customTerms?: readonly string[]
}

export interface MaskeraEngine {
  redact(
    text: string,
    options?: RedactInputOptions,
  ): Promise<{
    result: RedactResult
    modeUsed: "hybrid" | "rules"
    fallbackReason?: string
  }>
  /**
   * Returns validated, non-overlapping spans without constructing a throwaway
   * `RedactResult` string/map when callers apply spans directly into `SessionVault`.
   */
  detectSpans?(
    text: string,
    options?: RedactInputOptions,
  ): Promise<{
    spans: readonly DetectedSpan[]
    modeUsed: "hybrid" | "rules"
    fallbackReason?: string
  }>
  /**
   * Starts loading the local ONNX NER model in the background when defaultMode
   * is `"auto"`. Safe to call on server startup: rejections are captured in
   * `status().nerError` and never cause unhandled promise rejections.
   */
  warmup(): void
  /** Clears the in-memory span cache. */
  clearCache(): void
  status(): {
    defaultMode: MaskMode
    model: string
    revision: string
    nerPhase: NerPhase
    nerLoaded: boolean
    nerError: string | null
    cacheSize: number
    cacheHits: number
    cacheMisses: number
  }
}

const WORD_CHAR = /[\p{L}\p{N}_]/u
const DEFAULT_MAX_CACHE_ENTRIES = 512
const MAX_CUSTOM_DETECTOR_CACHE = 64
const COMPOUND_PACK_MAX_CHARS = 1200
const EMPTY_SPANS: readonly DetectedSpan[] = Object.freeze([])
const identityRestore = (s: string): string => s

type FastDetectSpansFn = NonNullable<MaskeraEngine["detectSpans"]>
const fastDetectSpansRegistry = new WeakMap<MaskeraEngine, FastDetectSpansFn>()

/**
 * Returns the fast span-only detector only when `engine` is the exact un-wrapped
 * `createMaskeraEngine()` instance, ensuring decorator/spread wrappers that
 * override `redact()` are never bypassed.
 */
export function getFastDetectSpans(engine: MaskeraEngine): FastDetectSpansFn | undefined {
  return fastDetectSpansRegistry.get(engine)
}

/**
 * 1-to-1 Cyrillic confusable characters that look visually identical to Latin
 * letters. Replacing each with its single Latin counterpart preserves exact
 * UTF-16 string offsets for lossless round-trip restoration.
 */
const CYRILLIC_CONFUSABLES: Readonly<Record<string, string>> = {
  "\u0410": "A",
  "\u0412": "B",
  "\u0421": "C",
  "\u0415": "E",
  "\u041d": "H",
  "\u0406": "I",
  "\u0408": "J",
  "\u041a": "K",
  "\u041c": "M",
  "\u041e": "O",
  "\u0420": "P",
  "\u0405": "S",
  "\u0422": "T",
  "\u0423": "Y",
  "\u0425": "X",
  "\u0430": "a",
  "\u0432": "b",
  "\u0441": "c",
  "\u0435": "e",
  "\u043d": "h",
  "\u0456": "i",
  "\u0458": "j",
  "\u043a": "k",
  "\u043c": "m",
  "\u043e": "o",
  "\u0440": "p",
  "\u0455": "s",
  "\u0442": "t",
  "\u0443": "y",
  "\u0445": "x",
}

const HAS_CYRILLIC_RE = /[\u0400-\u04ff]/
const LATIN_LETTER_RE = /[A-Za-z\u00c0-\u024f]/
const WORD_TOKEN_RE = /\p{L}+/gu
const SWEDISH_HYPHEN_COMPOUND_RE = /(?<!\p{L})([A-ZÅÄÖÉ][a-zåäöé]{2,})-([a-zåäöé]{3,})(?!\p{L})/gu
const COMPOUND_NER_LABELS = new Set<PiiLabel>(["NAMN", "ORG", "PLATS"])

/**
 * Folds Cyrillic homoglyphs back to their 1-to-1 Latin equivalents inside
 * mixed-script words (e.g. `Ann\u0430`) or all-confusable tokens embedded in
 * majority-Latin text, while leaving genuine Cyrillic prose untouched.
 */
export function normalizeMixedScriptHomoglyphs(text: string): {
  text: string
  changed: boolean
} {
  if (!HAS_CYRILLIC_RE.test(text)) return { text, changed: false }

  let latinCount = 0
  let cyrillicCount = 0
  for (const ch of text) {
    if (LATIN_LETTER_RE.test(ch)) latinCount += 1
    else if (HAS_CYRILLIC_RE.test(ch)) cyrillicCount += 1
  }
  const majorityLatin = latinCount > 0 && latinCount >= cyrillicCount * 2

  let changed = false
  const normalized = text.replace(WORD_TOKEN_RE, (word) => {
    if (!HAS_CYRILLIC_RE.test(word)) return word
    const hasLatin = LATIN_LETTER_RE.test(word)
    if (!hasLatin && !majorityLatin) return word
    // Only fold an all-Cyrillic word if every Cyrillic letter in it is a
    // confusable (so genuine Russian loanwords with non-confusables stay intact).
    if (!hasLatin) {
      for (const ch of word) {
        if (HAS_CYRILLIC_RE.test(ch) && !(ch in CYRILLIC_CONFUSABLES)) return word
      }
    }
    let out = ""
    let wordChanged = false
    for (const ch of word) {
      const mapped = CYRILLIC_CONFUSABLES[ch]
      if (mapped !== undefined) {
        out += mapped
        wordChanged = true
      } else {
        out += ch
      }
    }
    if (wordChanged) changed = true
    return out
  })
  return { text: normalized, changed }
}

const COMPOUND_WINDOW_RADIUS = 120

/**
 * Detects proper-noun prefixes in Swedish hyphenated compounds such as
 * `Eriksson-ärendet` or `Lindqvist-kontot` when the base pass missed them.
 * Probes only minimal merged sentence/line context windows around uncovered
 * candidates, packs short windows into single batched `ner.detect()` calls,
 * replaces only the candidate `-` with a space (1-to-1 offset preserving),
 * and keeps only NAMN/ORG/PLATS spans covering the prefix.
 */
async function detectHyphenatedCompoundPrefixes(
  text: string,
  ner: NerRecognizer,
  profile: RedactionProfile | undefined,
  existing: readonly Detection[],
): Promise<Detection[]> {
  if (!text.includes("-")) return []
  const candidates: Array<{ prefixStart: number; prefixEnd: number; hyphenIndex: number }> = []
  SWEDISH_HYPHEN_COMPOUND_RE.lastIndex = 0
  for (
    let m = SWEDISH_HYPHEN_COMPOUND_RE.exec(text);
    m !== null;
    m = SWEDISH_HYPHEN_COMPOUND_RE.exec(text)
  ) {
    const prefix = m[1]
    if (!prefix) continue
    const prefixStart = m.index
    const prefixEnd = prefixStart + prefix.length
    const alreadyCovered = existing.some((d) => d.start < prefixEnd && d.end > prefixStart)
    if (!alreadyCovered) {
      candidates.push({ prefixStart, prefixEnd, hyphenIndex: prefixEnd })
    }
  }
  if (candidates.length === 0) return []

  // Build minimal merged context windows around candidates so a single
  // hyphenated word in a 20 KB prompt probes ~200 chars instead of 20 KB.
  type ProbeWindow = {
    start: number
    end: number
    probeText: string
    items: Array<{ prefixStart: number; prefixEnd: number; hyphenIndex: number }>
  }
  const windows: ProbeWindow[] = []
  for (const c of candidates) {
    let winStart = Math.max(0, c.prefixStart - COMPOUND_WINDOW_RADIUS)
    while (winStart > 0 && WORD_CHAR.test(text[winStart - 1] ?? "")) winStart--
    let winEnd = Math.min(text.length, c.hyphenIndex + 1 + COMPOUND_WINDOW_RADIUS)
    while (winEnd < text.length && WORD_CHAR.test(text[winEnd] ?? "")) winEnd++

    const prev = windows[windows.length - 1]
    if (prev && winStart <= prev.end + 40) {
      prev.end = Math.max(prev.end, winEnd)
      prev.items.push(c)
    } else {
      windows.push({ start: winStart, end: winEnd, probeText: "", items: [c] })
    }
  }

  for (const win of windows) {
    const slice = text.slice(win.start, win.end)
    let probe = ""
    let last = 0
    for (const c of win.items) {
      const relHyphen = c.hyphenIndex - win.start
      probe += `${slice.slice(last, relHyphen)} `
      last = relHyphen + 1
    }
    probe += slice.slice(last)
    win.probeText = probe
  }

  // Pack multiple short probe windows separated by "\n\n" into one ner.detect() call
  // whenever combined length fits comfortably in one ONNX forward window.
  type PackedWindow = { win: ProbeWindow; batchStart: number; batchEnd: number }
  const batches: Array<{ packedText: string; entries: PackedWindow[] }> = []
  let currentEntries: PackedWindow[] = []
  let currentParts: string[] = []
  let currentLen = 0

  const flushBatch = () => {
    if (currentEntries.length === 0) return
    batches.push({ packedText: currentParts.join("\n\n"), entries: currentEntries })
    currentEntries = []
    currentParts = []
    currentLen = 0
  }

  for (const win of windows) {
    const sepLen = currentEntries.length > 0 ? 2 : 0
    if (
      currentEntries.length > 0 &&
      currentLen + sepLen + win.probeText.length > COMPOUND_PACK_MAX_CHARS
    ) {
      flushBatch()
    }
    const batchStart = currentEntries.length > 0 ? currentLen + 2 : 0
    const batchEnd = batchStart + win.probeText.length
    currentEntries.push({ win, batchStart, batchEnd })
    currentParts.push(win.probeText)
    currentLen = batchEnd
  }
  flushBatch()

  const extra: Detection[] = []
  const clinical = profile === "clinical"

  for (const batch of batches) {
    const rawDetections = await ner.detect(batch.packedText)
    let entryIdx = 0
    for (const d of rawDetections) {
      if (!COMPOUND_NER_LABELS.has(d.label)) continue
      while (
        entryIdx < batch.entries.length &&
        (batch.entries[entryIdx] as PackedWindow).batchEnd <= d.start
      ) {
        entryIdx += 1
      }
      const packed = batch.entries[entryIdx]
      if (!packed || d.start < packed.batchStart || d.end > packed.batchEnd) continue
      const localStart = d.start - packed.batchStart
      const localEnd = d.end - packed.batchStart
      if (clinical) {
        const localDet: Detection = {
          start: localStart,
          end: localEnd,
          label: d.label,
          value: packed.win.probeText.slice(localStart, localEnd),
        }
        if (!clinicalPrecisionFilter(localDet, packed.win.probeText, "model")) continue
      }
      const absStart = packed.win.start + localStart
      const absEnd = packed.win.start + localEnd
      for (const c of packed.win.items) {
        if (absStart <= c.prefixStart && absEnd >= c.prefixEnd && absEnd <= c.hyphenIndex) {
          extra.push({
            start: c.prefixStart,
            end: c.prefixEnd,
            label: d.label,
            value: text.slice(c.prefixStart, c.prefixEnd),
          })
          break
        }
      }
    }
  }
  return extra
}

interface SpanCacheEntry {
  readonly spans: readonly DetectedSpan[]
  readonly modeUsed: "hybrid" | "rules"
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function normalizeCustomTerms(rawTerms: readonly string[]): string[] {
  const unique = new Map<string, string>()
  for (const raw of rawTerms) {
    if (typeof raw !== "string") continue
    const trimmed = canonicalize(raw.trim()).text.trim()
    if (trimmed.length < 2 || trimmed.length > 160) continue
    const folded = trimmed.toLowerCase()
    if (!unique.has(folded)) unique.set(folded, trimmed)
    if (unique.size >= 200) break
  }
  return [...unique.values()].sort((a, b) => b.length - a.length)
}

/**
 * Builds a deterministic, case-insensitive, longest-first detector for caller-
 * supplied custom protected terms (client names, case IDs, codenames).
 */
export function buildCustomTermsDetector(rawTerms: readonly string[]): Detector | null {
  const sorted = normalizeCustomTerms(rawTerms)
  if (sorted.length === 0) return null

  // Embed per-term word boundaries inside the alternation so a longer term
  // whose trailing boundary fails (e.g. "Acme Corp" inside "Acme Corporation")
  // backtracks to the shorter valid whole-word term ("Acme").
  const pattern = new RegExp(
    sorted
      .map((term) => {
        const escaped = escapeRegExp(term)
        const startGuard = WORD_CHAR.test(term[0] ?? "") ? "(?<![\\p{L}\\p{N}_])" : ""
        const endGuard = WORD_CHAR.test(term[term.length - 1] ?? "") ? "(?![\\p{L}\\p{N}_])" : ""
        return `${startGuard}${escaped}${endGuard}`
      })
      .join("|"),
    "giu",
  )

  return {
    label: "EGENT",
    detect(text: string): Omit<Detection, "label">[] {
      const out: Omit<Detection, "label">[] = []
      pattern.lastIndex = 0
      for (let m = pattern.exec(text); m !== null; m = pattern.exec(text)) {
        const start = m.index
        const value = m[0]
        if (!value) {
          pattern.lastIndex += 1
          continue
        }
        out.push({ start, end: start + value.length, value })
      }
      return out
    },
  }
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function runDetectorsOnCanonical(
  originalText: string,
  canonical: ReturnType<typeof canonicalize>,
  targetText: string,
  detectors: readonly Detector[],
  profile: RedactionProfile | undefined,
): Detection[] {
  const clinical = profile === "clinical"
  const out: Detection[] = []
  for (let i = 0; i < detectors.length; i++) {
    const detector = detectors[i] as Detector
    const matches = detector.detect(targetText)
    for (let j = 0; j < matches.length; j++) {
      const m = matches[j] as Omit<Detection, "label">
      if (canonical.identity) {
        const det: Detection = { start: m.start, end: m.end, value: m.value, label: detector.label }
        if (!clinical || clinicalPrecisionFilter(det, targetText, "rule")) {
          out.push(det)
        }
      } else {
        const detOnTarget: Detection = {
          start: m.start,
          end: m.end,
          value: m.value,
          label: detector.label,
        }
        if (clinical && !clinicalPrecisionFilter(detOnTarget, targetText, "rule")) continue
        const [start, end] = canonical.span(m.start, m.end)
        if (end > start) {
          out.push({ start, end, label: detector.label, value: originalText.slice(start, end) })
        }
      }
    }
  }
  return out
}

function fastNonOverlappingSpans(
  text: string,
  detections: Detection[],
): readonly DetectedSpan[] | null {
  if (detections.length === 0) return EMPTY_SPANS
  if (detections.length === 1) {
    const d = detections[0] as Detection
    if (
      Number.isInteger(d.start) &&
      Number.isInteger(d.end) &&
      d.start >= 0 &&
      d.end <= text.length &&
      d.start < d.end &&
      !d.label.includes("[") &&
      !d.label.includes("]")
    ) {
      return [{ start: d.start, end: d.end, label: d.label }]
    }
    return null
  }
  const sorted = [...detections].sort((a, b) => a.start - b.start || b.end - a.end)
  let prevEnd = -1
  for (let i = 0; i < sorted.length; i++) {
    const d = sorted[i] as Detection
    if (
      !Number.isInteger(d.start) ||
      !Number.isInteger(d.end) ||
      d.start < 0 ||
      d.end > text.length ||
      d.start >= d.end ||
      d.start < prevEnd ||
      d.label.includes("[") ||
      d.label.includes("]")
    ) {
      return null
    }
    prevEnd = d.end
  }
  return sorted.map((d) => ({ start: d.start, end: d.end, label: d.label }))
}

export function createMaskeraEngine(options: EngineOptions = {}): MaskeraEngine {
  const defaultMode: MaskMode = options.defaultMode ?? "auto"
  const model = options.nerOptions?.model ?? MASKERA_SV_NER_MODEL
  const revision =
    options.nerOptions?.revision ??
    (model === MASKERA_SV_NER_MODEL ? MASKERA_SV_NER_REVISION : undefined)
  const maxCacheEntries = Math.max(0, options.maxCacheEntries ?? DEFAULT_MAX_CACHE_ENTRIES)

  // On Node CPU, int8 (`q8`, 56 MB) is ~2.5x faster than q4 (4.9 ms vs 12.3 ms
  // per text on Apple Silicon) and ships sha256-pinned on Hugging Face.
  // When a localModelPath is supplied, use q8 if model_quantized.onnx exists
  // locally; otherwise fall back to q4 for bundles that only ship model_q4.onnx.
  const localPath = options.nerOptions?.localModelPath
  const hasLocalQ8 =
    typeof localPath === "string" &&
    existsSync(join(localPath, model, "onnx", "model_quantized.onnx"))
  const dtype = options.nerOptions?.dtype ?? (localPath && !hasLocalQ8 ? "q4" : "q8")

  type NerLifecycle =
    | { phase: "idle"; recognizer: NerRecognizer | null }
    | { phase: "loading"; recognizer: NerRecognizer; startedAt: number; attempt: number }
    | { phase: "ready"; recognizer: NerRecognizer }
    | { phase: "failed"; recognizer: NerRecognizer; error: string }

  let lifecycle: NerLifecycle = { phase: "idle", recognizer: options.recognizer ?? null }
  let loadAttempt = 0

  // Zero-PII LRU cache: keys are SHA-256 hashes, values are only numeric
  // span offsets and labels. Replays static system prompts, tool schemas, and
  // prior conversation turns in <0.1ms instead of re-running ONNX every turn.
  const spanCache = new Map<string, SpanCacheEntry>()
  const customDetectorCache = new Map<string, Detector | null>()
  const customTermsRefCache = new WeakMap<
    readonly string[],
    { snapshot: readonly string[]; value: { detector: Detector | null; termsKey: string } }
  >()
  let cacheHits = 0
  let cacheMisses = 0

  function ensureRecognizerLoading(): NerRecognizer {
    if (lifecycle.phase === "loading" || lifecycle.phase === "ready") {
      return lifecycle.recognizer
    }
    const recognizer =
      lifecycle.recognizer ??
      createNerRecognizer({
        ...options.nerOptions,
        model,
        revision,
        dtype,
      })
    loadAttempt += 1
    const attempt = loadAttempt
    const startedAt = Date.now()
    lifecycle = { phase: "loading", recognizer, startedAt, attempt }
    options.onModelStatus?.({ phase: "loading", model, dtype })

    void recognizer.ready.then(
      () => {
        if (lifecycle.phase === "loading" && lifecycle.attempt === attempt) {
          lifecycle = { phase: "ready", recognizer }
          options.onModelStatus?.({
            phase: "ready",
            model,
            elapsedMs: Date.now() - startedAt,
          })
        }
      },
      (err) => {
        const message = err instanceof Error ? err.message : String(err)
        if (lifecycle.phase === "loading" && lifecycle.attempt === attempt) {
          lifecycle = { phase: "failed", recognizer, error: message }
          options.onModelStatus?.({
            phase: "error",
            model,
            elapsedMs: Date.now() - startedAt,
            error: message,
          })
        }
      },
    )
    return recognizer
  }

  function getCustomDetector(rawTerms: readonly string[] | undefined): {
    detector: Detector | null
    termsKey: string
  } {
    if (!rawTerms || rawTerms.length === 0) return { detector: null, termsKey: "" }
    const refCached = customTermsRefCache.get(rawTerms)
    if (refCached && sameStringList(refCached.snapshot, rawTerms)) {
      return refCached.value
    }
    const sorted = normalizeCustomTerms(rawTerms)
    if (sorted.length === 0) {
      const emptyVal = { detector: null, termsKey: "" }
      customTermsRefCache.set(rawTerms, { snapshot: [...rawTerms], value: emptyVal })
      return emptyVal
    }
    const termsKey = sorted.map((t) => `${t.length}:${t.toLowerCase()}`).join("|")
    let detector: Detector | null
    if (customDetectorCache.has(termsKey)) {
      detector = customDetectorCache.get(termsKey) ?? null
      customDetectorCache.delete(termsKey)
      customDetectorCache.set(termsKey, detector)
    } else {
      detector = buildCustomTermsDetector(sorted)
      if (customDetectorCache.size >= MAX_CUSTOM_DETECTOR_CACHE) {
        const oldest = customDetectorCache.keys().next().value
        if (oldest !== undefined) customDetectorCache.delete(oldest)
      }
      customDetectorCache.set(termsKey, detector)
    }
    const value = { detector, termsKey }
    customTermsRefCache.set(rawTerms, { snapshot: [...rawTerms], value })
    return value
  }

  function makeCacheKey(
    mode: MaskMode,
    profile: RedactionProfile | undefined,
    termsKey: string,
    text: string,
  ): string {
    return createHash("sha256")
      .update(`${mode}\0${profile ?? ""}\0${termsKey}\0`)
      .update(text)
      .digest("base64url")
  }

  function storeSpanCache(
    cacheKey: string,
    spans: readonly DetectedSpan[],
    modeUsed: "hybrid" | "rules",
  ): void {
    if (spanCache.size >= maxCacheEntries) {
      const oldest = spanCache.keys().next().value
      if (oldest !== undefined) spanCache.delete(oldest)
    }
    spanCache.set(cacheKey, { spans, modeUsed })
  }

  function buildResultFromSpans(text: string, spans: readonly DetectedSpan[]): RedactResult {
    if (spans.length === 0) {
      return { text, redactions: [], map: {}, restore: identityRestore }
    }
    return redactFromDetections(
      text,
      spans.map((s) => ({
        start: s.start,
        end: s.end,
        label: s.label,
        value: text.slice(s.start, s.end),
      })),
    )
  }

  async function detectSpansInternal(
    text: string,
    req: RedactInputOptions,
    wantResult: boolean,
  ): Promise<{
    spans: readonly DetectedSpan[]
    result?: RedactResult
    modeUsed: "hybrid" | "rules"
  }> {
    const requestedMode = req.mode ?? defaultMode
    const { detector: customDetector, termsKey } = getCustomDetector(req.customTerms)

    const cacheKey =
      maxCacheEntries > 0 && text.length > 0
        ? makeCacheKey(requestedMode, req.profile, termsKey, text)
        : null

    if (cacheKey) {
      const cached = spanCache.get(cacheKey)
      if (cached) {
        // Refresh LRU order.
        spanCache.delete(cacheKey)
        spanCache.set(cacheKey, cached)
        cacheHits += 1
        return {
          spans: cached.spans,
          ...(wantResult ? { result: buildResultFromSpans(text, cached.spans) } : {}),
          modeUsed: cached.modeUsed,
        }
      }
      cacheMisses += 1
    }

    const detectors = customDetector
      ? [...hybridDefaultDetectors, customDetector]
      : hybridDefaultDetectors

    if (requestedMode === "rules") {
      const canonical = canonicalize(text)
      const homoglyph = normalizeMixedScriptHomoglyphs(canonical.text)
      const targetText = homoglyph.changed ? homoglyph.text : canonical.text
      const detections = runDetectorsOnCanonical(
        text,
        canonical,
        targetText,
        detectors,
        req.profile,
      )

      if (detections.length === 0) {
        if (cacheKey) storeSpanCache(cacheKey, EMPTY_SPANS, "rules")
        return {
          spans: EMPTY_SPANS,
          ...(wantResult
            ? { result: { text, redactions: [], map: {}, restore: identityRestore } }
            : {}),
          modeUsed: "rules",
        }
      }

      if (!wantResult) {
        const fastSpans = fastNonOverlappingSpans(text, detections)
        if (fastSpans !== null) {
          if (cacheKey) storeSpanCache(cacheKey, fastSpans, "rules")
          return { spans: fastSpans, modeUsed: "rules" }
        }
      }

      const result = redactFromDetections(text, detections)
      const spans: DetectedSpan[] = result.redactions.map((r) => ({
        start: r.start,
        end: r.end,
        label: r.label,
      }))
      if (cacheKey) storeSpanCache(cacheKey, spans, "rules")
      return { spans, result, modeUsed: "rules" }
    }

    const ner = ensureRecognizerLoading()
    try {
      // Run NER on the canonicalized + mixed-script homoglyph-folded view so
      // invisible characters (ZWSP, soft hyphens, bidi controls), non-NFKC
      // forms, and Cyrillic confusables cannot split wordpieces and bypass
      // Swedish NER, while mapping spans back to exact original UTF-16
      // coordinates for lossless round-trip restoration.
      const canonical = canonicalize(text)
      const homoglyph = normalizeMixedScriptHomoglyphs(canonical.text)
      const isIdentity = canonical.identity && !homoglyph.changed
      const nerInput = isIdentity ? text : homoglyph.text
      const baseRes = await redactWithNer(nerInput, {
        recognizer: ner,
        detectors,
        profile: req.profile,
      })
      const baseDetections: Detection[] = baseRes.redactions.map((r) => ({
        start: r.start,
        end: r.end,
        label: r.label,
        value: nerInput.slice(r.start, r.end),
      }))
      const compoundExtras = await detectHyphenatedCompoundPrefixes(
        nerInput,
        ner,
        req.profile,
        baseDetections,
      )
      const combined =
        compoundExtras.length > 0 ? [...baseDetections, ...compoundExtras] : baseDetections

      let spans: readonly DetectedSpan[]
      let result: RedactResult | undefined
      if (isIdentity && compoundExtras.length === 0) {
        result = baseRes
        spans =
          baseRes.redactions.length === 0
            ? EMPTY_SPANS
            : baseRes.redactions.map((r) => ({ start: r.start, end: r.end, label: r.label }))
      } else {
        const mapped = combined.flatMap((d) => {
          const [start, end] = canonical.span(d.start, d.end)
          return end > start ? [{ start, end, label: d.label, value: text.slice(start, end) }] : []
        })
        if (!wantResult) {
          const fastSpans = fastNonOverlappingSpans(text, mapped)
          if (fastSpans !== null) {
            spans = fastSpans
          } else {
            result = redactFromDetections(text, mapped)
            spans = result.redactions.map((r) => ({ start: r.start, end: r.end, label: r.label }))
          }
        } else {
          result = redactFromDetections(text, mapped)
          spans =
            result.redactions.length === 0
              ? EMPTY_SPANS
              : result.redactions.map((r) => ({ start: r.start, end: r.end, label: r.label }))
        }
      }

      if (lifecycle.phase === "loading") {
        const elapsedMs = Date.now() - lifecycle.startedAt
        lifecycle = { phase: "ready", recognizer: ner }
        options.onModelStatus?.({ phase: "ready", model, elapsedMs })
      } else if (lifecycle.phase !== "ready") {
        lifecycle = { phase: "ready", recognizer: ner }
      }
      if (cacheKey) storeSpanCache(cacheKey, spans, "hybrid")
      return {
        spans,
        ...(result ? { result } : {}),
        modeUsed: "hybrid",
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (lifecycle.phase === "loading") {
        const elapsedMs = Date.now() - lifecycle.startedAt
        lifecycle = { phase: "failed", recognizer: ner, error: message }
        options.onModelStatus?.({ phase: "error", model, elapsedMs, error: message })
      } else {
        lifecycle = { phase: "failed", recognizer: ner, error: message }
      }
      // Fail loudly in auto mode rather than silently dropping free-text
      // names when the caller asked for full hybrid NER protection.
      throw new Error(
        `Hybrid NER failed to run (${message}). Pass mode="rules" explicitly if you only want deterministic structured redaction.`,
      )
    }
  }

  const detectSpans: FastDetectSpansFn = async (text: string, req: RedactInputOptions = {}) => {
    const out = await detectSpansInternal(text, req, false)
    return { spans: out.spans ?? out.result?.redactions ?? [], modeUsed: out.modeUsed }
  }

  const engineObj: MaskeraEngine = {
    warmup() {
      if (defaultMode !== "auto") return
      if (lifecycle.phase === "loading" || lifecycle.phase === "ready") return
      ensureRecognizerLoading()
    },

    clearCache() {
      spanCache.clear()
      cacheHits = 0
      cacheMisses = 0
    },

    detectSpans,

    async redact(text: string, req: RedactInputOptions = {}) {
      const out = await detectSpansInternal(text, req, true)
      return {
        result: out.result ?? buildResultFromSpans(text, out.spans),
        modeUsed: out.modeUsed,
      }
    },

    status() {
      return {
        defaultMode,
        model,
        revision: revision ?? "local",
        nerPhase: lifecycle.phase,
        nerLoaded: lifecycle.phase === "ready",
        nerError: lifecycle.phase === "failed" ? lifecycle.error : null,
        cacheSize: spanCache.size,
        cacheHits,
        cacheMisses,
      }
    },
  }
  fastDetectSpansRegistry.set(engineObj, detectSpans)
  return engineObj
}

/**
 * Returns an `onModelStatus` handler that prints a concise progress line on
 * stderr only when model loading takes longer than `delayMs` (default 350ms),
 * keeping warm/cached runs quiet while reassuring users during the initial
 * ONNX download (size per dtype in MODEL_DOWNLOAD_MB).
 */
/** Hub file sizes of the pinned model per dtype, rounded to MB (q4 is model_q4.onnx, q8 model_quantized.onnx). */
export const MODEL_DOWNLOAD_MB: Readonly<Record<string, number>> = { q4: 68, q8: 100 }

function downloadSize(dtype: string | undefined): string {
  const mb = dtype ? MODEL_DOWNLOAD_MB[dtype] : undefined
  return mb ? `, ~${mb} MB on first run` : ""
}

type ProgressLoggerState =
  | { tag: "quiet" }
  | { tag: "delayed"; timer: ReturnType<typeof setTimeout> }
  | { tag: "announced" }

export function createModelProgressLogger(
  write: (line: string) => void = (line) => process.stderr.write(`${line}\n`),
  delayMs = 350,
): (event: ModelLoadEvent) => void {
  let state: ProgressLoggerState = { tag: "quiet" }

  return (event) => {
    switch (event.phase) {
      case "loading": {
        if (state.tag === "delayed") clearTimeout(state.timer)
        const timer = setTimeout(() => {
          state = { tag: "announced" }
          write(
            `[maskera] Loading Swedish ONNX model (${event.model}${downloadSize(event.dtype)}, cached locally)...`,
          )
        }, delayMs)
        timer.unref?.()
        state = { tag: "delayed", timer }
        return
      }
      case "ready": {
        if (state.tag === "delayed") {
          clearTimeout(state.timer)
        } else if (state.tag === "announced") {
          write(`[maskera] Swedish ONNX model ready (${event.elapsedMs ?? 0}ms).`)
        }
        state = { tag: "quiet" }
        return
      }
      case "error": {
        if (state.tag === "delayed") {
          clearTimeout(state.timer)
        } else if (state.tag === "announced") {
          write(`[maskera] Swedish ONNX model load failed: ${event.error ?? "unknown error"}`)
        }
        state = { tag: "quiet" }
        return
      }
    }
  }
}

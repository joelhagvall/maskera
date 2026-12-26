import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import {
  canonicalize,
  clinicalPrecisionFilter,
  createNerRecognizer,
  type Detection,
  type DetectOptions,
  type Detector,
  type HybridDetectionFilter,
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
  runDetectors,
} from "maskera"
import { SpanLru } from "./lru"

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
   * and `{ start, end, label }` offsets, never raw PII text), about 0.3 KB each. Default: `65536`, so a full context window
   * of history fits; a smaller cache re-runs the model on all of it every turn.
   * Set to `0` to disable caching.
   */
  maxCacheEntries?: number
}

export interface RedactInputOptions extends DetectOptions {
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
   *
   * With `unlessCached`, model files that are already on disk stay unloaded until
   * the first call that needs them. Files missing at this point still load now, so that
   * the first call does not wait for the download. Files deleted later are downloaded then.
   */
  warmup(options?: { unlessCached?: boolean }): void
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
const DEFAULT_MAX_CACHE_ENTRIES = 65_536
const MAX_CACHED_SPANS = 262_144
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

const CYRILLIC_CONFUSABLE_BYTE = new Uint8Array(256)
for (const [cyr, lat] of Object.entries(CYRILLIC_CONFUSABLES)) {
  CYRILLIC_CONFUSABLE_BYTE[cyr.charCodeAt(0) - 0x0400] = lat.charCodeAt(0)
}

function isLatinCode(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 0x00c0 && c <= 0x024f)
}

const HAS_CYRILLIC_RE = /[\u0400-\u04ff]/
const WORD_TOKEN_RE = /\p{L}+/gu
const SWEDISH_HYPHEN_COMPOUND_RE = /(?<!\p{L})([A-ZÅÄÖÉ][a-zåäöé]{2,})-([a-zåäöé]{3,})(?!\p{L})/gu
const COMPOUND_NER_LABELS = new Set<PiiLabel>(["NAMN", "ORG", "PLATS"])

/**
 * Unambiguous English function/CLI/OS tokens that the Swedish NER model can
 * misclassify when coding-agent context reaches hybrid mode. Matched
 * case-insensitively on whole model spans only (never deterministic rules).
 */
const MCP_AGENT_MODEL_DENYLIST: ReadonlySet<string> = new Set([
  "use",
  "always",
  "while",
  "stdin",
  "stdout",
  "stderr",
  "users",
  "memory",
  "alias",
  "attachments",
  "outreach",
  "external",
  "inbox",
  "query",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
])
const TABULAR_COLUMN_GAP_RE = /\t| {3,}/
const URL_MARKDOWN_DELIM_RE = /[`']/
const URL_TRAILING_PUNCT = "`'.,;:!?)"

/**
 * Agent/MCP precision filter applied to NER model detections only.
 * Preserves 100 % of deterministic rules and multi-word Swedish/person names.
 */
const mcpModelNoiseFilter: HybridDetectionFilter = (detection, _input, source) => {
  if (source === "rule") return true
  const trimmed = detection.value.trim()
  if (!trimmed) return false
  if (MCP_AGENT_MODEL_DENYLIST.has(trimmed.toLowerCase())) return false
  if (TABULAR_COLUMN_GAP_RE.test(trimmed)) return false
  return true
}

function wrapUrlDetectorForMarkdown(base: Detector): Detector {
  return {
    label: base.label,
    detect(text: string) {
      const raw = base.detect(text)
      const out: Array<{ start: number; end: number; value: string }> = []
      for (let i = 0; i < raw.length; i++) {
        const hit = raw[i]
        if (!hit) continue
        let value = hit.value
        const cut = value.search(URL_MARKDOWN_DELIM_RE)
        if (cut >= 0) value = value.slice(0, cut)
        // Scan back from the end: an unanchored `[...]+$` regex is O(n^2) on punctuation runs.
        let valueEnd = value.length
        while (valueEnd > 0 && URL_TRAILING_PUNCT.includes(value[valueEnd - 1] as string))
          valueEnd--
        if (valueEnd < 4) continue
        value = value.slice(0, valueEnd)
        out.push({ start: hit.start, end: hit.start + value.length, value })
      }
      return out
    },
  }
}

const MCP_DEFAULT_DETECTORS: Detector[] = hybridDefaultDetectors.map((det) =>
  det.label === "URL" ? wrapUrlDetectorForMarkdown(det) : det,
)
/**
 * Common non-proper-noun English/Swedish hyphenated prefixes (e.g. "Client-side",
 * "Self-hosted", "Read-only", "Kund-tjänst") that otherwise trigger a wasted
 * second ONNX pass on coding/agent prompts.
 */
const NON_PROPER_COMPOUND_PREFIXES: ReadonlySet<string> = new Set(
  (
    "anti,auto,back,best,client,code,cold,cross,data,deep,double,down,dual,edge,end,fast,file," +
    "first,front,full,half,hard,high,hot,inline,inter,intra,last,left,line,live,load,local,lock," +
    "long,low,main,meta,micro,mid,mini,mock,multi,near,next,non,off,one,open,out,over,page,pass," +
    "path,peer,per,post,pre,prev,pull,push,rate,raw,read,real,right,root,round,rule,run,safe,same," +
    "self,semi,server,short,side,single,slow,soft,span,state,step,sub,sync,task,test,text,time," +
    "tool,top,tree,true,turn,two,type,under,unit,user,warm,web,well,wide,word,work,write,zero," +
    "användar,arbets,avtals,bank,bolags,dag,del,drift,efter,företags,för,grund,hel,hem,huvud," +
    "hyres,höst,journal,konto,kort,krav,kund,kväll,mail,mejl,morgon,mål,månad,natt,person,plan," +
    "post,pris,sam,sjuk,skatte,slut,sommar,start,stöd,säkerhets,telefon,tid,tilläggs,vecka,vinter," +
    "vår,ärende,års"
  ).split(","),
)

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
  for (let i = 0, len = text.length; i < len; i++) {
    const c = text.charCodeAt(i)
    if (isLatinCode(c)) latinCount += 1
    else if (c >= 0x0400 && c <= 0x04ff) cyrillicCount += 1
  }
  const majorityLatin = latinCount > 0 && latinCount >= cyrillicCount * 2

  let changed = false
  const normalized = text.replace(WORD_TOKEN_RE, (word) => {
    let hasCyr = false
    let hasLat = false
    let hasNonConfusableCyr = false
    for (let i = 0, wlen = word.length; i < wlen; i++) {
      const c = word.charCodeAt(i)
      if (c >= 0x0400 && c <= 0x04ff) {
        hasCyr = true
        if (CYRILLIC_CONFUSABLE_BYTE[c - 0x0400] === 0) hasNonConfusableCyr = true
      } else if (isLatinCode(c)) {
        hasLat = true
      }
    }
    if (!hasCyr) return word
    if (!hasLat && (!majorityLatin || hasNonConfusableCyr)) return word
    let out = ""
    let last = 0
    for (let i = 0, wlen = word.length; i < wlen; i++) {
      const c = word.charCodeAt(i)
      if (c >= 0x0400 && c <= 0x04ff) {
        const mapped = CYRILLIC_CONFUSABLE_BYTE[c - 0x0400] as number
        if (mapped !== 0) {
          out += word.slice(last, i) + String.fromCharCode(mapped)
          last = i + 1
        }
      }
    }
    if (last === 0) return word
    changed = true
    return out + word.slice(last)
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
  options: DetectOptions,
): Promise<Detection[]> {
  if (!text.includes("-")) return []
  const candidates: Array<{ prefixStart: number; prefixEnd: number; hyphenIndex: number }> = []
  let sortedExisting = existing
  if (existing.length > 1) {
    let isSorted = true
    for (let i = 1; i < existing.length; i++) {
      if ((existing[i] as Detection).start < (existing[i - 1] as Detection).start) {
        isSorted = false
        break
      }
    }
    if (!isSorted) sortedExisting = [...existing].sort((a, b) => a.start - b.start)
  }
  let exIdx = 0
  SWEDISH_HYPHEN_COMPOUND_RE.lastIndex = 0
  for (
    let m = SWEDISH_HYPHEN_COMPOUND_RE.exec(text);
    m !== null;
    m = SWEDISH_HYPHEN_COMPOUND_RE.exec(text)
  ) {
    const prefix = m[1]
    if (!prefix || NON_PROPER_COMPOUND_PREFIXES.has(prefix.toLowerCase())) continue
    const prefixStart = m.index
    const prefixEnd = prefixStart + prefix.length
    while (
      exIdx < sortedExisting.length &&
      (sortedExisting[exIdx] as Detection).end <= prefixStart
    ) {
      exIdx += 1
    }
    let alreadyCovered = false
    for (let j = exIdx; j < sortedExisting.length; j++) {
      const d = sortedExisting[j] as Detection
      if (d.start >= prefixEnd) break
      if (d.end > prefixStart) {
        alreadyCovered = true
        break
      }
    }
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

  const batchDetections =
    batches.length === 1
      ? [await ner.detect((batches[0] as (typeof batches)[number]).packedText, options)]
      : await Promise.all(batches.map((batch) => ner.detect(batch.packedText, options)))

  for (let bi = 0; bi < batches.length; bi++) {
    const batch = batches[bi] as (typeof batches)[number]
    const rawDetections = batchDetections[bi] ?? []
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
      const localDet: Detection = {
        start: localStart,
        end: localEnd,
        label: d.label,
        value: packed.win.probeText.slice(localStart, localEnd),
      }
      if (!mcpModelNoiseFilter(localDet, packed.win.probeText, "model")) continue
      if (clinical && !clinicalPrecisionFilter(localDet, packed.win.probeText, "model")) continue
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
function buildCustomTermsDetectorFromSorted(sorted: readonly string[]): Detector | null {
  if (sorted.length === 0) return null

  let allWordBounded = true
  for (let i = 0; i < sorted.length; i++) {
    const term = sorted[i] as string
    if (!WORD_CHAR.test(term[0] ?? "") || !WORD_CHAR.test(term[term.length - 1] ?? "")) {
      allWordBounded = false
      break
    }
  }

  // Factor common word-boundary guards outside the alternation when all terms
  // are word-bounded (preserving exact longest-first backtracking semantics),
  // falling back to per-term guards only for punctuation-bounded terms.
  const source = allWordBounded
    ? `(?<![\\p{L}\\p{N}_])(?:${sorted.map(escapeRegExp).join("|")})(?![\\p{L}\\p{N}_])`
    : sorted
        .map((term) => {
          const escaped = escapeRegExp(term)
          const startGuard = WORD_CHAR.test(term[0] ?? "") ? "(?<![\\p{L}\\p{N}_])" : ""
          const endGuard = WORD_CHAR.test(term[term.length - 1] ?? "") ? "(?![\\p{L}\\p{N}_])" : ""
          return `${startGuard}${escaped}${endGuard}`
        })
        .join("|")
  const pattern = new RegExp(source, "giu")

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

export function buildCustomTermsDetector(rawTerms: readonly string[]): Detector | null {
  return buildCustomTermsDetectorFromSorted(normalizeCustomTerms(rawTerms))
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
  // Delegate to @maskera/core's runDetectors so ScanHints, shared scanPnrRuns,
  // and creditCard's maxRun gate stay active (targetText is already canonical).
  const rawDetections = runDetectors(targetText, detectors as Detector[])
  if (!clinical && canonical.identity) return rawDetections
  const out: Detection[] = []
  for (let i = 0; i < rawDetections.length; i++) {
    const det = rawDetections[i] as Detection
    if (clinical && !clinicalPrecisionFilter(det, targetText, "rule")) continue
    if (canonical.identity) {
      out.push(det)
    } else {
      const [start, end] = canonical.span(det.start, det.end)
      if (end > start) {
        out.push({ start, end, label: det.label, value: originalText.slice(start, end) })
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

const ONNX_FILE_BY_DTYPE: Readonly<Record<string, string>> = {
  q4: "model_q4.onnx",
  q8: "model_quantized.onnx",
  fp32: "model.onnx",
}

/** Cache directory Transformers.js uses when none is configured, or null when it cannot be told. */
export function defaultModelCacheDir(): string | null {
  try {
    // Resolve through maskera: its copy of Transformers.js is the one that loads the model.
    const maskera = createRequire(import.meta.url).resolve("maskera")
    const transformers = createRequire(maskera).resolve("@huggingface/transformers")
    return join(dirname(dirname(transformers)), ".cache")
  } catch {
    return null
  }
}

/**
 * True when every file the load needs is on disk. Transformers.js renames finished
 * downloads into place, so an existing file is complete. Its hash is checked on load.
 */
function modelFilesOnDisk(
  nerOptions: NerOptions | undefined,
  model: string,
  revision: string | undefined,
  dtype: string,
): boolean {
  const onnxFile = ONNX_FILE_BY_DTYPE[dtype]
  if (!onnxFile) return false
  let modelDir: string
  if (nerOptions?.localModelPath !== undefined) {
    modelDir = join(nerOptions.localModelPath, model)
  } else {
    const cacheDir = nerOptions?.cacheDir ?? defaultModelCacheDir()
    if (!cacheDir) return false
    modelDir = join(cacheDir, model, revision === undefined || revision === "main" ? "" : revision)
  }
  return ["config.json", "tokenizer.json", "tokenizer_config.json", join("onnx", onnxFile)].every(
    (file) => existsSync(join(modelDir, file)),
  )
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
  const spanCache = new SpanLru<SpanCacheEntry>(maxCacheEntries, MAX_CACHED_SPANS)
  const customDetectorCache = new Map<string, Detector | null>()
  const customTermsRefCache = new WeakMap<
    readonly string[],
    {
      snapshot: readonly string[]
      value: { detector: Detector | null; detectors: Detector[]; termsKey: string }
    }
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
    detectors: Detector[]
    termsKey: string
  } {
    if (!rawTerms || rawTerms.length === 0) {
      return { detector: null, detectors: MCP_DEFAULT_DETECTORS, termsKey: "" }
    }
    const refCached = customTermsRefCache.get(rawTerms)
    if (refCached && sameStringList(refCached.snapshot, rawTerms)) {
      return refCached.value
    }
    const sorted = normalizeCustomTerms(rawTerms)
    if (sorted.length === 0) {
      const emptyVal = { detector: null, detectors: MCP_DEFAULT_DETECTORS, termsKey: "" }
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
      detector = buildCustomTermsDetectorFromSorted(sorted)
      if (customDetectorCache.size >= MAX_CUSTOM_DETECTOR_CACHE) {
        const oldest = customDetectorCache.keys().next().value
        if (oldest !== undefined) customDetectorCache.delete(oldest)
      }
      customDetectorCache.set(termsKey, detector)
    }
    const detectors = detector ? [...MCP_DEFAULT_DETECTORS, detector] : MCP_DEFAULT_DETECTORS
    const value = { detector, detectors, termsKey }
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
    spanCache.set(cacheKey, { spans, modeUsed }, spans.length)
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
    const { detectors, termsKey } = getCustomDetector(req.customTerms)

    const cacheKey =
      maxCacheEntries > 0 && text.length > 0
        ? makeCacheKey(requestedMode, req.profile, termsKey, text)
        : null

    if (cacheKey) {
      const cached = spanCache.get(cacheKey)
      if (cached) {
        cacheHits += 1
        return {
          spans: cached.spans,
          ...(wantResult ? { result: buildResultFromSpans(text, cached.spans) } : {}),
          modeUsed: cached.modeUsed,
        }
      }
      cacheMisses += 1
    }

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
        caller: req.caller,
        detectors,
        profile: req.profile,
        detectionFilter: mcpModelNoiseFilter,
      })
      const needsCompoundPass = nerInput.includes("-")
      let baseDetections: Detection[] | null = null
      let compoundExtras: Detection[] = []
      if (needsCompoundPass) {
        baseDetections = baseRes.redactions.map((r) => ({
          start: r.start,
          end: r.end,
          label: r.label,
          value: nerInput.slice(r.start, r.end),
        }))
        compoundExtras = await detectHyphenatedCompoundPrefixes(
          nerInput,
          ner,
          req.profile,
          baseDetections,
          { caller: req.caller },
        )
      }

      let spans: readonly DetectedSpan[]
      let result: RedactResult | undefined
      if (isIdentity && compoundExtras.length === 0) {
        result = baseRes
        spans =
          baseRes.redactions.length === 0
            ? EMPTY_SPANS
            : baseRes.redactions.map((r) => ({ start: r.start, end: r.end, label: r.label }))
      } else {
        const baseList =
          baseDetections ??
          baseRes.redactions.map((r) => ({
            start: r.start,
            end: r.end,
            label: r.label,
            value: nerInput.slice(r.start, r.end),
          }))
        const combined = compoundExtras.length > 0 ? [...baseList, ...compoundExtras] : baseList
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
    warmup({ unlessCached = false } = {}) {
      if (defaultMode !== "auto") return
      if (lifecycle.phase === "loading" || lifecycle.phase === "ready") return
      if (unlessCached && modelFilesOnDisk(options.nerOptions, model, revision, dtype)) return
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
const MODEL_DOWNLOAD_MB: Readonly<Record<string, number>> = { q4: 68, q8: 100 }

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

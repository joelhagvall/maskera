import type { Detection, RedactOptions, RedactResult } from "@maskera/core"
import {
  adress,
  contextualDetectors,
  defaultDetectors,
  lagenhetsnummer,
  redactFromDetections,
  runDetectors,
} from "@maskera/core"
import { DEFAULT_DENYLIST } from "./constants"
import {
  clinicalPrecisionFilter,
  filterPossessiveHans,
  type HybridDetectionFilter,
  type HybridDetectionSource,
  normalizeModelDetection,
  propagateNameAliases,
  type RedactionProfile,
  resolveNameCoreference,
} from "./postprocess"
import { createNerRecognizerWithDefaults, type NerOptions, type NerRecognizer } from "./recognizer"

export * from "@maskera/core"
export { isWholeWord, splitPoint } from "./chunking"
export { DEFAULT_DENYLIST, defaultLabelMap, type LabelMap } from "./constants"
export {
  clinicalPrecisionFilter,
  type HybridDetectionFilter,
  type HybridDetectionSource,
  type RedactionProfile,
} from "./postprocess"
export type { NerOptions, NerProgressEvent, NerRecognizer } from "./recognizer"
export { locateTokenStream, type RawToken, reconstruct } from "./reconstruct"

/** Canonical Hugging Face id for maskera's Swedish PII model (68 MB q4 ONNX, MIT). */
export const MASKERA_SV_NER_MODEL = "joelhagvall/maskera-sv-ner"

/** Pinned Hub commit for {@link MASKERA_SV_NER_MODEL} (v28 weights). */
export const MASKERA_SV_NER_REVISION = "1cadac20252626c5b1f786b84c2f5cdb624de5ba"

export const DEFAULT_NER_MODEL = MASKERA_SV_NER_MODEL

/** Create an NER recognizer backed by a Transformers.js token-classification model. */
export function createNerRecognizer(options: NerOptions = {}): NerRecognizer {
  return createNerRecognizerWithDefaults(MASKERA_SV_NER_MODEL, MASKERA_SV_NER_REVISION, options)
}

/** Default deterministic rule set for hybrid redaction (structured rules + adress + lagenhetsnummer). */
export const hybridDefaultDetectors = [
  ...defaultDetectors,
  ...contextualDetectors,
  adress,
  lagenhetsnummer,
]

export interface RedactWithNerOptions extends Pick<RedactOptions, "placeholder"> {
  recognizer: NerRecognizer
  profile?: RedactionProfile
  detectors?: RedactOptions["detectors"]
  detectionFilter?: HybridDetectionFilter
}

const HYBRID_WORD_CHAR = /[\p{L}\p{N}]/u

/**
 * Hybrid redaction: run deterministic rule detectors and the NER model,
 * then merge through core's stable-placeholder engine (rules win on overlap).
 */
export async function redactWithNer(
  input: string,
  options: RedactWithNerOptions,
): Promise<RedactResult> {
  const profileFilter = options.profile === "clinical" ? clinicalPrecisionFilter : undefined
  const keepDetection = (detection: Detection, source: HybridDetectionSource): boolean =>
    (profileFilter?.(detection, input, source) ?? true) &&
    (options.detectionFilter?.(detection, input, source) ?? true)

  const ruleDetections = runDetectors(input, options.detectors ?? hybridDefaultDetectors).filter(
    (detection) => keepDetection(detection, "rule"),
  )

  const modelDetections = filterPossessiveHans(
    input,
    (await options.recognizer.detect(input))
      .map((detection) => normalizeModelDetection(input, detection))
      .filter((detection) => keepDetection(detection, "model")),
  )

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

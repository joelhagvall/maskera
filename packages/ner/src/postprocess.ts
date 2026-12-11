import type { Detection } from "@maskera/core"
import { DIGIT, hasMoreThanOneCodePoint, LETTER, prevCodePoint } from "./constants"

/** Whether a hybrid detection came from the deterministic or model layer. */
export type HybridDetectionSource = "rule" | "model"

/** Built-in hybrid policies. Omit `profile` for the general default. */
export type RedactionProfile = "general" | "clinical"

export type HybridDetectionFilter = (
  detection: Detection,
  input: string,
  source: HybridDetectionSource,
) => boolean

const CLINICAL_NON_PII = new Set(
  "diabetes,dietist,hemrehab,ordinera hemrehab,penicillin,pneumoni,vaken,vfu huvudtrauma".split(
    ",",
  ),
)

const CLINICAL_MEASUREMENT =
  /^(?:af|blodtryck|bt|crp|gcs|glukos|hb|kalium|kreatinin|mottagning|na|natrium|p-glukos|puls|sat|saturation|spo2|temp|temperatur|troponin|vårdas\s+avd)\b[\s:=/-]*(?:x?\d)/iu
const CLINICAL_IDENTIFIER_LABEL =
  /^journal(?:nummer|nr)\b[\s:#-]*(?:(?:[\p{L}\p{N}]{2,12}[-/]){1,3}[\p{L}\p{N}]{2,12}|\d{5,20})$/iu
const MEDICATION_WITH_DOSE = /^\p{L}[\p{L}'’-]*(?:\s+\p{L}[\p{L}'’-]*){0,2}\s+\d+(?:[.,]\d+)?$/u
const CLINICAL_UNIT_AFTER = /^\s*(?:g|ie|mg|mg\/ml|mikrogram|ml|mmhg|mmol\/l|µg|μg)(?=$|[^\p{L}])/iu

/** Opt-in precision policy for clinical text. Always preserves deterministic rules. */
export const clinicalPrecisionFilter: HybridDetectionFilter = (detection, input, source) => {
  if (source === "rule") return true
  const trimmed = detection.value.trim()
  const value = trimmed.toLowerCase()
  if (
    CLINICAL_NON_PII.has(value) ||
    CLINICAL_MEASUREMENT.test(value) ||
    CLINICAL_IDENTIFIER_LABEL.test(value)
  ) {
    return false
  }
  return !(
    MEDICATION_WITH_DOSE.test(trimmed) &&
    CLINICAL_UNIT_AFTER.test(input.slice(detection.end, detection.end + 24))
  )
}

const LOWERCASE_SWEDISH_LOCALITIES = new Set(
  (
    "alingsås borlänge borås eskilstuna falun gävle göteborg halmstad helsingborg hudiksvall " +
    "härnösand jönköping kalmar karlskrona karlstad kiruna kristianstad linköping luleå lund " +
    "malmö motala norrköping nyköping skellefteå stockholm sundsvall södertälje trollhättan " +
    "uddevalla umeå uppsala visby västerås växjö örebro örnsköldsvik östersund"
  ).split(" "),
)

const STREET_NAME_SURFACE =
  /(?:allén|backen|gata|gatan|gränd|gränden|gången|kajen|leden|plan|stigen|stranden|stråket|terrassen|torg|torget|väg|vägen)$/iu
const HOUSE_NUMBER_AFTER = /^(\s+(?:nr\s+)?\d{1,4}(?::\d{1,5}|\s?[A-Da-d])?)(?=$|[^\p{L}\p{N}:])/u
const CADASTRAL_UNIT_AFTER = /^:\d{1,5}(?=$|[^\p{L}\p{N}:])/u

/** Repair safe surface-level q4 boundary/label errors before overlap merging. */
export function normalizeModelDetection(input: string, detection: Detection): Detection {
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
    const tail = input.slice(normalized.end, normalized.end + 32).match(HOUSE_NUMBER_AFTER)?.[1]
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
    const unit = input.slice(normalized.end, normalized.end + 16).match(CADASTRAL_UNIT_AFTER)?.[0]
    if (unit) {
      const end = normalized.end + unit.length
      normalized = { ...normalized, end, value: input.slice(normalized.start, end) }
    }
  }
  return normalized
}

const POSSESSIVE_HANS_NEXT: ReadonlySet<string> = new Set(
  (
    "bror broder syster sambo fru hustru make maka man partner fästmö fästman son dotter barn " +
    "mamma pappa mor far föräldrar förälder familj släkting släktingar kusin moster faster " +
    "morbror farbror mormor morfar farmor farfar barnbarn svärfar svärmor svåger svägerska " +
    "vän kompis advokat ombud jurist chef kollega kollegor läkare psykolog terapeut kurator " +
    "handläggare kontaktperson förvaltare förmyndare granne hyresvärd arbetsgivare klient kund " +
    "patient lärare rektor bankkonto kontonummer konto telefon telefonnummer mobil mobilnummer " +
    "nummer adress bostad lägenhet hus fastighet bil fordon namn efternamn förnamn personnummer " +
    "samordningsnummer mejl mail e-post epost ärende avtal kontrakt hyresavtal ansökan anmälan " +
    "journal diagnos sjukskrivning intyg inkomst lön skuld skulder försäkring uppgifter svar " +
    "brev meddelande version berättelse påstående krav önskemål behov hälsa tillstånd situation " +
    "arbete jobb skola företag bolag egna eget egen nya ny nytt gamla tidigare nuvarande enda " +
    "första andra senaste närmaste äldsta yngsta"
  ).split(" "),
)

function isSentenceStartPossessiveHans(input: string, detection: Detection): boolean {
  if (detection.label !== "NAMN" || detection.value !== "Hans") return false
  if (
    detection.start !== 0 &&
    !/(?:[.!?…]\s+|\n\s*)$/u.test(input.slice(Math.max(0, detection.start - 16), detection.start))
  ) {
    return false
  }
  const nextWord = input
    .slice(detection.end, detection.end + 32)
    .match(/^[ \t]+([a-zåäö-]+)\b/u)?.[1]
  return nextWord !== undefined && POSSESSIVE_HANS_NEXT.has(nextWord)
}

/** Drop sentence-initial possessive "Hans <noun>" unless a real person named Hans appears. */
export function filterPossessiveHans(input: string, detections: Detection[]): Detection[] {
  let drop: Set<number> | null = null
  for (let i = 0; i < detections.length; i++) {
    const d = detections[i] as Detection
    if (d.label !== "NAMN") continue
    const v = d.value
    const c0 = v.charCodeAt(0)
    if (c0 !== 72 && c0 !== 104) continue
    if (v.length === 4 && (v === "Hans" || v.toLowerCase() === "hans")) {
      if (v === "Hans" && isSentenceStartPossessiveHans(input, d)) {
        if (!drop) drop = new Set()
        drop.add(i)
      } else {
        return detections
      }
    } else if (v.length > 4 && v.charCodeAt(4) === 32 && v.slice(0, 4).toLowerCase() === "hans") {
      return detections
    }
  }
  return drop ? detections.filter((_, i) => !drop.has(i)) : detections
}

const ACCENT_FROM = "áàâãçéèêëíìîïñóòôõúùûüýÿ"
const ACCENT_TO = "aaaaceeeeiiiinoooouuuuyy"
const NON_SWEDISH_LATIN = /[^\x20-\x7eåäö]/

function foldNameKey(value: string): string {
  const lower = value.trim().toLowerCase().replace(/\s+/g, " ")
  if (!NON_SWEDISH_LATIN.test(lower)) return lower
  let out = ""
  for (const ch of lower) {
    const idx = ACCENT_FROM.indexOf(ch)
    out += idx >= 0 ? (ACCENT_TO[idx] as string) : ch
  }
  return out
}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
const isMixedCase = (value: string): boolean =>
  value !== value.toUpperCase() && value !== value.toLowerCase()
const preferCanonicalDisplay = (cur: string, cand: string): string =>
  isMixedCase(cand) && !isMixedCase(cur) ? cand : cur

/** Merge detection spans into sorted disjoint `[start, end]` intervals. */
export function mergeIntervals(detections: readonly Detection[]): Array<[number, number]> {
  if (detections.length === 0) return []
  const sorted = [...detections].sort((a, b) => a.start - b.start || a.end - b.end)
  const merged: Array<[number, number]> = []
  let s = (sorted[0] as Detection).start
  let e = (sorted[0] as Detection).end
  for (let i = 1; i < sorted.length; i++) {
    const d = sorted[i] as Detection
    if (d.start <= e) {
      if (d.end > e) e = d.end
    } else {
      merged.push([s, e])
      s = d.start
      e = d.end
    }
  }
  merged.push([s, e])
  return merged
}

function overlapsIntervals(
  intervals: readonly (readonly [number, number])[],
  start: number,
  end: number,
): boolean {
  let lo = 0
  let hi = intervals.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if ((intervals[mid] as readonly [number, number])[1] <= start) lo = mid + 1
    else hi = mid
  }
  return lo < intervals.length && (intervals[lo] as readonly [number, number])[0] < end
}

/** Propagate exact full-name and `<FirstName> <LastInitial>` aliases within one document. */
export function propagateNameAliases(input: string, existing: Detection[]): Detection[] {
  const seen = new Set<string>()
  const patterns: string[] = []
  const addPattern = (pat: string) => {
    const k = pat.toLowerCase()
    if (!seen.has(k)) {
      seen.add(k)
      patterns.push(pat)
    }
  }

  for (const d of existing) {
    if (d.label !== "NAMN") continue
    const trimmed = d.value.trim()
    if (!/\s/.test(trimmed)) continue
    const words = trimmed.split(/\s+/)
    if (words.length < 2) continue
    const first = words[0] as string
    const last = words[words.length - 1] as string
    addPattern(words.map(escapeRegExp).join("\\s+"))
    if (
      first.length >= 3 &&
      (first.length >= 6 || [...first].length >= 3) &&
      LETTER.test(last[0] ?? "")
    ) {
      addPattern(`${escapeRegExp(first)}\\s+${escapeRegExp(last[0] as string)}`)
    }
  }
  if (patterns.length === 0) return []

  patterns.sort((a, b) => b.length - a.length)
  const added: Detection[] = []
  let occupied = mergeIntervals(existing)

  for (let off = 0; off < patterns.length; off += 64) {
    const re = new RegExp(
      `(?<!\\p{L})(?:${patterns.slice(off, off + 64).join("|")})(?!\\p{L})`,
      "giu",
    )
    const prevCount = added.length
    for (const m of input.matchAll(re)) {
      if (m.index === undefined) continue
      const start = m.index
      const end = start + m[0].length
      if (!overlapsIntervals(occupied, start, end)) {
        added.push({ start, end, value: input.slice(start, end), label: "NAMN" })
      }
    }
    if (added.length > prevCount && off + 64 < patterns.length) {
      occupied = mergeIntervals([...existing, ...added])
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

/** Link unambiguous surface variants of the same person to one stable placeholder. */
export function resolveNameCoreference(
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
      const last = words[words.length - 1] as string
      if (!hasMoreThanOneCodePoint(last)) continue
      const existing = clustersByKey.get(folded)
      if (existing) {
        existing.canonical = preferCanonicalDisplay(existing.canonical, d.value)
      } else {
        const first = words[0] as string
        const hi = first.indexOf("-")
        const head = hi > 0 ? first.slice(0, hi) : ""
        clustersByKey.set(folded, {
          key: folded,
          canonical: d.value,
          first,
          firstHyphenHead:
            head.length >= 3 && (head.length >= 6 || [...head].length >= 3) ? head : null,
          last,
          lastInitial: last[0] ?? "",
        })
      }
    } else if (words.length === 1) {
      const prev = standaloneDisplay.get(folded)
      standaloneDisplay.set(folded, prev ? preferCanonicalDisplay(prev, d.value) : d.value)
    }
  }

  const byFirstInit = new Map<string, NameCluster | null>()
  const bySingleWord = new Map<string, NameCluster | null>()
  const putUnique = (map: Map<string, NameCluster | null>, key: string, c: NameCluster) => {
    const prev = map.get(key)
    if (prev === undefined) map.set(key, c)
    else if (prev !== c) map.set(key, null)
  }
  for (const c of clustersByKey.values()) {
    putUnique(byFirstInit, `${c.first}\0${c.lastInitial}`, c)
    putUnique(bySingleWord, c.first, c)
    putUnique(bySingleWord, c.last, c)
    if (c.firstHyphenHead) {
      putUnique(byFirstInit, `${c.firstHyphenHead}\0${c.lastInitial}`, c)
      putUnique(bySingleWord, c.firstHyphenHead, c)
    }
  }

  const matchUniqueCluster = (folded: string): NameCluster | null => {
    const exact = clustersByKey.get(folded)
    if (exact) return exact
    const sp = folded.indexOf(" ")
    if (sp < 0) return hasMoreThanOneCodePoint(folded) ? (bySingleWord.get(folded) ?? null) : null
    if (folded.indexOf(" ", sp + 1) < 0) {
      const init = folded.slice(sp + 1)
      if (init.length > 0 && !hasMoreThanOneCodePoint(init)) {
        return byFirstInit.get(`${folded.slice(0, sp)}\0${init}`) ?? null
      }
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
    if (
      !cluster &&
      current.value.length >= 3 &&
      (current.value.endsWith("s") || current.value.endsWith("S"))
    ) {
      const foldedStem = foldNameKey(current.value.slice(0, -1))
      const stemCluster = matchUniqueCluster(foldedStem)
      if (stemCluster || standaloneDisplay.has(foldedStem)) {
        const end = current.end - 1
        current = { ...current, end, value: input.slice(current.start, end) }
        folded = foldedStem
        cluster = stemCluster
      }
    }
    adjusted.push(current)
    binding.set(
      `${current.start}:${current.end}:${current.label}`,
      cluster
        ? { key: cluster.key, display: cluster.canonical }
        : { key: folded, display: standaloneDisplay.get(folded) ?? current.value },
    )
  }

  return {
    detections: adjusted,
    canonicalKey: (d) =>
      d.label !== "NAMN"
        ? d.value
        : (binding.get(`${d.start}:${d.end}:${d.label}`)?.key ?? foldNameKey(d.value)),
    canonicalValue: (d) =>
      d.label !== "NAMN"
        ? d.value
        : (binding.get(`${d.start}:${d.end}:${d.label}`)?.display ?? d.value),
  }
}

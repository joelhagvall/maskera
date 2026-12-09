import type { Detection } from "@maskera/core"
import { DIGIT, LETTER, prevCodePoint } from "./constants"

/** Whether a hybrid detection came from the deterministic or model layer. */
export type HybridDetectionSource = "rule" | "model"

/** Built-in hybrid policies. Omit `profile` for the general default. */
export type RedactionProfile = "general" | "clinical"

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

/** Opt-in precision policy for clinical text. Always preserves deterministic rules. */
export const clinicalPrecisionFilter: HybridDetectionFilter = (detection, input, source) => {
  if (source === "rule") return true
  const value = detection.value.trim().toLowerCase()
  if (CLINICAL_NON_PII.has(value)) return false
  if (CLINICAL_MEASUREMENT.test(value)) return false
  if (CLINICAL_IDENTIFIER_LABEL.test(value)) return false
  if (
    MEDICATION_WITH_DOSE.test(detection.value.trim()) &&
    CLINICAL_UNIT_AFTER.test(input.slice(detection.end, detection.end + 24))
  ) {
    return false
  }
  return true
}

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

/** Drop sentence-initial possessive "Hans <noun>" unless a real person named Hans appears. */
export function filterPossessiveHans(input: string, detections: Detection[]): Detection[] {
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

/** Propagate exact full-name and `<FirstName> <LastInitial>` aliases within one document. */
export function propagateNameAliases(input: string, existing: Detection[]): Detection[] {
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
      const lastWord = words[words.length - 1] as string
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

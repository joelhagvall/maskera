import type { PiiLabel, RedactResult } from "maskera"

/** A single surrogate replacement in the masked output, carrying its PII label for UI highlighting. */
export interface SurrogateReplacement {
  start: number
  end: number
  label: PiiLabel
  placeholder: string
  surrogate: string
  original: string
}

export interface SurrogateOptions {
  /** Deterministic session seed for surrogate selection and date offset. */
  seed?: string
  /** Shift modern document dates (>= 2020) by a constant day offset to preserve intervals. Default: true. */
  shiftDates?: boolean
}

export interface SurrogateResult {
  /** Text with placeholders swapped for coherent Swedish surrogates ("Ghost Twins"). */
  text: string
  /** Surrogate value -> original value map (for display in restore key). */
  map: Record<string, string>
  /** Placeholder token -> surrogate value map (lets downstream replies swap tokens to surrogates). */
  tokenToSurrogate: Record<string, string>
  /** Character ranges of every surrogate occurrence in `text`, sorted by `start`. */
  replacements: SurrogateReplacement[]
  /** Constant day shift applied to modern document dates (0 when disabled). */
  dateShiftDays: number
  /** Restore an LLM reply written with Ghost Twins (including shortened names, genitives and shifted dates). */
  restore: (reply: string) => string
}

const MALE_FIRST_NAMES = [
  "Torsten",
  "Henrik",
  "Klas",
  "Gunnar",
  "Börje",
  "Oskar",
  "Håkan",
  "Lennart",
  "Viktor",
  "Staffan",
  "Patrik",
  "Rolf",
  "Bengt",
  "Göran",
  "Arvid",
  "Folke",
  "Nils",
  "Malte",
  "Sixten",
  "Albin",
  "Sven",
  "Ulf",
  "Örjan",
] as const

const FEMALE_FIRST_NAMES = [
  "Astrid",
  "Birgitta",
  "Gunilla",
  "Ingrid",
  "Kerstin",
  "Margareta",
  "Siv",
  "Ulla",
  "Agneta",
  "Barbro",
  "Carina",
  "Ebba",
  "Frida",
  "Hilda",
  "Klara",
  "Linnea",
  "Märta",
  "Nora",
  "Rut",
  "Signe",
  "Tove",
  "Vega",
  "Ylva",
  "Åsa",
] as const

const SURNAMES = [
  "Nyberg",
  "Ekström",
  "Holmberg",
  "Bergqvist",
  "Sandberg",
  "Lundqvist",
  "Sjöberg",
  "Forsberg",
  "Engström",
  "Wallin",
  "Norberg",
  "Hedlund",
  "Björkman",
  "Blomqvist",
  "Dahlström",
  "Eklund",
  "Granström",
  "Hellström",
  "Isaksson",
  "Källström",
  "Ljunggren",
  "Sundström",
  "Viklund",
] as const

const SURROGATE_PLACES = [
  "Provbyn",
  "Fiktivholm",
  "Syntetvik",
  "Exempelstad",
  "Nollpostvik",
  "Provstrand",
] as const

// Synthetic markers satisfy scripts/check-fixture-identifiers.mjs cleanly.
const SURROGATE_STREETS = [
  "Provgatan 14",
  "Fiktivgränd 8",
  "Syntetstigen 5",
  "Exempeldatavägen 22",
  "Provstrandvägen 3",
] as const

const SURROGATE_ORGS = [
  "Provdata Teknik AB",
  "Fiktiv Konsult AB",
  "Syntet Partner AB",
  "Exempeldata Nord AB",
  "Provbyn Hälsa AB",
] as const

// Official PTS reserved drama/fiction phone range (070-174 06 05 .. 070-174 06 99)
const SURROGATE_PHONES = [
  "070-174 06 11",
  "070-174 06 22",
  "070-174 06 33",
  "070-174 06 44",
  "070-174 06 55",
  "070-174 06 66",
] as const

// Official Skatteverket reserved test personnummer (open data)
const SURROGATE_PNRS = [
  "19900101-2385",
  "19850601-2387",
  "19781101-2397",
  "19640823-3234",
  "19991201-2391",
] as const

const FEMALE_FIRST_HINTS = new Set([
  "anna",
  "sara",
  "karin",
  "emma",
  "eva",
  "maria",
  "lisa",
  "elin",
  "sofia",
  "hanna",
  "malin",
  "johanna",
  "ida",
  "julia",
  "jenny",
  "helena",
  "kristina",
  "annika",
  "astrid",
  "linnea",
  "maja",
  "klara",
  "alice",
  "elsa",
  "ebba",
  "agnes",
  "freja",
  "stina",
  "camilla",
  "linda",
  "sofie",
  "liv",
])

const SV_MONTHS = [
  "januari",
  "februari",
  "mars",
  "april",
  "maj",
  "juni",
  "juli",
  "augusti",
  "september",
  "oktober",
  "november",
  "december",
] as const

const TOKEN_RE = /\[([A-ZÅÄÖ][A-ZÅÄÖ0-9_]*)_\d+\]/g

function fnv1a(input: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 0
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function svWordWithOptionalGenitive(phrase: string): RegExp {
  return new RegExp(`(?<![\\p{L}\\p{N}])(${escapeRegExp(phrase)})(s?)(?![\\p{L}\\p{N}])`, "giu")
}

function emailSlug(s: string): string {
  return s
    .toLowerCase()
    .replaceAll("å", "a")
    .replaceAll("ä", "a")
    .replaceAll("ö", "o")
    .replace(/[^a-z0-9]/g, "")
}

function swedishGenitive(base: string, wantsGenitive: boolean): string {
  if (!wantsGenitive) return base
  return /[sxz]$/i.test(base) ? base : `${base}s`
}

function matchSurfaceCase(surface: string, replacement: string): string {
  const letters = surface.replace(/[^\p{L}]/gu, "")
  if (letters.length > 1 && letters === letters.toUpperCase()) return replacement.toUpperCase()
  if (letters.length > 0 && letters === letters.toLowerCase()) return replacement.toLowerCase()
  return replacement
}

function shiftIsoDate(iso: string, deltaDays: number): string {
  const date = new Date(`${iso}T12:00:00Z`)
  if (Number.isNaN(date.getTime())) return iso
  date.setUTCDate(date.getUTCDate() + deltaDays)
  return date.toISOString().slice(0, 10)
}

function shiftSvTextDate(day: number, monthIndex: number, year: number, deltaDays: number): string {
  const date = new Date(Date.UTC(year, monthIndex, day, 12, 0, 0))
  date.setUTCDate(date.getUTCDate() + deltaDays)
  return `${date.getUTCDate()} ${SV_MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()}`
}

function hasOwn(obj: Record<string, string>, key: string): boolean {
  return key in obj
}

function labelFromToken(token: string): PiiLabel {
  const match = token.match(/^\[([A-ZÅÄÖ][A-ZÅÄÖ0-9_]*)_\d+\]$/)
  return (match?.[1] ?? "NAMN") as PiiLabel
}

interface PersonTwin {
  token: string
  realFirst: string
  realSur: string
  twinFirst: string
  twinSur: string
  twinFull: string
  realFull: string
}

/**
 * Transform a Maskera RedactResult (placeholders like `[NAMN_1]`) into
 * morphologically coherent Swedish surrogates ("Ghost Twins"):
 * - Links shared family surnames ("Johan Lindberg" & "Sara Lindberg" -> shared twin surname).
 * - Links emails whose local part references a known person to that twin's synthetic email.
 * - Preserves Swedish genitive `-s`, case, and exact day intervals on modern dates (>= 2020).
 * - Never picks a surrogate already present in the input text.
 */
export function applySurrogates(
  result: RedactResult,
  options: SurrogateOptions = {},
): SurrogateResult {
  const seed = options.seed ?? "maskera-ghost-twins-v1"
  const shiftDates = options.shiftDates !== false
  const baseHash = fnv1a(seed)
  const rawShift = 15 + (baseHash % 76)
  const dateShiftDays = shiftDates ? (((baseHash >>> 8) & 1) === 0 ? rawShift : -rawShift) : 0

  const forbiddenLower = [
    result.text.toLowerCase(),
    ...Object.values(result.map).map((v) => v.toLowerCase()),
  ].join(" ")

  let cursor = (baseHash >>> 16) % 997
  const usedStrings = new Set<string>()

  const pickUnused = (pool: readonly string[], fallbackPrefix: string): string => {
    for (let step = 0; step < pool.length; step++) {
      const candidate = pool[(cursor + step) % pool.length] as string
      const lc = candidate.toLowerCase()
      if (!usedStrings.has(lc) && !forbiddenLower.includes(lc)) {
        usedStrings.add(lc)
        cursor = (cursor + step + 3) % 997
        return candidate
      }
    }
    const fallback = `${fallbackPrefix}${usedStrings.size + 1}`
    usedStrings.add(fallback.toLowerCase())
    return fallback
  }

  const tokenToSurrogate: Record<string, string> = Object.create(null)
  const surrogateToOriginal: Record<string, string> = Object.create(null)
  const surnameMap = new Map<string, string>() // realLowerSur -> twinSur
  const personTwins: PersonTwin[] = []

  // First pass: assign NAMN tokens (full names first so shared family surnames stay linked).
  const entries = Object.entries(result.map)
  const nameEntries = entries
    .filter(([token]) => labelFromToken(token) === "NAMN")
    .sort(([, a], [, b]) => b.split(/\s+/).length - a.split(/\s+/).length)

  for (const [token, original] of nameEntries) {
    const trimmed = original.trim()
    const parts = trimmed.split(/\s+/).filter(Boolean)
    if (parts.length >= 2) {
      const realFirst = parts[0] as string
      const realSur = parts.slice(1).join(" ")
      const surKey = realSur.toLowerCase()
      let twinSur = surnameMap.get(surKey)
      if (!twinSur) {
        twinSur = pickUnused(SURNAMES, "Surrogatsson")
        surnameMap.set(surKey, twinSur)
      }
      const isFemale = FEMALE_FIRST_HINTS.has(realFirst.toLowerCase())
      const twinFirst = pickUnused(isFemale ? FEMALE_FIRST_NAMES : MALE_FIRST_NAMES, "Provnamn")
      const twinFull = matchSurfaceCase(trimmed, `${twinFirst} ${twinSur}`)
      tokenToSurrogate[token] = twinFull
      surrogateToOriginal[twinFull] = original
      personTwins.push({
        token,
        realFirst,
        realSur,
        twinFirst,
        twinSur,
        twinFull,
        realFull: trimmed,
      })
    } else {
      const single = parts[0] ?? trimmed
      const lc = single.toLowerCase()
      const genitiveStem = lc.length >= 3 && lc.endsWith("s") ? lc.slice(0, -1) : null
      // Reuse existing family surname or first name (including Swedish genitive -s, e.g. "Annas" -> "Åsas")!
      const matchingSur = surnameMap.get(lc)
      const matchingSurGen = !matchingSur && genitiveStem ? surnameMap.get(genitiveStem) : undefined
      const matchingFirst = personTwins.find((p) => p.realFirst.toLowerCase() === lc)
      const matchingFirstGen =
        !matchingFirst && genitiveStem
          ? personTwins.find((p) => p.realFirst.toLowerCase() === genitiveStem)
          : undefined
      let twin: string
      if (matchingSur) {
        twin = matchSurfaceCase(trimmed, matchingSur)
      } else if (matchingSurGen) {
        twin = matchSurfaceCase(trimmed, swedishGenitive(matchingSurGen, true))
      } else if (matchingFirst) {
        twin = matchSurfaceCase(trimmed, matchingFirst.twinFirst)
      } else if (matchingFirstGen) {
        twin = matchSurfaceCase(trimmed, swedishGenitive(matchingFirstGen.twinFirst, true))
      } else {
        const isFemale =
          FEMALE_FIRST_HINTS.has(lc) ||
          (genitiveStem !== null && FEMALE_FIRST_HINTS.has(genitiveStem))
        const picked = pickUnused(isFemale ? FEMALE_FIRST_NAMES : MALE_FIRST_NAMES, "Provnamn")
        twin = matchSurfaceCase(trimmed, picked)
        personTwins.push({
          token,
          realFirst: single,
          realSur: "",
          twinFirst: picked,
          twinSur: "",
          twinFull: twin,
          realFull: trimmed,
        })
      }
      tokenToSurrogate[token] = twin
      surrogateToOriginal[twin] = original
    }
  }

  // Second pass: all other PII labels (linking EPOST to matching PersonTwin when possible).
  let emailCounter = 0
  for (const [token, original] of entries) {
    if (hasOwn(tokenToSurrogate, token)) continue
    const label = labelFromToken(token)
    let surrogate: string

    if (label === "EPOST") {
      const localPart = (original.split("@")[0] ?? "").toLowerCase()
      const linked = personTwins.find((p) => {
        const fSlug = emailSlug(p.realFirst)
        const sSlug = emailSlug(p.realSur)
        return (
          (fSlug.length >= 3 &&
            sSlug.length >= 3 &&
            localPart.includes(fSlug) &&
            localPart.includes(sSlug)) ||
          (sSlug.length >= 4 && localPart.includes(sSlug)) ||
          (fSlug.length >= 4 && localPart === fSlug)
        )
      })
      if (linked) {
        const base = linked.twinSur
          ? `${emailSlug(linked.twinFirst)}.${emailSlug(linked.twinSur)}`
          : emailSlug(linked.twinFirst)
        surrogate = `${base}@surrogat.example`
      } else {
        emailCounter += 1
        surrogate = `kontakt${emailCounter}@surrogat.example`
      }
    } else if (label === "PLATS") {
      surrogate = pickUnused(SURROGATE_PLACES, "Provort")
    } else if (label === "ADRESS") {
      surrogate = pickUnused(SURROGATE_STREETS, "Provgatan ")
    } else if (label === "ORGANISATION") {
      surrogate = pickUnused(SURROGATE_ORGS, "Provbolag AB ")
    } else if (label === "TELEFON") {
      surrogate = pickUnused(SURROGATE_PHONES, token)
    } else if (label === "PERSONNUMMER") {
      surrogate = pickUnused(SURROGATE_PNRS, token)
    } else if (label === "POSTNUMMER") {
      surrogate = "123 45"
    } else if (label === "BANKGIRO") {
      surrogate = "991-2346"
    } else if (label === "IBAN") {
      surrogate = "SE4280000890119146168423"
    } else if (label === "KORTNUMMER") {
      surrogate = "4242 4242 4242 4242"
    } else {
      // Fallback: keep stable placeholder for uncommon structured IDs.
      surrogate = token
    }

    // Ensure distinct surrogate keys in restore map when multiple values map to same reserved constant.
    if (
      surrogate !== token &&
      hasOwn(surrogateToOriginal, surrogate) &&
      surrogateToOriginal[surrogate] !== original
    ) {
      surrogate = token
    }
    tokenToSurrogate[token] = surrogate
    surrogateToOriginal[surrogate] = original
  }

  // Build text + exact character ranges for every surrogate occurrence.
  const replacements: SurrogateReplacement[] = []
  let out = ""
  let last = 0
  for (const match of result.text.matchAll(TOKEN_RE)) {
    const token = match[0]
    const idx = match.index ?? 0
    if (!hasOwn(tokenToSurrogate, token)) continue
    out += result.text.slice(last, idx)
    const start = out.length
    const surrogate = tokenToSurrogate[token] as string
    const original = result.map[token] ?? token
    out += surrogate
    replacements.push({
      start,
      end: out.length,
      label: labelFromToken(token),
      placeholder: token,
      surrogate,
      original,
    })
    last = idx + token.length
  }
  out += result.text.slice(last)

  // Optional constant-offset date shifting for modern document dates (2020-2029)
  // so relative intervals (e.g. 14 days between visits) stay exact while calendar dates hide.
  const dateReverse = new Map<string, string>()
  if (dateShiftDays !== 0) {
    const shiftSpanText = (
      source: string,
      re: RegExp,
      computeShift: (match: RegExpExecArray) => string,
    ): string => {
      let next = ""
      let cursorPos = 0
      re.lastIndex = 0
      let m = re.exec(source)
      while (m) {
        const start = m.index
        const end = start + m[0].length
        // Never touch text inside an existing surrogate replacement!
        const insideSurrogate = replacements.some((r) => start < r.end && r.start < end)
        if (!insideSurrogate) {
          const shifted = computeShift(m)
          const deltaLen = shifted.length - m[0].length
          next += source.slice(cursorPos, start) + shifted
          dateReverse.set(shifted.toLowerCase(), m[0])
          if (deltaLen !== 0) {
            for (const r of replacements) {
              if (r.start >= end) {
                r.start += deltaLen
                r.end += deltaLen
              }
            }
          }
          cursorPos = end
        }
        m = re.exec(source)
      }
      next += source.slice(cursorPos)
      return next
    }

    out = shiftSpanText(out, /\b(202\d-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]))\b/g, (m) =>
      shiftIsoDate(m[1] as string, dateShiftDays),
    )

    const svDateRe = new RegExp(
      `(?<![\\p{L}\\p{N}])([1-9]|[12]\\d|3[01])\\s+(${SV_MONTHS.join("|")})\\s+(202\\d)(?![\\p{L}\\p{N}])`,
      "giu",
    )
    out = shiftSpanText(out, svDateRe, (m) => {
      const mIdx = SV_MONTHS.indexOf((m[2] as string).toLowerCase() as (typeof SV_MONTHS)[number])
      return shiftSvTextDate(Number(m[1]), mIdx, Number(m[3]), dateShiftDays)
    })
  }

  const restoreReply = (reply: string): string => {
    let restored = reply

    // 1. Restore any literal placeholders that might still appear.
    restored = result.restore(restored)

    // 2. Restore longest non-person surrogates first (emails, orgs, addresses, places, phones, IDs).
    const nonPersonEntries = Object.entries(tokenToSurrogate)
      .filter(([token, sur]) => labelFromToken(token) !== "NAMN" && sur !== token)
      .sort(([, a], [, b]) => b.length - a.length)

    for (const [token, sur] of nonPersonEntries) {
      const original = result.map[token]
      if (!original) continue
      restored = restored.replaceAll(sur, original)
    }

    // 3. Restore full person twin names & initials (preserving Swedish genitive -s and case).
    for (const p of personTwins) {
      if (p.twinSur) {
        const fullTwin = `${p.twinFirst} ${p.twinSur}`
        restored = restored.replace(
          svWordWithOptionalGenitive(fullTwin),
          (_m, surface: string, gen: string) =>
            matchSurfaceCase(surface, `${p.realFirst} ${swedishGenitive(p.realSur, Boolean(gen))}`),
        )
        const initRe = new RegExp(
          `(?<![\\p{L}\\p{N}])(${escapeRegExp(p.twinFirst[0] ?? "")}\\.\\s+${escapeRegExp(p.twinSur)})(s?)(?![\\p{L}\\p{N}])`,
          "giu",
        )
        restored = restored.replace(initRe, (_m, surface: string, gen: string) =>
          matchSurfaceCase(
            surface,
            `${p.realFirst[0] ?? ""}. ${swedishGenitive(p.realSur, Boolean(gen))}`,
          ),
        )
      }
    }

    // 4. Restore shortened standalone twin first names (e.g. LLM wrote "Torsten" instead of "Torsten Nyberg").
    for (const p of personTwins) {
      if (!p.twinFirst) continue
      restored = restored.replace(
        svWordWithOptionalGenitive(p.twinFirst),
        (_m, surface: string, gen: string) =>
          matchSurfaceCase(surface, swedishGenitive(p.realFirst, Boolean(gen))),
      )
    }

    // 5. Restore standalone twin surnames (works cleanly across shared family surnames!).
    for (const [realSurLc, twinSur] of surnameMap.entries()) {
      const sample = personTwins.find((p) => p.realSur.toLowerCase() === realSurLc)
      if (!sample) continue
      restored = restored.replace(
        svWordWithOptionalGenitive(twinSur),
        (_m, surface: string, gen: string) =>
          matchSurfaceCase(surface, swedishGenitive(sample.realSur, Boolean(gen))),
      )
    }

    // 6. Reverse constant-offset dates (both echoed and newly computed dates in the reply!).
    if (dateShiftDays !== 0 && dateReverse.size > 0) {
      restored = restored.replace(
        /\b(202\d-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]))\b/g,
        (iso) => dateReverse.get(iso.toLowerCase()) ?? shiftIsoDate(iso, -dateShiftDays),
      )
      const svDateRe = new RegExp(
        `(?<![\\p{L}\\p{N}])([1-9]|[12]\\d|3[01])\\s+(${SV_MONTHS.join("|")})\\s+(202\\d)(?![\\p{L}\\p{N}])`,
        "giu",
      )
      restored = restored.replace(svDateRe, (full, dStr: string, mStr: string, yStr: string) => {
        const cached = dateReverse.get(full.toLowerCase())
        if (cached) return cached
        const mIdx = SV_MONTHS.indexOf(mStr.toLowerCase() as (typeof SV_MONTHS)[number])
        return shiftSvTextDate(Number(dStr), mIdx, Number(yStr), -dateShiftDays)
      })
    }

    return restored
  }

  return {
    text: out,
    map: surrogateToOriginal,
    tokenToSurrogate,
    replacements,
    dateShiftDays,
    restore: restoreReply,
  }
}

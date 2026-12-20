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

const SV_MONTH_INDEX = new Map<string, number>(SV_MONTHS.map((m, idx) => [m, idx]))
const ISO_DATE_RE = /\b(202\d-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]))\b/g
const SV_DATE_RE = new RegExp(
  `(?<![\\p{L}\\p{N}])([1-9]|[12]\\d|3[01])\\s+(${SV_MONTHS.join("|")})\\s+(202\\d)(?![\\p{L}\\p{N}])`,
  "giu",
)
const WORD_CHAR_RE = /[\p{L}\p{N}]/u
const WORD_TOKEN_SCAN_RE = /[\p{L}\p{N}]+/gu
const CANDIDATE_WORD_RE_CACHE = new Map<string, RegExp>()
const CANDIDATE_SUBSTR_RE_CACHE = new Map<string, RegExp>()

function isWordCharAt(str: string, index: number): boolean {
  const c = str.charCodeAt(index)
  if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57)) return true
  if (c < 128) return false
  return WORD_CHAR_RE.test(str[index] ?? "")
}

function containsWholeWordOrGenitive(hay: string, lc: string): boolean {
  let re = CANDIDATE_WORD_RE_CACHE.get(lc)
  if (!re) {
    re = new RegExp(`${escapeRegExp(lc)}s?`, "gi")
    CANDIDATE_WORD_RE_CACHE.set(lc, re)
  }
  re.lastIndex = 0
  for (let m = re.exec(hay); m !== null; m = re.exec(hay)) {
    const start = m.index
    const end = start + m[0].length
    if (
      (start === 0 || !isWordCharAt(hay, start - 1)) &&
      (end === hay.length || !isWordCharAt(hay, end))
    ) {
      return true
    }
  }
  return false
}

function containsSubstringCi(hay: string, lc: string): boolean {
  let re = CANDIDATE_SUBSTR_RE_CACHE.get(lc)
  if (!re) {
    re = new RegExp(escapeRegExp(lc), "i")
    CANDIDATE_SUBSTR_RE_CACHE.set(lc, re)
  }
  return re.test(hay)
}

interface NonPersonTrieNode {
  next: Map<number, NonPersonTrieNode>
  value?: string
}

interface CompiledNonPersonTrie {
  root: NonPersonTrieNode
  firstAscii: Uint8Array
  hasNonAsciiFirst: boolean
}

function buildNonPersonTrie(map: Map<string, string>): CompiledNonPersonTrie {
  const root: NonPersonTrieNode = { next: new Map() }
  const firstAscii = new Uint8Array(128)
  let hasNonAsciiFirst = false
  for (const [sur, original] of map) {
    if (!sur) continue
    const c0 = sur.charCodeAt(0)
    if (c0 < 128) firstAscii[c0] = 1
    else hasNonAsciiFirst = true
    let node = root
    for (let i = 0; i < sur.length; i++) {
      const code = sur.charCodeAt(i)
      let child = node.next.get(code)
      if (!child) {
        child = { next: new Map() }
        node.next.set(code, child)
      }
      node = child
    }
    node.value = original
  }
  return { root, firstAscii, hasNonAsciiFirst }
}

function replaceWithNonPersonTrie(text: string, trie: CompiledNonPersonTrie): string {
  const len = text.length
  if (len === 0) return text
  const { root, firstAscii, hasNonAsciiFirst } = trie
  let out = ""
  let lastEmit = 0
  let i = 0
  while (i < len) {
    const c = text.charCodeAt(i)
    if (c < 128 ? firstAscii[c] === 0 : !hasNonAsciiFirst) {
      i += 1
      continue
    }
    let node: NonPersonTrieNode | undefined = root.next.get(c)
    if (!node) {
      i += 1
      continue
    }
    let j = i + 1
    let matchEnd = -1
    let matchVal: string | undefined
    if (node.value !== undefined) {
      matchEnd = j
      matchVal = node.value
    }
    while (j < len) {
      node = node.next.get(text.charCodeAt(j))
      if (!node) break
      j += 1
      if (node.value !== undefined) {
        matchEnd = j
        matchVal = node.value
      }
    }
    if (matchVal !== undefined) {
      if (i > lastEmit) out += text.slice(lastEmit, i)
      out += matchVal
      lastEmit = matchEnd
      i = matchEnd
    } else {
      i += 1
    }
  }
  if (lastEmit === 0) return text
  if (lastEmit < len) out += text.slice(lastEmit)
  return out
}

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
  realFirstSlug: string
  realSurSlug: string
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

  const entries = Object.entries(result.map)
  if (entries.length === 0 && dateShiftDays === 0) {
    return {
      text: result.text,
      map: Object.create(null),
      tokenToSurrogate: Object.create(null),
      replacements: [],
      dateShiftDays: 0,
      restore: (reply: string) => result.restore(reply),
    }
  }

  const mapValues = Object.values(result.map)
  const forbiddenResultCache = new Map<string, boolean>()

  const isForbidden = (lc: string, singleWord: boolean): boolean => {
    const cacheKey = singleWord ? `w:${lc}` : `s:${lc}`
    const cached = forbiddenResultCache.get(cacheKey)
    if (cached !== undefined) return cached
    let hit = false
    if (singleWord) {
      if (containsWholeWordOrGenitive(result.text, lc)) {
        hit = true
      } else {
        for (let i = 0; i < mapValues.length; i++) {
          if (containsWholeWordOrGenitive(mapValues[i] as string, lc)) {
            hit = true
            break
          }
        }
      }
    } else {
      if (containsSubstringCi(result.text, lc)) {
        hit = true
      } else {
        for (let i = 0; i < mapValues.length; i++) {
          if (containsSubstringCi(mapValues[i] as string, lc)) {
            hit = true
            break
          }
        }
      }
    }
    forbiddenResultCache.set(cacheKey, hit)
    return hit
  }

  let cursor = (baseHash >>> 16) % 997
  const usedStrings = new Set<string>()

  const pickUnused = (
    pool: readonly string[],
    fallbackPrefix: string,
    singleWord = false,
  ): string => {
    for (let step = 0; step < pool.length; step++) {
      const candidate = pool[(cursor + step) % pool.length] as string
      const lc = candidate.toLowerCase()
      if (!usedStrings.has(lc) && !isForbidden(lc, singleWord)) {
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
  const surnameRealMap = new Map<string, string>() // realLowerSur -> realSur
  const firstNameMap = new Map<string, PersonTwin>() // realLowerFirst -> first matching PersonTwin
  const personTwins: PersonTwin[] = []
  const byPairSlug = new Map<string, { idx: number; twin: PersonTwin }>()
  const bySurSlug = new Map<string, { idx: number; twin: PersonTwin }>()
  const byFirstSlug = new Map<string, { idx: number; twin: PersonTwin }>()
  const indexPersonTwin = (twinObj: PersonTwin) => {
    const idx = personTwins.length
    personTwins.push(twinObj)
    const fSlug = twinObj.realFirstSlug
    const sSlug = twinObj.realSurSlug
    if (fSlug.length >= 3 && sSlug.length >= 3) {
      const pk = `${fSlug}\0${sSlug}`
      if (!byPairSlug.has(pk)) byPairSlug.set(pk, { idx, twin: twinObj })
    }
    if (sSlug.length >= 4 && !bySurSlug.has(sSlug)) {
      bySurSlug.set(sSlug, { idx, twin: twinObj })
    }
    if (fSlug.length >= 4 && !byFirstSlug.has(fSlug)) {
      byFirstSlug.set(fSlug, { idx, twin: twinObj })
    }
  }

  // First pass: assign NAMN tokens (full names first so shared family surnames stay linked).
  const nameItems: Array<{ token: string; original: string; trimmed: string; parts: string[] }> = []
  for (let i = 0; i < entries.length; i++) {
    const [token, original] = entries[i] as [string, string]
    if (labelFromToken(token) !== "NAMN") continue
    const trimmed = original.trim()
    const parts = trimmed.split(/\s+/).filter(Boolean)
    nameItems.push({ token, original, trimmed, parts })
  }
  nameItems.sort((a, b) => b.parts.length - a.parts.length)

  for (const { token, original, trimmed, parts } of nameItems) {
    if (parts.length >= 2) {
      const realFirst = parts[0] as string
      const realSur = parts.slice(1).join(" ")
      const surKey = realSur.toLowerCase()
      let twinSur = surnameMap.get(surKey)
      if (!twinSur) {
        twinSur = pickUnused(SURNAMES, "Surrogatsson", true)
        surnameMap.set(surKey, twinSur)
        surnameRealMap.set(surKey, realSur)
      }
      const firstKey = realFirst.toLowerCase()
      const isFemale = FEMALE_FIRST_HINTS.has(firstKey)
      const twinFirst = pickUnused(
        isFemale ? FEMALE_FIRST_NAMES : MALE_FIRST_NAMES,
        "Provnamn",
        true,
      )
      const twinFull = matchSurfaceCase(trimmed, `${twinFirst} ${twinSur}`)
      tokenToSurrogate[token] = twinFull
      surrogateToOriginal[twinFull] = original
      const twinObj: PersonTwin = {
        token,
        realFirst,
        realSur,
        realFirstSlug: emailSlug(realFirst),
        realSurSlug: emailSlug(realSur),
        twinFirst,
        twinSur,
        twinFull,
        realFull: trimmed,
      }
      indexPersonTwin(twinObj)
      if (!firstNameMap.has(firstKey)) firstNameMap.set(firstKey, twinObj)
    } else {
      const single = parts[0] ?? trimmed
      const lc = single.toLowerCase()
      const genitiveStem = lc.length >= 3 && lc.endsWith("s") ? lc.slice(0, -1) : null
      // Reuse existing family surname or first name (including Swedish genitive -s, e.g. "Annas" -> "Åsas")!
      const matchingSur = surnameMap.get(lc)
      const matchingSurGen = !matchingSur && genitiveStem ? surnameMap.get(genitiveStem) : undefined
      const matchingFirst = firstNameMap.get(lc)
      const matchingFirstGen =
        !matchingFirst && genitiveStem ? firstNameMap.get(genitiveStem) : undefined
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
        const picked = pickUnused(
          isFemale ? FEMALE_FIRST_NAMES : MALE_FIRST_NAMES,
          "Provnamn",
          true,
        )
        twin = matchSurfaceCase(trimmed, picked)
        const twinObj: PersonTwin = {
          token,
          realFirst: single,
          realSur: "",
          realFirstSlug: emailSlug(single),
          realSurSlug: "",
          twinFirst: picked,
          twinSur: "",
          twinFull: twin,
          realFull: trimmed,
        }
        indexPersonTwin(twinObj)
        if (!firstNameMap.has(lc)) firstNameMap.set(lc, twinObj)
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
      let linked: PersonTwin | undefined
      if (personTwins.length <= 16) {
        linked = personTwins.find((p) => {
          const fSlug = p.realFirstSlug
          const sSlug = p.realSurSlug
          return (
            (fSlug.length >= 3 &&
              sSlug.length >= 3 &&
              localPart.includes(fSlug) &&
              localPart.includes(sSlug)) ||
            (sSlug.length >= 4 && localPart.includes(sSlug)) ||
            (fSlug.length >= 4 && localPart === fSlug)
          )
        })
      } else {
        const tokens = localPart.split(/[^a-z0-9]+/).filter(Boolean)
        let bestIdx = Number.POSITIVE_INFINITY
        let bestTwin: PersonTwin | undefined
        const consider = (hit: { idx: number; twin: PersonTwin } | undefined) => {
          if (hit && hit.idx < bestIdx) {
            bestIdx = hit.idx
            bestTwin = hit.twin
          }
        }
        consider(byFirstSlug.get(localPart))
        for (let ti = 0; ti < tokens.length; ti++) {
          const tok = tokens[ti] as string
          if (tok.length >= 4) consider(bySurSlug.get(tok))
          if (tok.length >= 3) {
            for (let tj = 0; tj < tokens.length; tj++) {
              if (ti === tj) continue
              const tok2 = tokens[tj] as string
              if (tok2.length >= 3) consider(byPairSlug.get(`${tok}\0${tok2}`))
            }
          }
        }
        linked = bestTwin
        if (!linked && tokens.length === 1 && localPart.length >= 4) {
          linked = personTwins.find((p) => {
            const fSlug = p.realFirstSlug
            const sSlug = p.realSurSlug
            return (
              (fSlug.length >= 3 &&
                sSlug.length >= 3 &&
                localPart.includes(fSlug) &&
                localPart.includes(sSlug)) ||
              (sSlug.length >= 4 && localPart.includes(sSlug))
            )
          })
        }
      }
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
      surrogate = pickUnused(SURROGATE_PLACES, "Provort", true)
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
  TOKEN_RE.lastIndex = 0
  for (let match = TOKEN_RE.exec(result.text); match !== null; match = TOKEN_RE.exec(result.text)) {
    const token = match[0]
    const idx = match.index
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
      let rIdx = 0
      let cumulativeDelta = 0
      re.lastIndex = 0
      let m = re.exec(source)
      while (m) {
        const start = m.index
        const end = start + m[0].length
        // Advance two-pointer replacement cursor in O(R + D) total time.
        while (
          rIdx < replacements.length &&
          (replacements[rIdx] as SurrogateReplacement).end <= start
        ) {
          const rep = replacements[rIdx] as SurrogateReplacement
          if (cumulativeDelta !== 0) {
            rep.start += cumulativeDelta
            rep.end += cumulativeDelta
          }
          rIdx += 1
        }
        // Never touch text inside an existing surrogate replacement.
        const insideSurrogate =
          rIdx < replacements.length && (replacements[rIdx] as SurrogateReplacement).start < end
        if (!insideSurrogate) {
          const shifted = computeShift(m)
          next += source.slice(cursorPos, start) + shifted
          dateReverse.set(shifted.toLowerCase(), m[0])
          cumulativeDelta += shifted.length - m[0].length
          cursorPos = end
        }
        m = re.exec(source)
      }
      if (cumulativeDelta !== 0) {
        while (rIdx < replacements.length) {
          const rep = replacements[rIdx] as SurrogateReplacement
          rep.start += cumulativeDelta
          rep.end += cumulativeDelta
          rIdx += 1
        }
      }
      if (cursorPos === 0) return source
      next += source.slice(cursorPos)
      return next
    }

    out = shiftSpanText(out, ISO_DATE_RE, (m) => shiftIsoDate(m[1] as string, dateShiftDays))
    out = shiftSpanText(out, SV_DATE_RE, (m) => {
      const mIdx = SV_MONTH_INDEX.get((m[2] as string).toLowerCase()) ?? 0
      return shiftSvTextDate(Number(m[1]), mIdx, Number(m[3]), dateShiftDays)
    })
  }

  // Lazily compiled O(N) prefix trie (non-person) + word-token Map scanner (persons)
  // for restoreReply(), eliminating giant alternation regex compilation and backtracking.
  type PersonRestoreHandler = (surface: string, gen: string) => string
  interface CompiledRestoreMatchers {
    nonPersonTrie: CompiledNonPersonTrie | null
    hasPersons: boolean
    fullFirstSet: Set<string>
    initFirstSet: Set<string>
    fullHandlers: Map<string, PersonRestoreHandler>
    initHandlers: Map<string, PersonRestoreHandler>
    singleHandlers: Map<string, PersonRestoreHandler>
  }
  let compiledMatchers: CompiledRestoreMatchers | null = null

  const getRestoreMatchers = (): CompiledRestoreMatchers => {
    if (compiledMatchers) return compiledMatchers

    const nonPersonMap = new Map<string, string>()
    const nonPersonEntries = Object.entries(tokenToSurrogate)
      .filter(([token, sur]) => labelFromToken(token) !== "NAMN" && sur !== token)
      .sort(([, a], [, b]) => b.length - a.length)

    for (const [token, sur] of nonPersonEntries) {
      const original = result.map[token]
      if (!original || nonPersonMap.has(sur)) continue
      nonPersonMap.set(sur, original)
    }
    const nonPersonTrie = nonPersonMap.size > 0 ? buildNonPersonTrie(nonPersonMap) : null

    const fullFirstSet = new Set<string>()
    const initFirstSet = new Set<string>()
    const fullHandlers = new Map<string, PersonRestoreHandler>()
    const initHandlers = new Map<string, PersonRestoreHandler>()
    const singleHandlers = new Map<string, PersonRestoreHandler>()

    for (const p of personTwins) {
      if (p.twinSur) {
        const firstLc = p.twinFirst.toLowerCase()
        const surLc = p.twinSur.toLowerCase()
        const fullKey = `${firstLc} ${surLc}`
        if (!fullHandlers.has(fullKey)) {
          fullFirstSet.add(firstLc)
          fullHandlers.set(fullKey, (surface, gen) =>
            matchSurfaceCase(surface, `${p.realFirst} ${swedishGenitive(p.realSur, Boolean(gen))}`),
          )
        }
        const twinInitial = p.twinFirst[0] ?? ""
        if (twinInitial) {
          const initLc = twinInitial.toLowerCase()
          const initKey = `${initLc} ${surLc}`
          if (!initHandlers.has(initKey)) {
            initFirstSet.add(initLc)
            initHandlers.set(initKey, (surface, gen) =>
              matchSurfaceCase(
                surface,
                `${p.realFirst[0] ?? ""}. ${swedishGenitive(p.realSur, Boolean(gen))}`,
              ),
            )
          }
        }
      }
    }

    for (const p of personTwins) {
      if (!p.twinFirst) continue
      const key = p.twinFirst.toLowerCase()
      if (!singleHandlers.has(key)) {
        singleHandlers.set(key, (surface, gen) =>
          matchSurfaceCase(surface, swedishGenitive(p.realFirst, Boolean(gen))),
        )
      }
    }

    for (const [realSurLc, twinSur] of surnameMap.entries()) {
      const realSur = surnameRealMap.get(realSurLc)
      if (!realSur) continue
      const key = twinSur.toLowerCase()
      if (!singleHandlers.has(key)) {
        singleHandlers.set(key, (surface, gen) =>
          matchSurfaceCase(surface, swedishGenitive(realSur, Boolean(gen))),
        )
      }
    }

    const hasPersons = fullHandlers.size > 0 || initHandlers.size > 0 || singleHandlers.size > 0
    compiledMatchers = {
      nonPersonTrie,
      hasPersons,
      fullFirstSet,
      initFirstSet,
      fullHandlers,
      initHandlers,
      singleHandlers,
    }
    return compiledMatchers
  }

  const restorePersonsLinear = (text: string, matchers: CompiledRestoreMatchers): string => {
    const { fullFirstSet, initFirstSet, fullHandlers, initHandlers, singleHandlers } = matchers
    const len = text.length
    WORD_TOKEN_SCAN_RE.lastIndex = 0
    let out = ""
    let lastEmit = 0

    const readNextWordAt = (startPos: number): { end: number; raw: string } | null => {
      if (startPos >= len || !isWordCharAt(text, startPos)) return null
      let end = startPos + 1
      while (end < len && isWordCharAt(text, end)) end += 1
      return { end, raw: text.slice(startPos, end) }
    }

    const matchWordWithGenitive = (
      map: Map<string, PersonRestoreHandler>,
      prefix: string,
      wRaw: string,
    ): { handler: PersonRestoreHandler; gen: string } | null => {
      const wLc = wRaw.toLowerCase()
      const exact = map.get(prefix ? `${prefix} ${wLc}` : wLc)
      if (exact) return { handler: exact, gen: "" }
      if (wLc.length > 1 && wLc.endsWith("s")) {
        const stem = wLc.slice(0, -1)
        const genHandler = map.get(prefix ? `${prefix} ${stem}` : stem)
        if (genHandler) return { handler: genHandler, gen: wRaw.slice(-1) }
      }
      return null
    }

    for (let m = WORD_TOKEN_SCAN_RE.exec(text); m !== null; m = WORD_TOKEN_SCAN_RE.exec(text)) {
      const s1 = m.index
      const w1 = m[0]
      const e1 = s1 + w1.length
      const lo1 = w1.toLowerCase()

      // 1) Full name: "<First> <Surname>[s]"
      if (fullFirstSet.has(lo1) && e1 < len && text.charCodeAt(e1) === 32) {
        const w2 = readNextWordAt(e1 + 1)
        if (w2) {
          const hit = matchWordWithGenitive(fullHandlers, lo1, w2.raw)
          if (hit) {
            const surfaceEnd = hit.gen ? w2.end - 1 : w2.end
            if (s1 > lastEmit) out += text.slice(lastEmit, s1)
            out += hit.handler(text.slice(s1, surfaceEnd), hit.gen)
            lastEmit = w2.end
            WORD_TOKEN_SCAN_RE.lastIndex = w2.end
            continue
          }
        }
      }

      // 2) Initial + surname: "<Initial>.<ws+><Surname>[s]"
      if (w1.length === 1 && initFirstSet.has(lo1) && e1 < len && text.charCodeAt(e1) === 46) {
        let wsPos = e1 + 1
        while (wsPos < len) {
          const ch = text.charCodeAt(wsPos)
          if (ch === 32 || (ch >= 9 && ch <= 13) || ch === 160) wsPos += 1
          else break
        }
        if (wsPos > e1 + 1) {
          const w2 = readNextWordAt(wsPos)
          if (w2) {
            const hit = matchWordWithGenitive(initHandlers, lo1, w2.raw)
            if (hit) {
              const surfaceEnd = hit.gen ? w2.end - 1 : w2.end
              if (s1 > lastEmit) out += text.slice(lastEmit, s1)
              out += hit.handler(text.slice(s1, surfaceEnd), hit.gen)
              lastEmit = w2.end
              WORD_TOKEN_SCAN_RE.lastIndex = w2.end
              continue
            }
          }
        }
      }

      // 3) Standalone first name or surname (+ optional genitive -s)
      const hit = matchWordWithGenitive(singleHandlers, "", w1)
      if (hit) {
        const surface = hit.gen ? w1.slice(0, -1) : w1
        if (s1 > lastEmit) out += text.slice(lastEmit, s1)
        out += hit.handler(surface, hit.gen)
        lastEmit = e1
      }
    }

    if (lastEmit === 0) return text
    if (lastEmit < len) out += text.slice(lastEmit)
    return out
  }

  const restoreReply = (reply: string): string => {
    // 1. Restore any literal placeholders that might still appear.
    let restored = result.restore(reply)
    const matchers = getRestoreMatchers()

    // 2. Restore all non-person surrogates in one longest-first trie pass.
    if (matchers.nonPersonTrie) {
      restored = replaceWithNonPersonTrie(restored, matchers.nonPersonTrie)
    }

    // 3. Restore person twin full names, initials, first names, and surnames in O(N).
    if (matchers.hasPersons) {
      restored = restorePersonsLinear(restored, matchers)
    }

    // 4. Reverse constant-offset dates (both echoed and newly computed dates in the reply).
    if (dateShiftDays !== 0 && dateReverse.size > 0) {
      ISO_DATE_RE.lastIndex = 0
      restored = restored.replace(
        ISO_DATE_RE,
        (iso) => dateReverse.get(iso.toLowerCase()) ?? shiftIsoDate(iso, -dateShiftDays),
      )
      SV_DATE_RE.lastIndex = 0
      restored = restored.replace(SV_DATE_RE, (full, dStr: string, mStr: string, yStr: string) => {
        const cached = dateReverse.get(full.toLowerCase())
        if (cached) return cached
        const mIdx = SV_MONTH_INDEX.get(mStr.toLowerCase()) ?? 0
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

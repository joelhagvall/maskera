import type { Detection, Detector, PiiLabel } from "../types"
import {
  isBirthDate,
  isOrganisationsnummer,
  isPersonnummerShape,
  isSamordningsnummerShape,
  luhnValid,
} from "../validators"

type RawMatch = Omit<Detection, "label">

const HAS_DIGIT = /\d/
const HAS_KONTO = /konto/i
const HAS_JOURNAL = /journal/i
const HAS_FOD = /föd|f\./i
const HAS_FASTIGHET = /fastighet/i
const HAS_LGH = /lgh|lägenhet/i
const HAS_SE_DIGIT = /se\d/i
const HAS_URL_HINT = /:\/\/|www\./i
const HAS_DASH_DIGIT = /-\s*\d|\d\s*-/
const HAS_DOT_DIGIT = /\d\.\d/

function hasCaptureGroup(s: string): boolean {
  for (let i = 0, cls = false; i < s.length; i++) {
    const c = s[i]
    if (c === "\\") i++
    else if (c === "[") cls = true
    else if (c === "]") cls = false
    else if (
      !cls &&
      c === "(" &&
      (s[i + 1] !== "?" || (s[i + 2] === "<" && s[i + 3] !== "=" && s[i + 3] !== "!"))
    )
      return true
  }
  return false
}

function makeRegexDetector(
  label: PiiLabel,
  regex: RegExp,
  validate?: (value: string) => boolean,
  prefilter?: RegExp,
  needDigit?: boolean,
): Detector {
  if (!regex.global) throw new Error(`Detector "${label}" requires a global ("g") regex`)
  const hasCaps = hasCaptureGroup(regex.source)
  let hasIndices = regex.flags.includes("d")
  let scanner: RegExp
  if (hasCaps && !hasIndices) {
    try {
      scanner = new RegExp(regex.source, `${regex.flags}d`)
      hasIndices = true
    } catch {
      scanner = new RegExp(regex.source, regex.flags)
    }
  } else {
    scanner = new RegExp(regex.source, regex.flags)
  }
  return {
    label,
    detect(input: string): RawMatch[] {
      if ((needDigit && !HAS_DIGIT.test(input)) || (prefilter && !prefilter.test(input))) return []
      const out: RawMatch[] = []
      scanner.lastIndex = 0
      for (let m = scanner.exec(input); m !== null; m = scanner.exec(input)) {
        if (!m[0]) {
          scanner.lastIndex = m.index + 1
          continue
        }
        let group = 0
        if (hasCaps) {
          for (let i = 1; i < m.length; i++) {
            if (m[i] !== undefined) {
              group = i
              break
            }
          }
        }
        const value = m[group] as string
        if (!value) continue
        let start = m.index
        if (group !== 0) {
          const span = hasIndices ? (m as MatchWithIndices).indices?.[group] : undefined
          if (span) {
            start = span[0]
          } else {
            const first = m[0].indexOf(value)
            if (first !== m[0].lastIndexOf(value)) {
              throw new Error(
                `maskera: detector "${label}" matched a value that occurs more than once inside ` +
                  'its own match, and this engine lacks regex match indices (the "d" flag, ' +
                  "Chrome 90 / Safari 15 / Node 16) to tell which occurrence is the value. " +
                  "Upgrade the runtime, or rewrite the pattern so the captured value appears " +
                  "only once per match.",
              )
            }
            start = m.index + first
          }
        }
        if (validate && !validate(value)) continue
        out.push({ start, end: start + value.length, value })
      }
      return out
    },
  }
}

/**
 * Build a detector from a global regex, with an optional `validate` predicate
 * that can reject false positives (e.g. a number that fails a checksum).
 */
export function regexDetector(
  label: PiiLabel,
  regex: RegExp,
  validate?: (value: string) => boolean,
): Detector {
  return makeRegexDetector(label, regex, validate)
}

/** `RegExpMatchArray.indices` is ES2022; the package compiles against ES2021. */
type MatchWithIndices = RegExpMatchArray & {
  indices?: Array<[number, number] | undefined>
}

// --- Swedish structured identifiers --------------------------------------

/**
 * A maximal run of digits, plus the `-`/`+` a Swedish identifier may contain
 * and the horizontal whitespace it is routinely typed with ("811218 9876",
 * "19 811218 9876" in forms and journal notes). Stopping the run at a space
 * made one space a reliable one-character bypass, the same failure the missing
 * word boundary was fixed for. Newlines are NOT included, so two numbers in a
 * column never merge, and the whitespace run is bounded so the pattern cannot
 * backtrack over a long gap.
 *
 * The whitespace lookahead accepts a digit OR the `-`/`+` separator: "811218
 * -9876" (space before the dash) is a realistic typed form and was the same
 * one-character bypass one step earlier — the run split at the space and both
 * halves were too short to window. The window check in checksumWindowDetector
 * still confines whitespace to the separator position, so "4711 - 2203" style
 * table neighbours do not fuse into a candidate.
 *
 * The class names U+1680 OGHAM SPACE MARK explicitly: it is the one horizontal
 * whitespace NFKC does not fold to U+0020 (canonicalize folds the rest, so the
 * plain space covers them), yet it matches JS `\s` and renders as a space, so
 * without it a single character split the run and walked a personnummer past
 * the checksum detectors.
 */
const DIGIT_RUN = /\d(?:[\d+-]|[ \t\u00a0\u1680]{1,2}(?=[\d+-]))*\d|\d/g
const isDigit = (code: number) => code >= 48 && code <= 57
const isHorizontalWs = (code: number) => code === 32 || code === 9 || code === 160 || code === 5760

/**
 * Find identifiers by sliding a window over every digit run, with no
 * word-boundary requirement at all.
 *
 * `\b` is what a caller uses to slip PII past the filter: appending a single
 * digit to a personnummer took detection from 100% to 0%, reliably, and that is
 * a poor property for the most sensitive identifier Sweden has. The boundary is
 * only load-bearing because a bare digit run is usually an order id, so the
 * format check has to carry that weight instead. It can, but only where the
 * format is selective enough: personnummer and samordningsnummer constrain
 * month and day, which rejects ~96% of candidates on its own.
 *
 * Note that personnummer and samordningsnummer deliberately validate on the
 * DATE SHAPE ONLY (isPersonnummerShape), not on the Luhn control digit: in
 * real customer data people mistype their own number, and rejecting on Luhn
 * leaks the very identifier this filter exists to protect. The date check
 * carries the precision burden instead. Measured on 20,000 sentences of
 * number-dense Swedish business text containing no personal identifiers,
 * dropping the boundary costs 0.4 false positives per 100 sentences against
 * 0.1 for the boundary version; the Luhn-free policy spends a little more of
 * that same budget on typo-shaped numbers that happen to parse as dates.
 *
 * Organisationsnummer (only "third digit >= 2" plus Luhn) and card numbers (only
 * Luhn) are NOT scanned this way: they fire on ~10% of window positions, which
 * measured at 10 false positives per 100 sentences. They keep their boundaries
 * and their checksums.
 *
 * A run may contain whitespace ("811218 9876"), but a window is only allowed to
 * cross it at the position the separator actually belongs, four digits from the
 * end. Anything else would let two unrelated numbers in a table ("Belopp 4711
 * 220345") fuse into a candidate, and it is the cheap check that keeps the
 * widened run from spending the false-positive budget the format checks bought.
 *
 * Widths are tried widest-first and a match consumes its window, so a 12-digit
 * form is never also reported as the 10-digit form hiding inside it.
 */
function checksumWindowDetector(
  label: PiiLabel,
  widths: readonly number[],
  validate: (digits: string) => boolean,
): Detector {
  const minWidth = Math.min(...widths)
  return {
    label,
    detect(input: string): RawMatch[] {
      if (input.length < minWidth || !HAS_DIGIT.test(input)) return []
      const out: RawMatch[] = []
      const offsets: number[] = []
      const spaced: boolean[] = []
      DIGIT_RUN.lastIndex = 0
      for (let run = DIGIT_RUN.exec(input); run !== null; run = DIGIT_RUN.exec(input)) {
        const text = run[0]
        if (text.length < minWidth) continue
        const base = run.index
        offsets.length = 0
        spaced.length = 0
        let digits = ""
        let gapSpaced = false
        let anySpaced = false
        for (let i = 0; i < text.length; i++) {
          const code = text.charCodeAt(i)
          if (isDigit(code)) {
            offsets.push(base + i)
            spaced.push(gapSpaced)
            digits += text[i]
            gapSpaced = false
          } else if (isHorizontalWs(code)) {
            gapSpaced = true
            anySpaced = true
          }
        }
        const dLen = digits.length
        if (dLen < minWidth) continue
        let i = 0
        while (i + minWidth <= dLen) {
          let width = 0
          for (const w of widths) {
            if (i + w > dLen) continue
            const mOff = w === 12 ? i + 4 : i + 2
            const month = (digits.charCodeAt(mOff) - 48) * 10 + (digits.charCodeAt(mOff + 1) - 48)
            if (month < 1 || month > 12) continue
            if (anySpaced) {
              let ok = true
              for (let k = i + 1; k < i + w; k++) {
                if (spaced[k] && k !== i + w - 4) {
                  ok = false
                  break
                }
              }
              if (!ok) continue
            }
            if (!validate(digits.slice(i, i + w))) continue
            width = w
            break
          }
          if (width === 0) {
            i++
            continue
          }
          const start = offsets[i] as number
          const end = (offsets[i + width - 1] as number) + 1
          out.push({ start, end, value: input.slice(start, end) })
          i += width
        }
      }
      return out
    },
  }
}

/**
 * Personnummer: YYYYMMDD-XXXX / YYMMDD-XXXX, `-` or `+` separator optional.
 * Validates on date shape only, NOT Luhn: a mistyped control digit is the most
 * common way a real personnummer appears in customer data, and rejecting it
 * leaks exactly what we are here to mask (see isPersonnummerShape).
 */
export const personnummer = checksumWindowDetector("PERSONNUMMER", [12, 10], isPersonnummerShape)

/** Samordningsnummer: personnummer-shaped but with day + 60. Same no-Luhn policy. */
export const samordningsnummer = checksumWindowDetector(
  "SAMORDNINGSNUMMER",
  [12, 10],
  isSamordningsnummerShape,
)

/** Organisationsnummer: NNNNNN-NNNN, Luhn-checked, third digit >= 2. */
export const organisationsnummer = makeRegexDetector(
  "ORGANISATIONSNUMMER",
  /\b\d{6}(?:\s{1,2}-\s?|-\s?)?\d{4}\b/g,
  isOrganisationsnummer,
  undefined,
  true,
)

// --- Contact details ------------------------------------------------------

// Letters in both parts are ANY Unicode letter/number, not [A-ZÅÄÖ0-9]:
// addresses like "andré@example.com" and "anna@münchen.se" exist in the wild,
// and a diacritic or confusable (Cyrillic "а") sitting next to the @ or in the
// domain used to leave no match position at all, walking the whole address
// past the filter while rendering like an ordinary address. A leading \b is
// still impossible (JS \b is ASCII-only), which is why there is none.
//
// The quantifiers are bounded to the RFC 5321 maxima (local part 64 octets,
// domain 255, DNS label 63) rather than left open. Not for validation: it caps
// backtracking. `[\p{L}\p{N}._%+-]+@` is quadratic on any long unbroken run of
// those characters, because every start position consumes the whole run and
// then backs out one char at a time looking for an `@` that isn't there. A
// hex digest, a base64url blob or a JWT segment is exactly such a run
// (base64url's `-` and `_` are both in the class), so a 250 KB paste took ~57 s
// on the unbounded pattern and ~30 ms bounded. Ordinary prose never noticed,
// which is precisely why this could sit here unseen.
const EMAIL_DOMAIN_AFTER_AT = /^[\p{L}\p{N}.-]{1,255}\.\p{L}{2,63}\b/iu
const EMAIL_LOCAL_CHAR = /[\p{L}\p{N}._%+-]/u
const EMAIL_DOMAIN_CHAR = /[\p{L}\p{N}.-]/u
const EMAIL_ALNUM = /[\p{L}\p{N}]/u

function matchCharAt(input: string, idx: number, re: RegExp, extra: number): boolean {
  const c = input.charCodeAt(idx)
  if (c >= 128) return re.test(input[idx] as string)
  if ((c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122)) return true
  if (extra === 0) return false
  if (c === 46 || c === 45) return true
  return extra === 2 && (c === 95 || c === 37 || c === 43)
}

export const email: Detector = {
  label: "EPOST",
  detect(input: string): RawMatch[] {
    let at = input.indexOf("@")
    if (at === -1) return []
    const out: RawMatch[] = []
    const len = input.length
    while (at !== -1) {
      if (at > 0 && at + 3 < len && matchCharAt(input, at - 1, EMAIL_LOCAL_CHAR, 2)) {
        const dm = EMAIL_DOMAIN_AFTER_AT.exec(input.slice(at + 1, Math.min(len, at + 322)))
        if (dm) {
          let start = at - 1
          while (start > 0 && matchCharAt(input, start - 1, EMAIL_LOCAL_CHAR, 2)) start--
          let end = at + 1 + dm[0].length
          while (end < len && matchCharAt(input, end, EMAIL_DOMAIN_CHAR, 1)) end++
          while (end > start && !matchCharAt(input, end - 1, EMAIL_ALNUM, 0)) end--
          out.push({ start, end, value: input.slice(start, end) })
          at = input.indexOf("@", end)
          continue
        }
      }
      at = input.indexOf("@", at + 1)
    }
    return out
  },
}

/**
 * Phone numbers. Swedish: +46 / 0 prefix, mobile and landline, including the
 * e-mail-signature style "+46(0)70-174 06 58" where the trunk zero rides
 * along in parentheses. International: a `+<1-3 digit country code>` prefix
 * followed by 6-12 digits with optional spaces/dashes ("+33 6 12 34 56 78",
 * "+47 9123456"). The `+` is required for the international form — without
 * it a bare digit run is far more often an order id or account number than a
 * foreign phone number, so the unprefixed branch stays Swedish-only.
 * The consumed left guard (capture group carries the value) stops the match
 * from starting inside a longer digit run like "kundnummer TEST-100200-3000".
 * Up to three separator characters sit between digits so "070 - 174 06 58"
 * (whitespace around the dash) is masked whole instead of leaking its ends.
 */
export const phone = makeRegexDetector(
  "TELEFON",
  /(?:^|[^\d])((?:\+46[\s-]?(?:\(0\)[\s-]?)?|0)(?:7[02369]|[1-9]\d?)(?:[\s-]{0,3}\d){6,8}|\+\d{1,3}(?:[\s-]{0,3}\d){6,12})\b/g,
  undefined,
  undefined,
  true,
)

export const postnummer = makeRegexDetector(
  "POSTNUMMER",
  /\b[1-9]\d{2}\s\d{2}\b|\b[1-9]\d{4}\b(?=\s+[A-ZÅÄÖ])|(?<=\bSE-?)[1-9]\d{2}\s?\d{2}\b/g,
  undefined,
  undefined,
  true,
)

export const bankgiro = makeRegexDetector(
  "BANKGIRO",
  /\b\d{3,4}\s{0,2}-\s{0,2}\d{4}\b/g,
  luhnValid,
  HAS_DASH_DIGIT,
)

export const plusgiro = makeRegexDetector(
  "PLUSGIRO",
  /\b\d(?:\s?\d){1,6}\s{0,2}-\s{0,2}\d\b/g,
  luhnValid,
  HAS_DASH_DIGIT,
)

export const iban = makeRegexDetector(
  "IBAN",
  /\bSE\d{2}(?:\s?\d){20}\b/gi,
  undefined,
  HAS_SE_DIGIT,
  true,
)

export const kontonummer = makeRegexDetector(
  "KONTONUMMER",
  /(?:^|[^\p{L}\p{N}])(?:bankkontonummer|bankkonto|kontonummer|kontonr|utbetalningskonto|konto)(?:\s+nr\.?)?(?:\s+(?:är|hos|på|i)){0,2}(?:(?:\s*[:#-]\s*|\s+)\(?(?:SEB|Swedbank|Handelsbanken|Nordea|Länsförsäkringar(?:\s+Bank)?|Skandiabanken|Skandia|Danske\s+Bank|SBAB|ICA\s+Banken|Avanza|Nordnet|Sparbanken)\)?)?(?:\s*[:#-]\s*|\s+)(\d{4}(?:\s?-\s?\d)?,\s+(?:\d[ -]?){5,14}\d|(?:\d[ -]?){6,19}\d)\b/giu,
  (value) => {
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
    const digits = value.replace(/\D/g, "")
    return digits.length >= 7 && digits.length <= 20
  },
  HAS_KONTO,
  true,
)

export const journalnummer = makeRegexDetector(
  "JOURNALNUMMER",
  /(?:^|[^\p{L}\p{N}])(?:journalnummer|journalnr|journal-id|journalid)\s*[:#-]?\s*((?:[\p{L}\p{N}]{2,12}[-/]){1,3}[\p{L}\p{N}]{2,12}|\d{5,20})\b/giu,
  undefined,
  HAS_JOURNAL,
)

const BIRTH_DATE_FULL =
  "(?:\\d{4}[-/.]\\d{1,2}[-/.]\\d{1,2}|\\d{1,2}[/.]\\d{1,2}(?:[/. -])\\d{4}|\\d{1,2}\\s+(?:januari|februari|mars|april|maj|juni|juli|augusti|september|oktober|november|december|jan\\.?|feb\\.?|mar\\.?|apr\\.?|jun\\.?|jul\\.?|aug\\.?|sept?\\.?|okt\\.?|nov\\.?|dec\\.?)\\s+\\d{4}|\\d{8}(?![-+\\s]?\\d{4}))"

export const fodelsedatum = makeRegexDetector(
  "FODELSEDATUM",
  new RegExp(
    `(?:^|[^\\p{L}\\p{N}])(?:(?:födelsedatum|föddes|född)(?:\\s+(?:är|den))?\\s*[:#-]?\\s*(${BIRTH_DATE_FULL}|\\d{6}(?![-+\\s]?\\d{4}))|(?<=^|[\\s(,])f\\.\\s*(${BIRTH_DATE_FULL}))(?=$|[^\\p{L}\\p{N}])`,
    "giu",
  ),
  isBirthDate,
  HAS_FOD,
  true,
)

export const fastighetsbeteckning = makeRegexDetector(
  "FASTIGHETSBETECKNING",
  /(?:^|[^\p{L}\p{N}])(?:fastighetsbeteckning|fastigheten|fastighet)(?:\s+är)?\s*[:#-]?\s*([A-ZÅÄÖ][A-Za-zÅÄÖåäö-]+(?:\s+[A-ZÅÄÖ][A-Za-zÅÄÖåäö-]+){0,3}\s+\d{1,4}:\d{1,5})(?=$|[^\p{L}\p{N}:])/giu,
  (value) => {
    const words = value.replace(/\s+\d{1,4}:\d{1,5}$/, "").split(/\s+/)
    return words.length >= 1 && words.every((w) => /^[A-ZÅÄÖ]/.test(w))
  },
  HAS_FASTIGHET,
  true,
)

export const creditCard = makeRegexDetector(
  "KORTNUMMER",
  /\b\d(?:[ -]?\d){12,18}\b/g,
  (v) => {
    let digits = 0
    for (let i = 0; i < v.length; i++) if (isDigit(v.charCodeAt(i))) digits++
    return digits >= 13 && digits <= 19 && luhnValid(v)
  },
  undefined,
  true,
)

export const ipAddress = makeRegexDetector(
  "IP_ADRESS",
  /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g,
  undefined,
  HAS_DOT_DIGIT,
)

export const url = makeRegexDetector(
  "URL",
  /\b(?:https?:\/\/|www\.)[^\s<>")]*[^\s<>").,;:!?]/gi,
  undefined,
  HAS_URL_HINT,
)

export const adress = makeRegexDetector(
  "ADRESS",
  /(?:^|[^A-Za-zÅÄÖåäö0-9])((?:(?:[A-ZÅÄÖ][a-zåäö]+\s)?[A-ZÅÄÖa-zåäö][a-zåäö]*(?:gatan|vägen|gränd|gränden|torget|stigen|backen|allén|gången|kajen|stranden|terrassen|leden|stråket|plan|gata|väg)|[A-ZÅÄÖ]+(?:GATAN|VÄGEN|GRÄND|GRÄNDEN|TORGET|STIGEN|BACKEN|ALLÉN|GÅNGEN|KAJEN|STRANDEN|TERRASSEN|LEDEN|STRÅKET|PLAN|GATA|VÄG))\s?\d{1,3}[A-Za-z]?)\b/g,
  undefined,
  undefined,
  true,
)

export const lagenhetsnummer = makeRegexDetector(
  "LAGENHETSNUMMER",
  /\b(?:lgh|lägenhet)\.?\s?\d{2,4}\b/gi,
  undefined,
  HAS_LGH,
  true,
)

const CURRENCY_CODES = new Set(["SEK", "USD", "EUR", "NOK", "DKK", "GBP", "CHF", "JPY", "ISK"])

export const regnummer = makeRegexDetector(
  "REGNUMMER",
  /\b[A-HJ-PR-UW-Z]{3}\s?\d{2}[A-HJ-PR-UW-Z0-9]\b/g,
  (v) => !CURRENCY_CODES.has(v.slice(0, 3)),
  undefined,
  true,
)

/**
 * The opt-in heuristics as one bundle:
 * `redact(text, { detectors: [...defaultDetectors, ...heuristicDetectors] })`.
 */
export const heuristicDetectors: Detector[] = [adress, lagenhetsnummer, regnummer]

/** Context-dependent formats that are safe only when their label is present. */
export const contextualDetectors: Detector[] = [
  kontonummer,
  journalnummer,
  fodelsedatum,
  fastighetsbeteckning,
]

/**
 * Default detector set, ordered so that the most specific / highest-confidence
 * detectors run first. Overlap resolution keeps the longest, earliest match.
 */
export const defaultDetectors: Detector[] = [
  email,
  url,
  personnummer,
  samordningsnummer,
  organisationsnummer,
  iban,
  creditCard,
  bankgiro,
  plusgiro,
  phone,
  postnummer,
  ipAddress,
]

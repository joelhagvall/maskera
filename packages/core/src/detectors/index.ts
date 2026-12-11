import type { Detection, Detector, PiiLabel } from "../types"
import {
  daysInMonth,
  isBirthDate,
  isOrganisationsnummer,
  isPersonnummerShape,
  luhnValid,
} from "../validators"

type RawMatch = Omit<Detection, "label">
type Emit = (start: number, end: number, value: string) => void

export const INTERNAL = Symbol("maskera.internal")
export interface ScanHints {
  m: number
  v: number
  maxRun: number
}
export interface InternalDetector extends Detector {
  [INTERNAL]?: {
    trusted: true
    pnrKind?: 1 | 2
    detectInto(text: string, out: Detection[], hints: ScanHints): void
  }
}

const HAS_DIGIT = /\d/
const WS_RE = /\s/

function passes(s: string, g: number, h: ScanHints | null): boolean {
  if (!g) return true
  if (g & 32 && h && h.maxRun >= 0 && h.maxRun < 13) return false
  const k = g & 31
  if (h && (h.m & k) === k) return (h.v & k) === k
  for (let b = 1; b <= 16; b <<= 1) {
    if (!(k & b)) continue
    const seen = h && (h.m & b) !== 0
    const ok = seen
      ? (h.v & b) !== 0
      : b === 1
        ? HAS_DIGIT.test(s)
        : b < 16
          ? s.indexOf(" -. :"[b >> 1] ?? "-") !== -1
          : s.indexOf("0") !== -1 || s.indexOf("+") !== -1
    if (h && !seen) {
      h.m |= b
      if (ok) h.v |= b
    }
    if (!ok) return false
  }
  return true
}

function wrap(
  label: PiiLabel,
  scan: (s: string, h: ScanHints | null, emit: Emit) => void,
  trusted = true,
  pnrKind?: 1 | 2,
): Detector {
  const d: InternalDetector = {
    label,
    detect(s: string): RawMatch[] {
      const o: RawMatch[] = []
      scan(s, null, (start, end, value) => o.push({ start, end, value }))
      return o
    },
  }
  if (trusted) {
    d[INTERNAL] = {
      trusted: true,
      pnrKind,
      detectInto: (t, o, h) =>
        scan(t, h, (start, end, value) => o.push({ start, end, value, label })),
    }
  }
  return d
}

function hasCap(s: string): boolean {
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

function rx(
  label: PiiLabel,
  re: RegExp,
  val?: (value: string) => boolean,
  pre?: RegExp,
  g = 0,
  tr = true,
): Detector {
  if (!re.global) throw new Error(`Detector "${label}" requires a global ("g") regex`)
  const caps = hasCap(re.source)
  let idx = re.flags.includes("d")
  let sc: RegExp
  try {
    sc = new RegExp(re.source, caps && !idx ? `${re.flags}d` : re.flags)
    if (caps) idx = true
  } catch {
    sc = new RegExp(re.source, re.flags)
  }
  return wrap(
    label,
    (s, h, emit) => {
      if (!passes(s, g, h) || (pre && !pre.test(s))) return
      sc.lastIndex = 0
      for (let m = sc.exec(s); m; m = sc.exec(s)) {
        if (!m[0]) {
          sc.lastIndex = m.index + 1
          continue
        }
        let k = 0
        if (caps) {
          for (let i = 1; i < m.length; i++) {
            if (m[i] !== undefined) {
              k = i
              break
            }
          }
        }
        const v = m[k] as string
        if (!v) continue
        let a = m.index
        if (k) {
          const sp = idx ? (m as MatchWithIndices).indices?.[k] : undefined
          if (sp) a = sp[0]
          else {
            const f = m[0].indexOf(v)
            if (f !== m[0].lastIndexOf(v))
              throw new Error(`maskera: "${label}" requires match indices`)
            a = m.index + f
          }
        }
        if (!val || val(v)) emit(a, a + v.length, v)
      }
    },
    tr,
  )
}

export const regexDetector = (
  label: PiiLabel,
  regex: RegExp,
  validate?: (value: string) => boolean,
): Detector => rx(label, regex, validate, undefined, 0, false)

type MatchWithIndices = RegExpMatchArray & { indices?: Array<[number, number] | undefined> }

const DIGIT_RUN_10 = /\d(?:[\d+-]|[ \t\u00a0\u1680]{1,2}(?=[\d+-])){8,}\d/g
const isDig = (c: number) => c >= 48 && c <= 57
const isHws = (c: number) => c === 32 || c === 9 || c === 160 || c === 5760
const isLo = (c: number) => (c >= 97 && c <= 122) || c === 229 || c === 228 || c === 246
const isUp = (c: number) => (c >= 65 && c <= 90) || c === 197 || c === 196 || c === 214
const isAlnum = (c: number) => isLo(c) || isUp(c) || isDig(c)
const isWs = (s: string, i: number) => {
  const c = s.charCodeAt(i)
  return c === 32 || (c >= 9 && c <= 13) || c === 160 || (c >= 0x1680 && WS_RE.test(s[i] ?? ""))
}

const isWord = (c: number) => isDig(c) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95
const _d: number[] = [],
  _o: number[] = [],
  _p: number[] = []

export function scanPnrRuns(
  s: string,
  h: ScanHints | null,
  eP: Emit | null,
  eS: Emit | null,
): void {
  if (s.length < 10 || !passes(s, 1, h)) {
    if (h && h.maxRun < 0) h.maxRun = 0
    return
  }
  const win = (n: number, off: number, emit: Emit) => {
    for (let i = 0; i + 10 <= n; ) {
      let w = 0
      for (let k = 12; k >= 10; k -= 2) {
        if (i + k > n) continue
        const mo = k === 12 ? i + 4 : i + 2,
          m0 = _d[mo] as number
        if (m0 > 1) continue
        const m = m0 * 10 + (_d[mo + 1] as number)
        if (m < 1 || m > 12) continue
        const d = (_d[mo + 2] as number) * 10 + (_d[mo + 3] as number) - off
        if (d < 1 || d > 31) continue
        const sp = i + k - 4
        if ((_p[i + k - 1] as number) > sp || (_p[sp - 1] as number) > i) continue
        let y = (_d[i] as number) * 10 + (_d[i + 1] as number)
        if (k === 12) y = y * 100 + (_d[i + 2] as number) * 10 + (_d[i + 3] as number)
        if (d > daysInMonth(y, m)) continue
        w = k
        break
      }
      if (!w) {
        i++
        continue
      }
      const a = _o[i] as number,
        b = (_o[i + w - 1] as number) + 1,
        v = s.slice(a, b),
        sc = s.charCodeAt(a + w - 4)
      if (
        !off &&
        (b - a === w || (b - a === w + 1 && (sc === 45 || sc === 43))) &&
        !isPersonnummerShape(v)
      ) {
        i++
        continue
      }
      emit(a, b, v)
      i += w
    }
  }

  let mr = 0
  DIGIT_RUN_10.lastIndex = 0
  for (let r = DIGIT_RUN_10.exec(s); r; r = DIGIT_RUN_10.exec(s)) {
    const t = r[0],
      tl = t.length,
      bx = r.index
    if (tl === 10 && t.charCodeAt(4) === 45 && t.charCodeAt(7) === 45) continue
    _d.length = _o.length = _p.length = 0
    let gap = false,
      ls = -1
    for (let i = 0; i < tl; i++) {
      const c = t.charCodeAt(i)
      if (isDig(c)) {
        if (gap) {
          ls = _d.length
          gap = false
        }
        _d.push(c - 48)
        _o.push(bx + i)
        _p.push(ls)
      } else if (isHws(c)) gap = true
    }
    const n = _d.length
    if (
      n >= 13 &&
      n > mr &&
      (n < tl ||
        (n <= 19 &&
          (!bx || !isWord(s.charCodeAt(bx - 1))) &&
          (bx + tl === s.length || !isWord(s.charCodeAt(bx + tl)))))
    )
      mr = n
    if (n < 10) continue
    if (eP) win(n, 0, eP)
    if (eS) win(n, 60, eS)
  }
  if (h) h.maxRun = mr
}

export const personnummer = wrap("PERSONNUMMER", (s, h, e) => scanPnrRuns(s, h, e, null), true, 1)
export const samordningsnummer = wrap(
  "SAMORDNINGSNUMMER",
  (s, h, e) => scanPnrRuns(s, h, null, e),
  true,
  2,
)
export const organisationsnummer = rx(
  "ORGANISATIONSNUMMER",
  /\b\d{6}(?:\s{1,2}-\s?|-\s?)?\d{4}\b/g,
  isOrganisationsnummer,
  undefined,
  1,
)

const EMAIL_DOM = /^[\p{L}\p{N}.-]{1,255}\.\p{L}{2,63}\b/iu,
  EMAIL_LOC_C = /[\p{L}\p{N}._%+-]/u,
  EMAIL_DOM_C = /[\p{L}\p{N}.-]/u,
  EMAIL_ALN = /[\p{L}\p{N}]/u

function mChar(s: string, i: number, re: RegExp, ex: number): boolean {
  const c = s.charCodeAt(i)
  if (c >= 128) return re.test(s[i] as string)
  if ((c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122)) return true
  return ex > 0 && (c === 46 || c === 45 || (ex === 2 && (c === 95 || c === 37 || c === 43)))
}

function scanEmail(s: string, emit: Emit): void {
  const n = s.length
  for (let at = s.indexOf("@"); at !== -1; ) {
    if (at > 0 && at + 3 < n && mChar(s, at - 1, EMAIL_LOC_C, 2)) {
      const dm = EMAIL_DOM.exec(s.slice(at + 1, Math.min(n, at + 322)))
      if (dm) {
        let a = at - 1,
          b = at + 1 + dm[0].length
        while (a > 0 && mChar(s, a - 1, EMAIL_LOC_C, 2)) a--
        while (b < n && mChar(s, b, EMAIL_DOM_C, 1)) b++
        while (b > a && !mChar(s, b - 1, EMAIL_ALN, 0)) b--
        emit(a, b, s.slice(a, b))
        at = s.indexOf("@", b)
        continue
      }
    }
    at = s.indexOf("@", at + 1)
  }
}

export const email: InternalDetector = {
  label: "EPOST",
  detect(s: string): RawMatch[] {
    const o: RawMatch[] = []
    scanEmail(s, (start, end, value) => o.push({ start, end, value }))
    return o
  },
  [INTERNAL]: {
    trusted: true,
    detectInto: (t, o) =>
      scanEmail(t, (start, end, value) => o.push({ start, end, value, label: "EPOST" })),
  },
}

export const phone = rx(
  "TELEFON",
  /(?<!\d)(?:(?:\+46[\s-]?(?:\(0\)[\s-]?)?|0)(?:7[02369]|[1-9]\d?)(?:[\s-]{0,3}\d){6,8}|\+\d{1,3}(?:[\s-]{0,3}\d){6,12})\b/g,
  undefined,
  undefined,
  17,
)
export const postnummer = rx(
  "POSTNUMMER",
  /[1-9]\d{2}(?:(?<=\b[1-9]\d{2})(?:\s\d{2}\b|\d{2}\b(?=\s+[A-ZÅÄÖ]))|(?<=\bSE-?[1-9]\d{2})\s?\d{2}\b)/g,
  undefined,
  undefined,
  1,
)
export const bankgiro = rx(
  "BANKGIRO",
  /\b\d{3,4}\s{0,2}-\s{0,2}\d{4}\b/g,
  luhnValid,
  /-\s{0,2}\d{4}\b/,
  3,
)
export const plusgiro = rx(
  "PLUSGIRO",
  /\b\d(?:\s?\d){1,6}\s{0,2}-\s{0,2}\d\b/g,
  luhnValid,
  /-\s{0,2}\d\b/,
  3,
)
export const iban = rx("IBAN", /\bSE\d{2}(?:\s?\d){20}\b/gi, undefined, /se\d/i, 1)

export const kontonummer = rx(
  "KONTONUMMER",
  /(?<![\p{L}\p{N}])(?:bankkontonummer|bankkonto|kontonummer|kontonr|utbetalningskonto|konto)(?:\s+nr\.?)?(?:\s+(?:är|hos|på|i)){0,2}(?:(?:\s*[:#-]\s*|\s+)\(?(?:SEB|Swedbank|Handelsbanken|Nordea|Länsförsäkringar(?:\s+Bank)?|Skandiabanken|Skandia|Danske\s+Bank|SBAB|ICA\s+Banken|Avanza|Nordnet|Sparbanken)\)?)?(?:\s*[:#-]\s*|\s+)(\d{4}(?:\s?-\s?\d)?,\s+(?:\d[ -]?){5,14}\d|(?:\d[ -]?){6,19}\d)\b/giu,
  (v) => {
    let n = 0
    for (let i = 0; i < v.length; i++) if (isDig(v.charCodeAt(i))) n++
    return (
      n >= 7 &&
      n <= 20 &&
      !(n === 8 && v.length === 10 && v.charCodeAt(4) === 45 && v.charCodeAt(7) === 45)
    )
  },
  /konto/i,
  1,
)

export const journalnummer = rx(
  "JOURNALNUMMER",
  /(?<![\p{L}\p{N}])(?:journalnummer|journalnr|journal-id|journalid)\s*[:#-]?\s*((?:[\p{L}\p{N}]{2,12}[-/]){1,3}[\p{L}\p{N}]{2,12}|\d{5,20})\b/giu,
  undefined,
  /journal/i,
)

const BD =
  "(?:\\d{4}[-/.]\\d{1,2}[-/.]\\d{1,2}|\\d{1,2}[/.]\\d{1,2}(?:[/. -])\\d{4}|\\d{1,2}\\s+(?:januari|februari|mars|april|maj|juni|juli|augusti|september|oktober|november|december|jan\\.?|feb\\.?|mar\\.?|apr\\.?|jun\\.?|jul\\.?|aug\\.?|sept?\\.?|okt\\.?|nov\\.?|dec\\.?)\\s+\\d{4}|\\d{8}(?![-+\\s]?\\d{4}))"

export const fodelsedatum = rx(
  "FODELSEDATUM",
  new RegExp(
    `(?<![\\p{L}\\p{N}])(?:(?:födelsedatum|föddes|född)(?:\\s+(?:är|den))?\\s*[:#-]?\\s*(${BD}|\\d{6}(?![-+\\s]?\\d{4}))|(?<=^|[\\s(,])f\\.\\s*(${BD}))(?=$|[^\\p{L}\\p{N}])`,
    "giu",
  ),
  isBirthDate,
  /föd|f\./i,
  1,
)

export const fastighetsbeteckning = rx(
  "FASTIGHETSBETECKNING",
  /(?<![\p{L}\p{N}])(?:fastighetsbeteckning|fastigheten|fastighet)(?:\s+är)?\s*[:#-]?\s*([A-ZÅÄÖ][A-Za-zÅÄÖåäö-]+(?:\s+[A-ZÅÄÖ][A-Za-zÅÄÖåäö-]+){0,3}\s+\d{1,4}:\d{1,5})(?=$|[^\p{L}\p{N}:])/giu,
  (v) => {
    if (!isUp(v.charCodeAt(0))) return false
    for (let i = 1; i < v.length; i++) {
      if (!isWs(v, i)) continue
      while (i < v.length && isWs(v, i)) i++
      if (i >= v.length || isDig(v.charCodeAt(i))) return true
      if (!isUp(v.charCodeAt(i))) return false
    }
    return true
  },
  /fastighet/i,
  9,
)

export const creditCard = rx("KORTNUMMER", /\b\d(?:[ -]?\d){12,18}\b/g, luhnValid, undefined, 33)
export const ipAddress = rx(
  "IP_ADRESS",
  /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g,
  undefined,
  /\d\.\d/,
  5,
)
export const url = rx(
  "URL",
  /\b(?:https?:\/\/|www\.)[^\s<>")]*[^\s<>").,;:!?]/gi,
  undefined,
  /:\/\/|www\./i,
)

const ADRESS_ANCHOR = /[adgntADGNT]\s?\d{1,3}[A-Za-z]?\b/g
const ADRESS_SUF: Record<number, string[]> = {}
for (const s of "gatan vägen gränd gränden torget stigen backen allén gången kajen stranden terrassen leden stråket plan gata väg".split(
  " ",
)) {
  for (const w of [s, s.toUpperCase()]) {
    const k = w.charCodeAt(w.length - 1)
    if (!ADRESS_SUF[k]) ADRESS_SUF[k] = []
    ADRESS_SUF[k].push(w)
  }
}

export const adress = wrap("ADRESS", (s, h, emit) => {
  if (!passes(s, 1, h)) return
  ADRESS_ANCHOR.lastIndex = 0
  let le = 0
  for (let m = ADRESS_ANCHOR.exec(s); m; m = ADRESS_ANCHOR.exec(s)) {
    const i = m.index
    const c = s.charCodeAt(i)
    const list = ADRESS_SUF[c]
    if (!list) continue
    let st = -1
    for (const suf of list) {
      const p = i + 1 - suf.length
      if (p > 0 && s.startsWith(suf, p)) {
        st = p
        break
      }
    }
    if (st < 0) continue
    let p = st
    if (c <= 90) while (p > 0 && isUp(s.charCodeAt(p - 1))) p--
    else {
      while (p > 0 && isLo(s.charCodeAt(p - 1))) p--
      if (p > 0 && isUp(s.charCodeAt(p - 1))) p--
    }
    if (p === st || (p > 0 && isAlnum(s.charCodeAt(p - 1)))) continue
    if (c > 90 && p >= 3 && isWs(s, p - 1)) {
      let q = p - 1
      while (q > 0 && isLo(s.charCodeAt(q - 1))) q--
      if (
        q < p - 1 &&
        q > 0 &&
        isUp(s.charCodeAt(q - 1)) &&
        q - 1 >= le &&
        (q === 1 || !isAlnum(s.charCodeAt(q - 2)))
      )
        p = q - 1
    }
    if (p < le) continue
    le = i + m[0].length
    emit(p, le, s.slice(p, le))
  }
})

export const lagenhetsnummer = rx(
  "LAGENHETSNUMMER",
  /\b(?:lgh|lägenhet)\.?\s?\d{2,4}\b/gi,
  undefined,
  /lgh|lägenhet/i,
  1,
)
const CURR = new Set(["SEK", "USD", "EUR", "NOK", "DKK", "GBP", "CHF", "JPY", "ISK"])
export const regnummer = rx(
  "REGNUMMER",
  /\b[A-HJ-PR-UW-Z]{3}\s?\d{2}[A-HJ-PR-UW-Z0-9]\b/g,
  (v) => !CURR.has(v.slice(0, 3)),
  undefined,
  1,
)

export const heuristicDetectors: Detector[] = [adress, lagenhetsnummer, regnummer]
export const contextualDetectors: Detector[] = [
  kontonummer,
  journalnummer,
  fodelsedatum,
  fastighetsbeteckning,
]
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

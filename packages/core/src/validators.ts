function luhnRange(s: string, a: number): boolean {
  let sum = 0,
    dbl = false,
    n = 0
  for (let i = s.length - 1; i >= a; i--) {
    let d = s.charCodeAt(i) - 48
    if (d < 0 || d > 9) continue
    if (dbl) {
      d *= 2
      if (d > 9) d -= 9
    }
    sum += d
    dbl = !dbl
    n++
  }
  return n > 0 && sum % 10 === 0
}

export const luhnValid = (digits: string): boolean => luhnRange(digits, 0)

const DAYS = [31, 0, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const

export const daysInMonth = (y: number, m: number): number =>
  m === 2 ? (y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0) ? 29 : 28) : (DAYS[m - 1] ?? 0)

function pDig(s: string, a: number, b: number): number {
  let n = 0
  for (let i = a; i < b; i++) {
    const d = s.charCodeAt(i) - 48
    if (d < 0 || d > 9) return -1
    n = n * 10 + d
  }
  return n
}

function pnrShape(v: string, offDay: number): boolean {
  const n = v.length
  if (n < 10 || n > 13) return false
  const o = n >= 12 ? 4 : 2,
    sep = n === 11 ? 6 : n === 13 ? 8 : -1
  if (sep >= 0 && v.charCodeAt(sep) !== 45 && v.charCodeAt(sep) !== 43) return false
  const y = pDig(v, 0, o),
    m = pDig(v, o, o + 2),
    d = pDig(v, o + 2, o + 4) - offDay
  return (
    y >= 0 &&
    m >= 1 &&
    m <= 12 &&
    d >= 1 &&
    d <= daysInMonth(y, m) &&
    pDig(v, sep >= 0 ? sep + 1 : o + 4, n) >= 0
  )
}

export function isPersonnummerShape(value: string): boolean {
  return pnrShape(value, 0)
}

export const isSamordningsnummerShape = (value: string): boolean => pnrShape(value, 60)
export const isPersonnummer = (value: string): boolean =>
  isPersonnummerShape(value) && luhnRange(value, value.length >= 12 ? 2 : 0)
export const isSamordningsnummer = (value: string): boolean =>
  isSamordningsnummerShape(value) && luhnRange(value, value.length >= 12 ? 2 : 0)

export function isOrganisationsnummer(v: string): boolean {
  let sum = 0
  let dbl = false
  let n = 0
  let d8 = 0
  let d11 = 0
  let d12 = 0
  for (let i = v.length - 1; i >= 0; i--) {
    const g = v.charCodeAt(i) - 48
    if (g < 0 || g > 9) continue
    if (++n <= 10) {
      if (n === 8) d8 = g
      sum += dbl ? (g > 4 ? g * 2 - 9 : g * 2) : g
      dbl = !dbl
    } else if (n === 11) d11 = g
    else if (n === 12) d12 = g
    else return false
  }
  return (n === 10 || (n === 12 && d12 === 1 && d11 === 6)) && d8 >= 2 && sum % 10 === 0
}

const MONTHS =
  "januari februari mars april maj juni juli augusti september oktober november december".split(" ")
const DMY_RE = /^(\d{1,2})[/. -](\d{1,2})(?:[/. -]|,\s*)(\d{4})$/
const WRITTEN_RE = /^(\d{1,2})\s+([a-zåäö]+)\.?\s+(\d{4})$/i
const isSep = (c: number) => c === 45 || c === 47 || c === 46

const okDate = (y: number, m: number, d: number, cen: boolean) =>
  y >= 0 &&
  m >= 1 &&
  m <= 12 &&
  (!cen || (y >= 1900 && y <= 2099)) &&
  d >= 1 &&
  d <= daysInMonth(y, m)

export function isBirthDate(value: string): boolean {
  const s = value.trim()
  const n = s.length
  if (n === 6 || n === 8) {
    const y = pDig(s, 0, n - 4)
    const m = pDig(s, n - 4, n - 2)
    const d = pDig(s, n - 2, n)
    if (y >= 0 && m >= 0 && d >= 0) return okDate(y, m, d, n === 8)
  }
  if (n >= 8 && n <= 10 && isSep(s.charCodeAt(4))) {
    const y = pDig(s, 0, 4)
    const p = isSep(s.charCodeAt(6)) ? 6 : isSep(s.charCodeAt(7)) ? 7 : -1
    if (y >= 0)
      return p > 0 && n - p >= 2 && n - p <= 3 && okDate(y, pDig(s, 5, p), pDig(s, p + 1, n), true)
  }
  const r = DMY_RE.exec(s)
  if (r) return okDate(Number(r[3]), Number(r[2]), Number(r[1]), true)
  const wr = WRITTEN_RE.exec(s)
  if (!wr) return false
  const w = (wr[2] ?? "").toLowerCase()
  return okDate(
    Number(wr[3]),
    MONTHS.findIndex((x) => x === w || ((w.length === 3 || w === "sept") && x.startsWith(w))) + 1,
    Number(wr[1]),
    true,
  )
}

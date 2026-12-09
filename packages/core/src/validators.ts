/**
 * Luhn / mod-10 checksum, used by Swedish personnummer, samordningsnummer
 * and organisationsnummer. Operates on the digits only.
 */
export function luhnValid(digits: string): boolean {
  let sum = 0
  let double = false
  let count = 0
  for (let i = digits.length - 1; i >= 0; i--) {
    const code = digits.charCodeAt(i)
    if (code < 48 || code > 57) continue
    let d = code - 48
    if (double) {
      d *= 2
      if (d > 9) d -= 9
    }
    sum += d
    double = !double
    count++
  }
  return count > 0 && sum % 10 === 0
}

/**
 * Days in `month` of `year`. A 10-digit personnummer carries no century, so
 * the caller passes YY (0-99): YY % 4 === 0 is then the best leap rule there
 * is, and it is exact for every year a living holder can be born in (2000 was
 * a leap year, so even YY = 00 is right until 2100). A 12-digit form passes
 * the full year and gets the exact Gregorian rule.
 */
const DAYS_IN_MONTH = [31, 0, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const

function daysInMonth(year: number, month: number): number {
  if (month === 2) return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28
  return DAYS_IN_MONTH[month - 1] as number
}

function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57
}

function allDigits(value: string, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    if (!isAsciiDigit(value.charCodeAt(i))) return false
  }
  return true
}

/**
 * Parse the date prefix of a 10- or 12-digit Swedish personal/coordination
 * identifier (optional `-`/`+` before the last 4 digits) without regex
 * allocations, since `checksumWindowDetector` invokes this per window step.
 */
function checkPnrDateShape(value: string, dayOffset: number): boolean {
  const len = value.length
  const hasCentury = len === 12 || len === 13
  const sepIdx = len === 11 ? 6 : len === 13 ? 8 : -1
  if (len < 10 || len > 13) return false
  if (sepIdx !== -1) {
    const sep = value.charCodeAt(sepIdx)
    if (sep !== 45 && sep !== 43) return false
    if (!allDigits(value, 0, sepIdx) || !allDigits(value, sepIdx + 1, len)) return false
  } else if (!allDigits(value, 0, len)) {
    return false
  }
  const d = (i: number) => value.charCodeAt(i) - 48
  const off = hasCentury ? 4 : 2
  const year = hasCentury ? d(0) * 1000 + d(1) * 100 + d(2) * 10 + d(3) : d(0) * 10 + d(1)
  const month = d(off) * 10 + d(off + 1)
  if (month < 1 || month > 12) return false
  const day = d(off + 2) * 10 + d(off + 3) - dayOffset
  return day >= 1 && day <= daysInMonth(year, month)
}

export function isPersonnummerShape(value: string): boolean {
  return checkPnrDateShape(value, 0)
}

/** Samordningsnummer shape: like `isPersonnummerShape` but day has +60. */
export function isSamordningsnummerShape(value: string): boolean {
  return checkPnrDateShape(value, 60)
}

/**
 * Validate a Swedish personnummer.
 * Accepts 10 or 12 digit forms with optional `-`/`+` separator.
 * Checks the date part and the Luhn control digit (on the 10-digit core).
 */
export function isPersonnummer(value: string): boolean {
  if (!isPersonnummerShape(value)) return false
  const core = value.replace(/[-+]/g, "").slice(-10)
  return luhnValid(core)
}

/** Swedish samordningsnummer: like a personnummer but day has +60. */
export function isSamordningsnummer(value: string): boolean {
  if (!isSamordningsnummerShape(value)) return false
  const core = value.replace(/[-+]/g, "").slice(-10)
  return luhnValid(core)
}

/** Swedish organisationsnummer: 10 digits, third digit >= 2, Luhn valid. */
export function isOrganisationsnummer(value: string): boolean {
  const only = value.replace(/\D/g, "")
  // The 12-digit form must carry the "16" county prefix for legal entities;
  // without the check any Luhn-valid 12-digit string passed by dropping two
  // arbitrary leading digits.
  if (only.length === 12 && !only.startsWith("16")) return false
  const core = only.length === 12 ? only.slice(2) : only
  if (core.length !== 10) return false
  // Third digit of the group number must be >= 2 to distinguish from personnummer.
  if (Number(core[2]) < 2) return false
  return luhnValid(core)
}

const SWEDISH_MONTHS: Readonly<Record<string, number>> = {
  januari: 1,
  jan: 1,
  februari: 2,
  feb: 2,
  mars: 3,
  mar: 3,
  april: 4,
  apr: 4,
  maj: 5,
  juni: 6,
  jun: 6,
  juli: 7,
  jul: 7,
  augusti: 8,
  aug: 8,
  september: 9,
  sep: 9,
  sept: 9,
  oktober: 10,
  okt: 10,
  november: 11,
  nov: 11,
  december: 12,
  dec: 12,
}

function isValidCalendarDate(
  year: number,
  month: number,
  day: number,
  requireCentury: boolean,
): boolean {
  if (requireCentury && (year < 1900 || year > 2099)) return false
  if (month < 1 || month > 12) return false
  return day >= 1 && day <= daysInMonth(year, month)
}

/**
 * Validate a calendar birth date in ISO (`YYYY-MM-DD`), compact (`YYYYMMDD` /
 * `YYMMDD`), day-first numeric (`DD/MM YYYY`, `DD.MM.YYYY`) or Swedish written
 * (`12 mars 1974`) form.
 */
export function isBirthDate(value: string): boolean {
  const trimmed = value.trim()

  const iso = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(trimmed)
  if (iso) {
    return isValidCalendarDate(Number(iso[1]), Number(iso[2]), Number(iso[3]), true)
  }

  const compact8 = /^(\d{4})(\d{2})(\d{2})$/.exec(trimmed)
  if (compact8) {
    return isValidCalendarDate(Number(compact8[1]), Number(compact8[2]), Number(compact8[3]), true)
  }

  const compact6 = /^(\d{2})(\d{2})(\d{2})$/.exec(trimmed)
  if (compact6) {
    return isValidCalendarDate(Number(compact6[1]), Number(compact6[2]), Number(compact6[3]), false)
  }

  const dmy = /^(\d{1,2})[/. -](\d{1,2})(?:[/. -]|,\s*)(\d{4})$/.exec(trimmed)
  if (dmy) {
    return isValidCalendarDate(Number(dmy[3]), Number(dmy[2]), Number(dmy[1]), true)
  }

  const written = /^(\d{1,2})\s+([a-zåäö]+)\.?\s+(\d{4})$/i.exec(trimmed)
  if (written) {
    const month = SWEDISH_MONTHS[(written[2] as string).toLowerCase()]
    if (!month) return false
    return isValidCalendarDate(Number(written[3]), month, Number(written[1]), true)
  }

  return false
}

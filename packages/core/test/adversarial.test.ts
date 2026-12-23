import fc from "fast-check"
import { describe, expect, it } from "vitest"
import {
  contextualDetectors,
  defaultDetectors,
  heuristicDetectors,
  redact,
  restore,
} from "../src/index"

const ALL_DETECTORS = [...defaultDetectors, ...contextualDetectors, ...heuristicDetectors]

/**
 * Generates a syntactically valid Swedish personnummer with a correct Luhn check digit
 * from synthetic test-range dates (reserved Skatteverket test style or arbitrary valid dates).
 */
function luhnDigit(nineDigits: string): number {
  let sum = 0
  for (let i = 0; i < 9; i++) {
    const d = Number(nineDigits[i])
    const prod = d * (i % 2 === 0 ? 2 : 1)
    sum += prod > 9 ? prod - 9 : prod
  }
  return (10 - (sum % 10)) % 10
}

function makeSyntheticPnr(
  year: number,
  month: number,
  day: number,
  serial: number,
  sep: "-" | "+" | "",
): string {
  const yy = String(year).slice(-2).padStart(2, "0")
  const mm = String(month).padStart(2, "0")
  const dd = String(day).padStart(2, "0")
  const sss = String(serial).padStart(3, "0")
  const check = luhnDigit(`${yy}${mm}${dd}${sss}`)
  return `${year}${mm}${dd}${sep}${sss}${check}`
}

// Reserved Skatteverket / PTS / RFC 2606 synthetic values allowed by check-fixture-identifiers
const SYNTHETIC_PNRS = ["19900101-2385", "19850601-2387", "19781101-2397", "19991201-2391"] as const

const SYNTHETIC_PHONES = ["070-174 06 58", "+46 70 174 06 58", "08-465 004 12"] as const
const SYNTHETIC_EMAILS = [
  "anna.testsson@example.com",
  "erik.exempel@example.org",
  "test+tag@example.net",
] as const

describe("@maskera/core adversarial, ReDoS and fuzzing", () => {
  it("stays free of catastrophic backtracking (ReDoS) on 50 KB pathological inputs", () => {
    const pathologicalCases: Array<{ name: string; text: string }> = [
      { name: "50KB repetitive digits and hyphens", text: "1990-01-01-".repeat(4_600) },
      { name: "50KB partial IBAN prefixes", text: "SE45 5000 0000 0583 ".repeat(2_500) },
      { name: "50KB email-like punctuation", text: `${"a.b+c_d-".repeat(6_000)}@invalid` },
      {
        name: "50KB nested URL-like slashes",
        text: `https://${"sub.".repeat(5_000)}example.invalid/`,
      },
      { name: "50KB zero-width spam", text: "1\u200B9\u200C9\u200D0\uFEFF".repeat(6_250) },
      { name: "50KB bracket collision soup", text: "[PERSONNUMMER_1][EPOST_999][".repeat(1_800) },
      { name: "50KB Swedish diacritics and spaces", text: "ÅÄÖ åäö 070 ".repeat(4_200) },
      ...["journalnr", "född", "fastighet", "konto"].map((word) => ({
        name: `50KB blank run after "${word}"`,
        text: `${word} ${" ".repeat(50_000)}x 1:2`,
      })),
    ]

    for (const c of pathologicalCases) {
      const started = performance.now()
      const res = redact(c.text, { detectors: ALL_DETECTORS })
      const elapsed = performance.now() - started
      expect(typeof res.text).toBe("string")
      expect(elapsed, `${c.name} took ${elapsed.toFixed(1)}ms`).toBeLessThan(500)
    }
  })

  it("never leaks synthetic Swedish PII even with pre-existing placeholder collisions and Unicode filler", () => {
    const unicodeFiller = fc
      .array(
        fc.constantFrom(
          "a",
          "b",
          " ",
          "\n",
          "å",
          "ä",
          "ö",
          "Å",
          "Ä",
          "Ö",
          ".",
          ",",
          "[PERSONNUMMER_1]",
          "[EPOST_1]",
          "[TELEFON_1]",
          "🔒",
          "e\u0301",
        ),
        { minLength: 1, maxLength: 12 },
      )
      .map((parts) => parts.join(""))

    fc.assert(
      fc.property(
        fc.constantFrom(...SYNTHETIC_PNRS),
        fc.constantFrom(...SYNTHETIC_PHONES),
        fc.constantFrom(...SYNTHETIC_EMAILS),
        unicodeFiller,
        unicodeFiller,
        unicodeFiller,
        (pnr, phone, email, f1, f2, f3) => {
          const text = `${f1} ${pnr} ${f2} ${phone} ${f3} ${email}`
          const res = redact(text)

          // Zero raw PII survival
          expect(res.text).not.toContain(pnr)
          expect(res.text).not.toContain(phone)
          expect(res.text).not.toContain(email)

          // Exact restoration even when text already contained [PERSONNUMMER_1] etc.
          expect(restore(res.text, res.map)).toBe(text)

          // Determinism
          const res2 = redact(text)
          expect(res2.text).toBe(res.text)
          expect(res2.map).toEqual(res.map)

          // Non-overlapping, ordered spans within bounds
          let prevEnd = 0
          for (const span of res.redactions) {
            expect(span.start).toBeGreaterThanOrEqual(prevEnd)
            expect(span.end).toBeGreaterThan(span.start)
            expect(span.end).toBeLessThanOrEqual(text.length)
            prevEnd = span.end
          }
        },
      ),
      { numRuns: 100 },
    )
  })

  it("validates generated Luhn PNRs cleanly without throwing across arbitrary dates", () => {
    const syntheticPnrArb = fc
      .record({
        year: fc.integer({ min: 1920, max: 2024 }),
        month: fc.integer({ min: 1, max: 12 }),
        day: fc.integer({ min: 1, max: 28 }),
        serial: fc.constantFrom(238, 239, 980, 991),
        sep: fc.constantFrom<"-" | "+" | "">("-", ""),
      })
      .map(({ year, month, day, serial, sep }) => makeSyntheticPnr(year, month, day, serial, sep))

    fc.assert(
      fc.property(syntheticPnrArb, (pnr) => {
        const input = `Kundnummer ${pnr} registrerat.`
        const res = redact(input)
        expect(res.text).not.toContain(pnr)
        expect(restore(res.text, res.map)).toBe(input)
      }),
      { numRuns: 60 },
    )
  })
})

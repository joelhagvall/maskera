import {
  isOrganisationsnummer,
  isPersonnummerShape,
  isSamordningsnummerShape,
  type Redaction,
} from "@maskera/core"

/**
 * Personnummer-shaped strings that the redaction policy rejects because the
 * date is impossible. A mistyped Luhn digit is deliberately accepted by the
 * detector, so it must never produce this hint. The demo surfaces only values
 * whose date shape is invalid so the output card can explain why they stayed.
 *
 * The separator is required here even though the real detector treats it as
 * optional: a bare 10-digit run with an impossible date is usually an order or
 * customer number, not an attempted personnummer, and hinting on those would
 * cry wolf.
 */
const PNR_SHAPE = /\b(?:19|20)?\d{6}[-+]\d{4}\b/g

function ensureSortedRedactions(redactions: readonly Redaction[]): readonly Redaction[] {
  for (let i = 1; i < redactions.length; i++) {
    if (redactions[i].start < redactions[i - 1].start) {
      return [...redactions].sort((a, b) => a.start - b.start)
    }
  }
  return redactions
}

export function invalidPersonnummer(text: string, redactions: Redaction[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const sorted = ensureSortedRedactions(redactions)
  let rIdx = 0

  for (const m of text.matchAll(PNR_SHAPE)) {
    const value = m[0]
    if (
      isPersonnummerShape(value) ||
      isSamordningsnummerShape(value) ||
      isOrganisationsnummer(value)
    )
      continue
    const start = m.index
    const end = start + value.length
    // Covered by another detector (phone, bankgiro, IBAN, ...): it IS
    // masked, just under a different label, so there is nothing to explain.
    // Monotonic sweep over sorted redactions gives O(M + R) overlap checks.
    while (rIdx < sorted.length && sorted[rIdx].end <= start) {
      rIdx += 1
    }
    if (rIdx < sorted.length && sorted[rIdx].start < end) continue
    if (!seen.has(value)) {
      seen.add(value)
      out.push(value)
    }
  }
  return out
}

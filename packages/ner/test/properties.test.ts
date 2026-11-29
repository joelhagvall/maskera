import { type Detection, restore } from "@maskera/core"
import { describe, expect, it } from "vitest"
import {
  defaultLabelMap,
  type NerRecognizer,
  type RawToken,
  reconstruct,
  redactWithNer,
} from "../src/index"

/**
 * Deterministic xorshift32 PRNG for zero-dependency property/fuzz testing
 * without modifying packages/ner/package.json (which is locked in suiteSha256).
 */
function createRng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    return (state >>> 0) / 0x100000000
  }
}

function randomFiller(rng: () => number, minLen: number, maxLen: number): string {
  const alphabet = [
    "a",
    " ",
    "\n",
    "å",
    "ä",
    "ö",
    "😀",
    "🇸🇪",
    "e\u0301",
    "[NAMN_1]",
    "[PLATS_1]",
    "-",
    ".",
    ",",
  ] as const
  const len = minLen + Math.floor(rng() * (maxLen - minLen + 1))
  let out = ""
  for (let i = 0; i < len; i++) {
    out += alphabet[Math.floor(rng() * alphabet.length)]
  }
  return out
}

function createMockRecognizer(
  targets: Array<{ needle: string; label: "NAMN" | "PLATS" | "ORGANISATION" | "ADRESS" }>,
): NerRecognizer {
  return {
    ready: Promise.resolve(),
    async detect(text: string): Promise<Detection[]> {
      const out: Detection[] = []
      for (const t of targets) {
        let idx = text.indexOf(t.needle)
        while (idx !== -1) {
          out.push({
            start: idx,
            end: idx + t.needle.length,
            label: t.label,
            value: t.needle,
          })
          idx = text.indexOf(t.needle, idx + t.needle.length)
        }
      }
      return out
    },
  }
}

describe("maskera NER property-based invariants", () => {
  it("preserves exact roundtrip, non-overlap, and zero raw PII leak across 100 randomized Unicode/emoji/collision inputs", async () => {
    const rng = createRng(20261129)
    const recognizer = createMockRecognizer([
      { needle: "Anna Testsson", label: "NAMN" },
      { needle: "Testköping", label: "PLATS" },
      { needle: "Nordexempel AB", label: "ORGANISATION" },
      { needle: "Provgatan 12", label: "ADRESS" },
    ])

    for (let trial = 0; trial < 100; trial++) {
      const a = randomFiller(rng, 1, 20)
      const b = randomFiller(rng, 1, 20)
      const c = randomFiller(rng, 1, 20)
      const input = `${a} Anna Testsson bor på Provgatan 12 i Testköping ${b} jobbar hos Nordexempel AB ${c} 19900101-2385`
      const res = await redactWithNer(input, { recognizer })

      expect(res.text).not.toContain("Anna Testsson")
      expect(res.text).not.toContain("Provgatan 12")
      expect(res.text).not.toContain("Testköping")
      expect(res.text).not.toContain("Nordexempel AB")
      expect(res.text).not.toContain("19900101-2385")
      expect(restore(res.text, res.map)).toBe(input)

      let prevEnd = 0
      for (const span of res.redactions) {
        expect(span.start).toBeGreaterThanOrEqual(prevEnd)
        expect(span.end).toBeGreaterThan(span.start)
        expect(span.end).toBeLessThanOrEqual(input.length)
        prevEnd = span.end
      }
    }
  })

  it("handles adversarial out-of-bounds, empty, and NaN-score RawTokens in reconstruct without crashing", () => {
    const input = "😀 Anna Testsson bor på Provgatan 12 i Testköping."
    const hostileTokens: RawToken[] = [
      { entity: "B-PER", score: Number.NaN, word: "Anna" },
      { entity: "B-PER", score: 0.99, word: "" },
      { entity: "B-PER", score: 0.99, word: "##orphan" },
      { entity: "B-PER", score: 0.99, word: "Anna" },
      { entity: "I-PER", score: 0.99, word: "Test" },
      { entity: "I-PER", score: 0.99, word: "##sson" },
      { entity: "B-LOC", score: 0.99, word: "nonexistenttoken" },
    ]
    const detections = reconstruct(input, hostileTokens, defaultLabelMap, 0.5)
    for (const d of detections) {
      expect(d.start).toBeGreaterThanOrEqual(0)
      expect(d.end).toBeGreaterThan(d.start)
      expect(d.end).toBeLessThanOrEqual(input.length)
      expect(input.slice(d.start, d.end)).toBe(d.value)
    }
    expect(detections.some((d) => d.value === "Anna Testsson" && d.label === "NAMN")).toBe(true)
  })

  it("redacts entities placed across 10 KB multi-chunk documents deterministically", async () => {
    const recognizer = createMockRecognizer([{ needle: "Karin Exempel", label: "NAMN" }])
    const filler = "Detta är vanlig löptext utan känsliga uppgifter. ".repeat(140)
    const input = `${filler} Karin Exempel ${filler} 19900101-2385`
    const res = await redactWithNer(input, { recognizer })
    expect(res.text).not.toContain("Karin Exempel")
    expect(res.text).not.toContain("19900101-2385")
    expect(restore(res.text, res.map)).toBe(input)
  })
})

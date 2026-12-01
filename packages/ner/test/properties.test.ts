import { type Detection, restore } from "@maskera/core"
import { describe, expect, it } from "vitest"
import {
  defaultLabelMap,
  isWholeWord,
  locateTokenStream,
  type NerRecognizer,
  type RawToken,
  reconstruct,
  redactWithNer,
  splitPoint,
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

function createMulberryRng(seed: number) {
  let s = seed >>> 0
  return {
    next(): number {
      s = (s + 0x6d2b79f5) | 0
      let t = Math.imul(s ^ (s >>> 15), 1 | s)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 0x100000000
    },
    int(min: number, max: number): number {
      return min + Math.floor(this.next() * (max - min + 1))
    },
    pick<T>(items: readonly T[]): T {
      return items[this.int(0, items.length - 1)] as T
    },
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

// Official Skatteverket, PTS, and RFC 2606 synthetic test identifiers.
const SYNTHETIC_PNRS = ["19900101-2385", "19850601-2387", "19781101-2397", "19991201-2391"]
const SYNTHETIC_PHONES = ["070-174 06 58", "070-174 06 05", "+46 70 174 06 58"]
const SYNTHETIC_EMAILS = [
  "anna.testsson@example.com",
  "erik.lind@example.org",
  "maria.ek@example.net",
]
const SYNTHETIC_NAMES = ["Anna Lindqvist", "Erik Berg", "Maria Ekström", "Karl Sjöberg"]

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

  it("defaultLabelMap never allows bracket/placeholder smuggling on hostile group names (4,000 cases)", () => {
    const rng = createMulberryRng(0xbeef_0001)
    const alphabet = "abcXYZ123456789-_[]{}() \t\n/\\$*&^%#@!åäö"

    for (let i = 0; i < 4_000; i++) {
      const len = rng.int(0, 32)
      let raw = ""
      for (let j = 0; j < len; j++) {
        raw += alphabet[rng.int(0, alphabet.length - 1)]
      }
      const mapped = defaultLabelMap(raw)
      expect(mapped).not.toBeNull()
      if (mapped !== null) {
        expect(mapped).toMatch(/^[A-Z0-9-]+$/)
        expect(mapped).not.toContain("[")
        expect(mapped).not.toContain("]")
        expect(mapped).not.toContain("_")
      }
    }
  })

  it("splitPoint, locateTokenStream, reconstruct, and isWholeWord maintain strict offset invariants (4,000 cases)", () => {
    const rng = createMulberryRng(0xbeef_0002)
    const words = [
      "Anna",
      "Lindqvist",
      "bor",
      "i",
      "Stockholm",
      "och",
      "jobbar",
      "på",
      "Nordic",
      "Tech",
      "AB.",
      "Ring",
      "henne",
      "snart!",
      "Ångström",
      "Örebro,",
    ]
    const groups = ["PER", "LOC", "ORG", "ADR"] as const

    for (let i = 0; i < 4_000; i++) {
      const count = rng.int(2, 16)
      const chosen: string[] = []
      for (let w = 0; w < count; w++) {
        chosen.push(rng.pick(words))
      }
      const text = chosen.join(rng.pick([" ", "  ", "\n", ", "]))

      if (text.length >= 4) {
        const sp = splitPoint(text)
        expect(sp.leftEnd).toBeGreaterThan(0)
        expect(sp.leftEnd).toBeLessThan(text.length)
        expect(sp.rightStart).toBeGreaterThan(0)
        expect(sp.rightStart).toBeLessThanOrEqual(sp.leftEnd)
      }

      const rawTokens: RawToken[] = []
      let cursor = 0
      for (let w = 0; w < chosen.length; w++) {
        const word = chosen[w] as string
        const idx = text.indexOf(word, cursor)
        if (idx < 0) continue
        cursor = idx + word.length
        const entity = rng.next() < 0.35 ? `B-${rng.pick(groups)}` : "O"
        if (word.length > 4 && rng.next() < 0.5) {
          const split = rng.int(2, word.length - 2)
          rawTokens.push({
            word: word.slice(0, split),
            entity,
            score: 0.92,
            index: rawTokens.length + 1,
          })
          rawTokens.push({
            word: `##${word.slice(split)}`,
            entity: entity === "O" ? "O" : `I-${entity.slice(2)}`,
            score: 0.91,
            index: rawTokens.length + 1,
          })
        } else {
          rawTokens.push({
            word,
            entity,
            score: 0.93,
            index: rawTokens.length + 1,
          })
        }
      }

      const pieces = rawTokens.map((t) => t.word.replace(/^##/, ""))
      const spans = locateTokenStream(text, pieces)
      if (spans !== null) {
        expect(spans).toHaveLength(pieces.length)
        let prev = 0
        for (let idx = 0; idx < spans.length; idx++) {
          const span = spans[idx]
          if (!span) continue
          expect(span.start).toBeGreaterThanOrEqual(prev)
          expect(span.end).toBeLessThanOrEqual(text.length)
          expect(span.end).toBeGreaterThanOrEqual(span.start)
          prev = span.end
        }
      }

      const enriched: RawToken[] = rawTokens.map((tok, idx) => {
        const span = spans?.[idx]
        return span ? { ...tok, start: span.start, end: span.end } : tok
      })

      const detections = reconstruct(text, enriched, defaultLabelMap, 0.5)
      for (const d of detections) {
        expect(d.start).toBeGreaterThanOrEqual(0)
        expect(d.end).toBeLessThanOrEqual(text.length)
        expect(d.end).toBeGreaterThan(d.start)
        expect(text.slice(d.start, d.end)).toBe(d.value)
        expect(typeof isWholeWord(text, d.start, d.end)).toBe("boolean")
      }
    }
  }, 20_000)

  it("redactWithNer preserves rule authority, zero leaks, and linear performance under overlapping spans (4,000 cases)", async () => {
    const rng = createMulberryRng(0xbeef_0003)

    for (let i = 0; i < 4_000; i++) {
      const name = rng.pick(SYNTHETIC_NAMES)
      const pnr = rng.pick(SYNTHETIC_PNRS)
      const phone = rng.pick(SYNTHETIC_PHONES)
      const email = rng.pick(SYNTHETIC_EMAILS)
      const input = `Kontakt ${name} (${pnr}), tel ${phone}, epost ${email}. Hälsningar ${name.split(" ")[0]}.`

      const nameStart = input.indexOf(name)
      const pnrStart = input.indexOf(pnr)
      const emailStart = input.indexOf(email)

      const noisyDetections = [
        {
          start: nameStart,
          end: nameStart + name.length,
          value: name,
          label: "NAMN" as const,
        },
        {
          start: Math.max(0, nameStart),
          end: Math.min(input.length, pnrStart + pnr.length),
          value: input.slice(Math.max(0, nameStart), Math.min(input.length, pnrStart + pnr.length)),
          label: "NAMN" as const,
        },
        {
          start: Math.max(0, emailStart - 6),
          end: Math.min(input.length, emailStart + email.length),
          value: input.slice(
            Math.max(0, emailStart - 6),
            Math.min(input.length, emailStart + email.length),
          ),
          label: "ORGANISATION" as const,
        },
      ]

      const recognizer: NerRecognizer = {
        ready: Promise.resolve(),
        async detect() {
          return noisyDetections
        },
      }

      const res = await redactWithNer(input, { recognizer })

      expect(res.text).not.toContain(pnr)
      expect(res.text).not.toContain(phone)
      expect(res.text).not.toContain(email)
      expect(res.text).not.toContain(name)

      const labels = new Set(res.redactions.map((r) => r.label))
      expect(labels.has("PERSONNUMMER")).toBe(true)
      expect(labels.has("TELEFON")).toBe(true)
      expect(labels.has("EPOST")).toBe(true)

      let prevEnd = 0
      for (const r of res.redactions) {
        expect(r.start).toBeGreaterThanOrEqual(prevEnd)
        expect(r.end).toBeGreaterThan(r.start)
        expect(r.end).toBeLessThanOrEqual(input.length)
        expect(input.slice(r.start, r.end)).toBe(r.value)
        prevEnd = r.end
      }
    }

    const bigDump = Array.from({ length: 1_000 }, (_, idx) => `u${idx}@example.com`).join(" ")
    const wideRecognizer: NerRecognizer = {
      ready: Promise.resolve(),
      async detect(text) {
        return Array.from({ length: 10 }, () => ({
          start: 0,
          end: text.length,
          value: text,
          label: "NAMN" as const,
        }))
      },
    }
    const t0 = performance.now()
    const bigRes = await redactWithNer(bigDump, { recognizer: wideRecognizer })
    const elapsedMs = performance.now() - t0
    expect(bigRes.redactions.length).toBeGreaterThanOrEqual(1_000)
    expect(elapsedMs).toBeLessThan(1_000)
  }, 20_000)
})

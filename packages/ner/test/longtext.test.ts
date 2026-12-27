import { describe, expect, it, vi } from "vitest"
import { createNerRecognizer, type RawToken } from "../src/index"

// BERT's positional embeddings stop at 512 tokens; unchunked long inputs make
// the ONNX runtime throw and the whole redaction fail. detect() must split
// long text with an overlap so entities at a seam still come out whole, and
// positions must stay correct in the original string.

let calls: string[] = []

const makeTokens = (chunk: string): RawToken[] => {
  const out: RawToken[] = []
  const re = /\b(Nils Åberg|Anna|Erik)\b/g
  let m = re.exec(chunk)
  let index = 1
  while (m) {
    const words = (m[1] ?? "").split(" ")
    for (let w = 0; w < words.length; w++) {
      out.push({
        entity: w === 0 ? "B-PER" : "I-PER",
        word: words[w] as string,
        index: index + w,
        score: 0.99,
      })
    }
    index += 10
    m = re.exec(chunk)
  }
  return out
}

vi.mock("@huggingface/transformers", () => ({
  env: {},
  pipeline: async () => {
    const pipe = async (chunk: string) => {
      calls.push(chunk)
      return makeTokens(chunk)
    }
    // ~4 chars per token, like ordinary Swedish prose
    pipe.tokenizer = { encode: (s: string) => new Array(Math.ceil(s.length / 4) + 2).fill(0) }
    return pipe
  },
}))

describe("long-text chunking", () => {
  it("splits over-limit input, keeps absolute positions, dedupes the seam", async () => {
    calls = []
    const filler = "helt vanlig text utan innehåll som fyller ut dokumentet ordentligt. "
    const text = `Erik skrev början. ${filler.repeat(40)}Nils Åberg står vid sömmen. ${filler.repeat(40)}Till sist svarade Anna direkt.`

    const out = await createNerRecognizer().detect(text)

    expect(calls.length).toBeGreaterThan(1) // chunking actually happened
    const values = out.map((d) => d.value)
    expect(values).toContain("Erik")
    expect(values).toContain("Nils Åberg")
    expect(values).toContain("Anna")
    // no duplicate spans from the overlap zone
    const keys = out.map((d) => `${d.start}:${d.end}`)
    expect(new Set(keys).size).toBe(keys.length)
    // every detection maps back to the exact original slice
    for (const d of out) {
      expect(text.slice(d.start, d.end)).toBe(d.value)
    }
  })

  it("short input stays a single model call", async () => {
    calls = []
    const out = await createNerRecognizer().detect("Anna skriver kort.")
    expect(calls.length).toBe(1)
    expect(out.map((d) => d.value)).toEqual(["Anna"])
  })

  it("reuses cached lines on single-newline tail edits without splitting wrapped names or abbreviations", async () => {
    const rec = createNerRecognizer()
    const lines = Array.from(
      { length: 30 },
      (_, i) => `Rad ${i}: Kontakta Anna i Uppsala angående ärendet idag.`,
    )
    const doc = lines.join("\n")
    const edited = [...lines.slice(0, 29), "Rad 29: Kontakta Erik i Malmö idag."].join("\n")

    calls = []
    const first = await rec.detect(doc)
    expect(first.length).toBe(30)
    expect(calls.length).toBe(30)

    calls = []
    const second = await rec.detect(edited)
    expect(second.length).toBe(30)
    // Only the edited tail line runs through the model; the 29 unchanged lines hit spanCache.
    expect(calls.length).toBe(1)
    expect(calls[0]).toContain("Erik")

    // Mid-sentence and abbreviation line breaks stay joined so cross-line entities survive.
    const wrapped = `${"Fyllnadstext utan avslutning på raden ".repeat(12)}Kontakta Dr.\nNils Åberg om ärendet.`
    calls = []
    const wrappedOut = await rec.detect(wrapped)
    expect(calls.length).toBe(1)
    expect(wrappedOut.map((d) => d.value)).toContain("Nils Åberg")
  })

  it("keeps the lines of an ordinary paragraph together so the model sees their context", async () => {
    // A chat log: "Anetta:" on its own line reads as a name only next to the other lines.
    const chat = Array.from(
      { length: 16 },
      (_, i) => `Anna: Hej allihopa, det här är inlägg ${i} om mötet.`,
    )
    const doc = chat.join("\n")
    expect(doc.length).toBeGreaterThan(400)
    expect(doc.length).toBeLessThan(1_200)
    calls = []
    expect(await createNerRecognizer().detect(doc)).toHaveLength(16)
    expect(calls).toEqual([doc])
  })

  it("runs the model only on the edited paragraph of a very long document", async () => {
    const rec = createNerRecognizer()
    const paragraphs = Array.from(
      { length: 2_000 },
      (_, i) => `Avsnitt ${i}: Anna gick igenom avtalet med kunden i Uppsala.`,
    )
    calls = []
    expect(await rec.detect(paragraphs.join("\n\n"))).toHaveLength(2_000)
    expect(calls.length).toBe(2_000)

    paragraphs[1_000] = "Avsnitt 1000: Erik gick igenom avtalet med kunden i Malmö."
    calls = []
    expect(await rec.detect(paragraphs.join("\n\n"))).toHaveLength(2_000)
    expect(calls).toEqual([paragraphs[1_000]])
  })

  it("evicts old documents by span count, not only by number of entries", async () => {
    const rec = createNerRecognizer()
    const doc = (n: number) =>
      Array.from({ length: 200 }, (_, i) => `Lista ${n}.${i}: ${"Anna ".repeat(100)}`).join("\n\n")
    const DOCS = 12 // 20 000 names each, cached once per paragraph and once per document
    for (let n = 0; n < DOCS; n++) expect(await rec.detect(doc(n))).toHaveLength(20_000)

    calls = []
    await rec.detect(doc(DOCS - 1))
    expect(calls).toEqual([])
    await rec.detect(doc(0))
    expect(calls.length).toBe(200)
  })
})
// The no-tokenizer fallback (single pass, previous behaviour) is covered by
// denylist.test.ts, whose mocked pipeline has no .tokenizer.

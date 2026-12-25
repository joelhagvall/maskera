import { beforeEach, describe, expect, it, vi } from "vitest"
import { createNerRecognizer } from "../src/index"

const NAMES = ["Anna", "Erik", "Nora", "Bo", "Åsa"]
const FILLER = ["texten", "handlar", "om", "ärendet", "och", "mötet", "idag", "enligt", "listan"]

/** Every row sent to the model, and the number of batches they went in. */
let rows: string[] = []
let batches: string[][] = []

const transformers = vi.hoisted(() => ({
  env: {} as Record<string, unknown>,
  pipeline: vi.fn(),
  Tensor: class {
    constructor(
      readonly type: string,
      readonly data: BigInt64Array,
      readonly dims: number[],
    ) {}
  },
}))
vi.mock("@huggingface/transformers", () => transformers)

const vocab = ["[PAD]", "[CLS]", "[SEP]"]
const ids = new Map<string, number>()
const idOf = (word: string): number => {
  let id = ids.get(word)
  if (id === undefined) {
    id = vocab.push(word) - 1
    ids.set(word, id)
  }
  return id
}

type FakeInputs = { input_ids: { data: BigInt64Array; dims: number[] } }

beforeEach(() => {
  rows = []
  batches = []
  transformers.pipeline.mockImplementation(async () => {
    const tokenizer = {
      pad_token_id: 0,
      encode: (s: string) => [1, ...(s.match(/[\p{L}\d]+|[^\s\p{L}\d]/gu) ?? []).map(idOf), 2],
      decode: (tokens: number[]) => tokens.map((id) => (id <= 2 ? "" : vocab[id])).join(""),
    }
    const model = async ({ input_ids }: FakeInputs) => {
      const [bs, seq] = input_ids.dims as [number, number]
      const data = new Float32Array(bs * seq * 2)
      const batch: string[] = []
      for (let b = 0; b < bs; b++) {
        const words: string[] = []
        for (let j = 0; j < seq; j++) {
          const id = Number(input_ids.data[b * seq + j])
          const word = id > 2 ? (vocab[id] as string) : ""
          if (word) words.push(word)
          data[(b * seq + j) * 2 + (NAMES.includes(word) ? 1 : 0)] = 8
        }
        batch.push(words.join(" "))
      }
      rows.push(...batch)
      batches.push(batch)
      return { logits: { dims: [bs, seq, 2], data } }
    }
    const config = { id2label: { 0: "O", 1: "B-PER" }, pad_token_id: 0 }
    const pipe = async () => {
      throw new Error("the direct model path should be used")
    }
    return Object.assign(pipe, { tokenizer, model: Object.assign(model, { config }) })
  })
})

function randomDocument(seed: number): string {
  let state = seed >>> 0
  const next = (n: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return Math.floor((state / 0x100000000) * n)
  }
  const word = () => (next(6) === 0 ? NAMES[next(NAMES.length)] : FILLER[next(FILLER.length)])
  const words = (n: number) => Array.from({ length: n }, word).join(" ")
  // Around the limits the chunker cuts at: 32, 1 200, 1 920 and 2 400 characters, 480 and 960 tokens.
  const sizes = [1, 3, 5, 6, 40, 180, 200, 320, 400, 478, 482, 700, 958, 970, 1500]
  const repeated = `${words(12)}.`
  const paragraphs = Array.from({ length: 2 + next(9) }, () => {
    const size = sizes[next(sizes.length)] as number
    switch (next(4)) {
      case 0:
        return repeated
      case 1: // CSV-like lines
        return Array.from({ length: 1 + size / 5 }, () => words(5).replaceAll(" ", ";")).join("\n")
      case 2: // sentences on lines of their own
        return Array.from({ length: 1 + size / 10 }, () => `${words(10)}.`).join("\n")
      default:
        return `${words(size)}.`
    }
  })
  const text = paragraphs.join(next(3) === 0 ? "\n \n\n" : "\n\n")
  return next(3) === 0 ? text.replaceAll("\n", "\r\n") : text
}

describe("detect() progress", () => {
  it("sends the same batches and finds the same values as without a progress callback", async () => {
    let longest = 0
    let found = 0
    for (let seed = 1; seed <= 60; seed++) {
      const text = randomDocument(seed)
      batches = []
      const plain = await createNerRecognizer().detect(text)
      const plainBatches = batches

      batches = []
      const steps: number[] = []
      const watched = await createNerRecognizer().detect(text, {
        onProgress: (analyzed, total) => {
          expect(total).toBe(text.length)
          expect(steps.length + 1).toBe(batches.length)
          steps.push(analyzed)
        },
      })
      expect(watched).toEqual(plain)
      expect(batches).toEqual(plainBatches)
      expect(steps).toHaveLength(batches.length)
      expect(steps).toEqual([...steps].sort((a, b) => a - b))
      expect(steps.at(-1)).toBeLessThanOrEqual(text.length)
      longest = Math.max(longest, batches.length)
      found += watched.length
    }
    expect(found).toBeGreaterThan(1000)
    expect(longest).toBeGreaterThan(5)
  })

  it("rejects when the callback throws, and a new run only sends what was not finished", async () => {
    let stoppedMidway = 0
    for (let seed = 1; seed <= 60; seed++) {
      const text = randomDocument(seed)
      batches = []
      rows = []
      const expected = await createNerRecognizer().detect(text)
      const allRows = [...rows]
      if (batches.length < 3) continue
      stoppedMidway += 1

      const recognizer = createNerRecognizer()
      const stopAfter = 1 + (seed % (batches.length - 1))
      batches = []
      rows = []
      let steps = 0
      const run = recognizer.detect(text, {
        onProgress: () => {
          steps += 1
          if (steps === stopAfter) throw new Error("dropped")
        },
      })
      await expect(run).rejects.toThrow("dropped")
      expect(batches).toHaveLength(stopAfter)

      expect(await recognizer.detect(text)).toEqual(expected)
      expect([...rows].sort()).toEqual(allRows.sort())
    }
    expect(stoppedMidway).toBeGreaterThan(20)
  })

  it("stopping one run leaves a run that shares its batches complete", async () => {
    const text = randomDocument(7)
    const other = `${randomDocument(8)}\n\n${text}`
    const expected = await createNerRecognizer().detect(other)

    const recognizer = createNerRecognizer()
    const [dropped, kept] = await Promise.allSettled([
      recognizer.detect(text, {
        onProgress: () => {
          throw new Error("dropped")
        },
      }),
      recognizer.detect(other),
    ])
    expect(dropped.status).toBe("rejected")
    expect(kept).toEqual({ status: "fulfilled", value: expected })
    expect(await recognizer.detect(text)).toEqual(await createNerRecognizer().detect(text))
  })
})

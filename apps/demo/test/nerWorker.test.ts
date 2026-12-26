import { createNerRecognizer, redactWithNer } from "maskera"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ruleDetectors } from "../src/detectors"
import type { NerWorkerMsg, NerWorkerRequest } from "../src/ner.worker"
import { WORKER_SILENCE_TIMEOUT_MS } from "../src/useSwedishNer"

const NAMES = ["Anna", "Erik", "Nora", "Bo", "Åsa"]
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

/** Model work so far, in tokens, and the clock that only this work moves. */
let modelTokens = 0
let msPerToken = 0
let clock = 0
let failFromToken = Number.POSITIVE_INFINITY
let onModelRun: () => void = () => {}

const transformers = vi.hoisted(() => ({
  env: { cacheKey: "transformers-cache", backends: {} } as Record<string, unknown>,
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
vi.mock("../src/model-integrity", () => ({
  createVerifiedFetch: ({ baseFetch }: { baseFetch: typeof fetch }) => baseFetch,
  loadVerifiedModelFiles: async () => new Map(),
}))

// The clock here is simulated. A test that is cut off keeps running and disturbs the next one.
vi.setConfig({ testTimeout: 60_000 })

type FakeInputs = { input_ids: { data: BigInt64Array; dims: number[] } }
type Posted = { at: number; tokens: number; msg: NerWorkerMsg }

let posted: Posted[] = []
let onPosted: () => void = () => {}
let send: (request: NerWorkerRequest) => void

/** Starts a new worker module with an empty recognizer. */
async function startWorker(): Promise<void> {
  vi.resetModules()
  posted = []
  await import("../src/ner.worker")
  await vi.waitFor(() => expect(posted.map((p) => p.msg.type)).toContain("ready"))
  const { onmessage } = globalThis.self as unknown as {
    onmessage: (event: { data: NerWorkerRequest }) => void
  }
  send = (data) => onmessage({ data })
}

const resultFor = (id: number) =>
  new Promise<Extract<NerWorkerMsg, { type: "result" }>>((resolve) => {
    onPosted = () => {
      const msg = posted.at(-1)?.msg
      if (msg?.type === "result" && msg.id === id) resolve(msg)
    }
  })

/** Sends a text and drops the run once the model has run `modelRuns` times. */
async function sendAndDrop(id: number, text: string, modelRuns: number) {
  let left = modelRuns
  // Delivered as in a browser: only when the worker hands control back to the event loop.
  onModelRun = () => {
    if (--left === 0) setImmediate(() => send({ type: "cancel", id }))
  }
  const result = resultFor(id)
  send({ id, text })
  const answer = await result
  onModelRun = () => {}
  return answer
}

/**
 * One message per turn of the event loop, in the order sent, as in a browser. Node's own
 * channel empties itself first and would keep every other message waiting.
 */
class BrowserMessageChannel {
  readonly port1: { onmessage: (() => void) | null } = { onmessage: null }
  readonly port2 = { postMessage: () => void setImmediate(() => this.port1.onmessage?.()) }
}

beforeEach(() => {
  vi.stubGlobal("MessageChannel", BrowserMessageChannel)
  modelTokens = 0
  msPerToken = 0
  clock = 0
  failFromToken = Number.POSITIVE_INFINITY
  onModelRun = () => {}
  const workerScope = {}
  vi.stubGlobal("self", workerScope)
  vi.stubGlobal("postMessage", (msg: NerWorkerMsg) => {
    posted.push({ at: clock, tokens: modelTokens, msg })
    onPosted()
  })
  vi.spyOn(performance, "now").mockImplementation(() => clock)
  transformers.pipeline.mockImplementation(async () => {
    const tokenizer = {
      pad_token_id: 0,
      encode: (s: string) => [1, ...(s.match(/[\p{L}\d]+|[^\s\p{L}\d]/gu) ?? []).map(idOf), 2],
      decode: (tokens: number[]) => tokens.map((id) => (id <= 2 ? "" : vocab[id])).join(""),
    }
    const model = async ({ input_ids }: FakeInputs) => {
      const [bs, seq] = input_ids.dims as [number, number]
      if (modelTokens >= failFromToken) throw new Error("model failed")
      modelTokens += bs * seq
      onModelRun()
      clock += bs * seq * msPerToken
      const data = new Float32Array(bs * seq * 2)
      for (let i = 0; i < bs * seq; i++) {
        data[i * 2 + (NAMES.includes(vocab[Number(input_ids.data[i])] ?? "") ? 1 : 0)] = 8
      }
      return { logits: { dims: [bs, seq, 2], data } }
    }
    const config = { id2label: { 0: "O", 1: "B-PER" }, pad_token_id: 0 }
    const pipe = async () => {
      throw new Error("the direct model path should be used")
    }
    return Object.assign(pipe, { tokenizer, model: Object.assign(model, { config }) })
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const sentence = (i: number) =>
  `${NAMES[i % 5]} skrev om ärende ${i} och väntar på svar från handläggaren.`
const join = (chars: number, separator: string, row = sentence) => {
  const rows: string[] = []
  for (let i = 0, length = 0; length < chars; i++) {
    rows.push(row(i))
    length += rows[i].length + separator.length
  }
  return rows.join(separator)
}
const SHAPES: Record<string, (chars: number) => string> = {
  "short paragraphs": (n) => join(n, "\n\n"),
  "one line per sentence": (n) => join(n, "\n"),
  "one line per sentence, CRLF": (n) => join(n, "\r\n"),
  "a table": (n) => join(n, "\n", (i) => `${NAMES[i % 5]};${i};Lund;kontor ${i % 7}`),
  "one block": (n) => join(n, " "),
}

describe("NER worker with a long text", () => {
  // One processor thread measured in Chromium: 40,000 characters in 45 s. Tables take about
  // twice as long per character. The slow phone is a guess: six times slower.
  const DEVICES = [
    { device: "one thread", msPerChar: 1.13, silence: 15_000 },
    { device: "slow phone", msPerChar: 7, silence: 25_000 },
  ]
  const CASES = DEVICES.flatMap((device) =>
    Object.entries(SHAPES).map(([name, make]) => ({ ...device, name, make })),
  )

  it.each(CASES)(
    "never stays silent long enough to be taken for stuck: $device, $name",
    async ({ msPerChar, silence, make }) => {
      const text = make(50_000)
      await startWorker()
      send({ id: 1, text })
      await resultFor(1)
      const wholeText = modelTokens

      msPerToken = (msPerChar * text.length) / wholeText
      await startWorker()
      const start = { at: clock, tokens: modelTokens }
      posted = []
      send({ id: 1, text })
      const result = await resultFor(1)
      expect(result.ok).toBe(true)
      expect(clock - start.at).toBeGreaterThan(WORKER_SILENCE_TIMEOUT_MS)

      let quietSince = start.at
      let longestSilence = 0
      for (const { at } of posted) {
        longestSilence = Math.max(longestSilence, at - quietSince)
        quietSince = at
      }
      expect(longestSilence).toBeLessThan(silence)

      const percents = posted.flatMap(({ msg }) =>
        msg.type === "job-progress" ? [msg.percent] : [],
      )
      expect(percents).toEqual([...percents].sort((a, b) => a - b))
      expect(percents.at(-1)).toBeLessThan(100)
    },
  )

  it.each(Object.entries(SHAPES))("repeats little model work: %s", async (name, make) => {
    const text = make(35_000)
    await createNerRecognizer().detect(text)
    const inOneGo = modelTokens

    modelTokens = 0
    msPerToken = (1.13 * text.length) / inOneGo
    await startWorker()
    send({ id: 1, text })
    await resultFor(1)
    const atMost = name === "short paragraphs" ? 1.01 : name.startsWith("one line") ? 1.05 : 1.3
    expect(modelTokens / inOneGo).toBeLessThan(atMost)
  })

  it("remembers every paragraph of a very long file", async () => {
    // More paragraphs than the recognizer keeps by default.
    const text = Array.from(
      { length: 17_000 },
      (_, i) => `Rad ${i} om ett kort svar till oss.`,
    ).join("\n\n")
    await createNerRecognizer().detect(text)
    const inOneGo = modelTokens

    modelTokens = 0
    msPerToken = (0.3 * text.length) / inOneGo
    await startWorker()
    send({ id: 1, text })
    expect((await resultFor(1)).ok).toBe(true)
    expect(modelTokens / inOneGo).toBeLessThan(1.01)
  })

  it("answers exactly as one pass over the whole text, also after dropped runs and edits", async () => {
    let seed = 20261225
    const next = (n: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return Math.floor((seed / 2 ** 32) * n)
    }
    const separators = [" ", " ", "\n", "\n\n", "\r\n", "\r\n\r\n", "\n \t\n", ";", "", "\n\n\n"]
    const piece = () => {
      const row = next(9) === 0 ? "Hej" : next(5) === 0 ? "文".repeat(40) : sentence(next(400))
      return next(12) === 0 ? row.replaceAll(".", "") : row
    }
    await startWorker()
    let id = 0
    for (let round = 0; round < 12; round++) {
      let text = ""
      const usual = separators[next(separators.length)]
      for (const length = 2_000 + next(24_000); text.length < length; ) {
        text += piece() + (next(8) === 0 ? separators[next(separators.length)] : usual)
      }
      for (const input of [text, `Bo skrev detta.\n\n${text}`, `${text} Hälsar Åsa`]) {
        await sendAndDrop(++id, input, 1 + next(6))
        send({ id: ++id, text: input })
        const answer = await resultFor(id)
        const expected = await redactWithNer(input, {
          recognizer: createNerRecognizer(),
          detectors: ruleDetectors,
        })
        expect(answer).toMatchObject({
          ok: true,
          text: expected.text,
          map: expected.map,
          redactions: expected.redactions,
        })
      }
    }
  })

  it("drops a run when it is told to, and the next run reuses what was finished", async () => {
    const text = SHAPES["short paragraphs"](60_000)
    await createNerRecognizer().detect(text)
    const inOneGo = modelTokens

    modelTokens = 0
    await startWorker()
    for (let id = 1; id <= 10; id++) {
      expect((await sendAndDrop(id, `${text} och ${id}`, 3)).ok).toBe(false)
    }
    send({ id: 11, text: `${text} klart` })
    expect((await resultFor(11)).ok).toBe(true)
    expect(modelTokens / inOneGo).toBeLessThan(1.01)
  })

  it("fails the run when the model fails halfway, and answers the next one", async () => {
    const text = SHAPES["short paragraphs"](20_000)
    await startWorker()
    failFromToken = modelTokens + 1_000
    send({ id: 1, text })
    expect(await resultFor(1)).toEqual({ type: "result", id: 1, ok: false })

    failFromToken = Number.POSITIVE_INFINITY
    send({ id: 2, text })
    expect((await resultFor(2)).ok).toBe(true)
  })
})

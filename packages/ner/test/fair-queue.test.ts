import { beforeEach, describe, expect, it, vi } from "vitest"
import { createNerRecognizer, type NerRecognizer } from "../src/index"

const transformers = vi.hoisted(() => ({
  env: {} as Record<string, unknown>,
  pipeline: vi.fn(),
  Tensor: class {
    readonly type: string
    readonly data: BigInt64Array
    readonly dims: number[]
    constructor(type: string, data: BigInt64Array, dims: number[]) {
      this.type = type
      this.data = data
      this.dims = dims
    }
  },
}))
vi.mock("@huggingface/transformers", () => transformers)

// These tests count model runs, never time. One that is cut off keeps running and disturbs the next.
vi.setConfig({ testTimeout: 60_000 })

const MAX_BATCH_SIZE = 12
const MAX_BATCH_TOKENS = 1024
const NAME_ID = 9
/** A run that contains this id throws. */
const BROKEN_ID = 8

/** Texts are space separated `w<id>` words; the mock model sees each id as one token. */
let nextId = 10
const words = (n: number) => Array.from({ length: n }, () => `w${nextId++}`).join(" ")
const tokens = (text: string) => text.split(/\s+/).length + 2

/** Every model run, as the texts it got. `onRun` acts while a run is in flight. */
let runs: string[][] = []
let onRun: (run: number, texts: string[]) => void = () => {}

beforeEach(() => {
  runs = []
  onRun = () => {}
  nextId = 10
  transformers.pipeline.mockImplementation(async () => {
    const tokenizer = {
      pad_token_id: 0,
      encode: (s: string) => [
        1,
        ...s
          .split(/\s+/)
          .filter(Boolean)
          .map((w) => Number(w.slice(1))),
        2,
      ],
      decode: (ids: number[]) => ids.map((id) => (id > 2 ? `w${id}` : "")).join(""),
    }
    const model = async (inputs: { input_ids: { data: BigInt64Array; dims: number[] } }) => {
      const { data, dims } = inputs.input_ids
      const [rows = 0, cols = 0] = dims
      const logits = new Float32Array(rows * cols * 2)
      const texts: string[] = []
      for (let r = 0; r < rows; r++) {
        const row = [...data.subarray(r * cols, (r + 1) * cols)].map(Number)
        texts.push(
          row
            .filter((id) => id > 2)
            .map((id) => `w${id}`)
            .join(" "),
        )
        row.forEach((id, c) => {
          logits[(r * cols + c) * 2 + (id === NAME_ID ? 1 : 0)] = 8
        })
      }
      runs.push(texts)
      onRun(runs.length, texts)
      await new Promise((resolve) => setImmediate(resolve))
      if (data.includes(BigInt(BROKEN_ID))) throw new Error("model run failed")
      return { logits: { data: logits, dims: [rows, cols, 2] } }
    }
    return Object.assign(async () => [], {
      tokenizer,
      model: Object.assign(model, { config: { id2label: { 0: "O", 1: "B-PER" } } }),
    })
  })
})

const load = async (): Promise<NerRecognizer> => {
  const recognizer = createNerRecognizer()
  await recognizer.ready
  return recognizer
}

/** The batches one uninterrupted wave of texts must form: shortest first, then cut greedily. */
const wave = (texts: readonly string[]): string[][] => {
  const sorted = [...texts].sort((a, b) => tokens(a) - tokens(b))
  const out: string[][] = []
  for (const text of sorted) {
    const batch = out.at(-1)
    const first = batch?.[0]
    const n = tokens(text)
    if (
      batch &&
      first !== undefined &&
      batch.length < MAX_BATCH_SIZE &&
      n <= Math.ceil(tokens(first) * 1.25) &&
      n * (batch.length + 1) <= MAX_BATCH_TOKENS
    )
      batch.push(text)
    else out.push([text])
  }
  return out
}

/** Seeded number generator: `rnd(n)` is an integer from 0 up to n. */
const seeded = (seed: number) => {
  let s = Math.imul(seed, 0x9e3779b1)
  return (n: number) => {
    s = (Math.imul(s, 69069) + 1) >>> 0
    return Math.floor((s / 2 ** 32) * n)
  }
}

/**
 * The queue before callers existed: run everything that waits as one wave, then take what
 * arrived meanwhile. `arrivals[k]` are the calls, as lists of paragraphs, made during run k.
 */
const firstComeFirstServed = (arrivals: readonly string[][][]) => {
  const out: string[][] = []
  const known = new Set<string>()
  const seen = { late: 0, repeated: 0 }
  let queue: string[] = []
  const arrive = (run: number) => {
    for (const text of (arrivals[run] ?? []).flat()) {
      if (known.has(text)) seen.repeated++
      else queue.push(text)
    }
  }
  arrive(0)
  while (queue.length) {
    const fresh = new Set(queue.filter((text) => !known.has(text)))
    seen.repeated += queue.length - fresh.size
    queue = []
    const batches = wave([...fresh])
    batches.forEach((batch, i) => {
      out.push(batch)
      const before = queue.length
      arrive(out.length)
      if (i < batches.length - 1) seen.late += queue.length - before
      for (const text of batch) known.add(text)
    })
  }
  return { out, seen }
}

const heavyParagraphs = (n = 120) =>
  Array.from({ length: n }, (_, i) => words(90 + ((i * 37) % 60)))

describe("batches of a caller that is alone", () => {
  it("cuts one long document exactly like one wave", async () => {
    const paragraphs = Array.from({ length: 70 }, (_, i) => words(12 + ((i * 53) % 200)))
    const recognizer = await load()
    await recognizer.detect(paragraphs.join("\n\n"))
    expect(runs.length).toBeGreaterThan(8)
    expect(runs).toEqual(wave(paragraphs))
  })

  it("cuts calls that are made together exactly like one wave", async () => {
    const texts = Array.from({ length: 64 }, (_, i) => words(5 + ((i * 29) % 90)))
    const recognizer = await load()
    await Promise.all(texts.map((t) => recognizer.detect(t)))
    expect(runs).toEqual(wave(texts))
  })

  it("keeps follow-up calls of the same caller for its next wave", async () => {
    const texts = Array.from({ length: 40 }, (_, i) => words(20 + ((i * 31) % 120)))
    const followUps = new Map(texts.map((t, i) => [t, words(10 + (i % 7))]))
    const followUp = (t: string) => followUps.get(t) as string
    const recognizer = await load()
    const caller = {}
    await Promise.all(
      texts.map(async (t) => {
        await recognizer.detect(t, { caller })
        await recognizer.detect(followUp(t), { caller })
      }),
    )
    const first = wave(texts)
    // The last run of the first wave answers after the second wave is cut, so its
    // follow-ups form a third.
    const second = wave(first.slice(0, -1).flat().map(followUp))
    const third = wave((first.at(-1) ?? []).map(followUp))
    expect(runs).toEqual([...first, ...second, ...third])
  })
})

describe("calls without a caller", () => {
  it("run in the same batches and order as before callers existed", async () => {
    const total = { runs: 0, late: 0, repeated: 0, waves: 0 }
    for (let seed = 1; seed <= 150; seed++) {
      runs = []
      const rnd = seeded(seed)
      const pool: string[] = []
      const call = () =>
        Array.from({ length: rnd(3) ? 1 + rnd(3) : 1 + rnd(30) }, () => {
          const old = pool[rnd(pool.length)]
          if (old && !rnd(5)) return old
          const text = words(12 + rnd(rnd(2) ? 30 : 200))
          pool.push(text)
          return text
        })
      const arrivals = Array.from({ length: 1 + rnd(12) }, (_, i) =>
        Array.from({ length: i ? rnd(4) : 1 + rnd(20) }, call),
      )
      const recognizer = await load()
      const jobs: Promise<unknown>[] = []
      const issue = (run: number) => {
        for (const paragraphs of arrivals[run] ?? [])
          jobs.push(recognizer.detect(paragraphs.join("\n\n")))
      }
      onRun = issue
      issue(0)
      for (let i = 0; i < jobs.length; i++) await jobs[i]
      const expected = firstComeFirstServed(arrivals)
      expect(runs, `seed ${seed}`).toEqual(expected.out)
      total.runs += runs.length
      total.late += expected.seen.late
      total.repeated += expected.seen.repeated
      if (runs.length > 1) total.waves++
    }
    // The patterns that could tell the two queues apart did occur.
    expect(total.runs).toBeGreaterThan(1000)
    expect(total.late).toBeGreaterThan(1000)
    expect(total.repeated).toBeGreaterThan(300)
    expect(total.waves).toBeGreaterThan(100)
  })
})

describe("overlapping callers", () => {
  it.each([
    ["the long job has no caller", undefined, {}],
    ["the short text has no caller", {}, undefined],
    ["both have one", {}, {}],
  ])("answers a short text two runs after it arrives behind a long job, %s", async (_, a, b) => {
    const recognizer = await load()
    const short = `${words(10)} w${NAME_ID}`
    let answeredAfter = 0
    let small: Promise<void> | undefined
    onRun = (run) => {
      if (run !== 1) return
      small = recognizer.detect(short, { caller: b }).then((found) => {
        expect(found.map((d) => d.value)).toEqual([`w${NAME_ID}`])
        answeredAfter = runs.length
      })
    }
    await Promise.all(heavyParagraphs().map((p) => recognizer.detect(p, { caller: a })))
    await small
    expect(runs.length).toBeGreaterThan(8)
    expect(answeredAfter).toBeLessThanOrEqual(3)
  })

  it("gives the oldest job every second run under a steady stream of short texts", async () => {
    const recognizer = await load()
    const heavy = heavyParagraphs()
    const alone = wave(heavy).length
    const waits: number[] = []
    const small: Promise<unknown>[] = []
    let done = false
    onRun = (run) => {
      if (!done)
        small.push(
          recognizer.detect(words(8), { caller: {} }).then(() => waits.push(runs.length - run)),
        )
    }
    const caller = {}
    await Promise.all(heavy.map((p) => recognizer.detect(p, { caller })))
    done = true
    const total = runs.length
    await Promise.all(small)
    expect(small.length).toBeGreaterThanOrEqual(alone)
    expect(total).toBeLessThanOrEqual(alone * 2)
    expect(Math.max(...waits)).toBeLessThanOrEqual(3)
  })

  it("runs long jobs one after the other, each in the batches it gets alone", async () => {
    const recognizer = await load()
    const [older, newer] = [heavyParagraphs(), heavyParagraphs(60)]
    const short = words(9)
    let second: Promise<unknown> | undefined
    onRun = (run) => {
      if (run === 1)
        second = Promise.all([
          recognizer.detect(short, { caller: {} }),
          recognizer.detect(newer.join("\n\n"), { caller: {} }),
        ])
    }
    await recognizer.detect(older.join("\n\n"), { caller: {} })
    await second
    expect(runs.findIndex((run) => run.includes(short))).toBeLessThanOrEqual(2)
    expect(runs.filter((run) => !run.includes(short))).toEqual([...wave(older), ...wave(newer)])
    expect(runs).toContainEqual([short])
  })

  it("shares runs between many short callers behind a long job", async () => {
    const recognizer = await load()
    const texts = Array.from({ length: 64 }, (_, i) => words(8 + (i % 2)))
    let small: Promise<unknown> | undefined
    let answeredAfter = 0
    onRun = (run) => {
      if (run === 1)
        small = Promise.all(texts.map((t) => recognizer.detect(t, { caller: {} }))).then(() => {
          answeredAfter = runs.length
        })
    }
    await recognizer.detect(heavyParagraphs().join("\n\n"))
    await small
    const shared = wave(texts).length
    expect(runs.filter((r) => texts.includes(r[0] as string))).toHaveLength(shared)
    expect(answeredAfter).toBeLessThanOrEqual(1 + 2 * shared)
  })

  it("runs a text two long jobs share only once", async () => {
    const recognizer = await load()
    const shared = heavyParagraphs(30)
    let second: Promise<unknown> | undefined
    onRun = (run) => {
      if (run === 1)
        second = recognizer.detect([...shared, ...heavyParagraphs(10)].join("\n\n"), { caller: {} })
    }
    await recognizer.detect(shared.join("\n\n"), { caller: {} })
    await second
    const seen = runs.flat()
    expect(seen).toHaveLength(40)
    expect(new Set(seen).size).toBe(40)
  })

  it("fails only the callers of a run that throws and serves the rest", async () => {
    const recognizer = await load()
    const heavy = heavyParagraphs(30)
    const late = [`${words(300)} w${BROKEN_ID}`, words(9)]
    const callers = [{}, {}]
    let small: Promise<PromiseSettledResult<unknown>[]> | undefined
    onRun = (run) => {
      if (run === 1)
        small = Promise.allSettled(late.map((t, i) => recognizer.detect(t, { caller: callers[i] })))
    }
    const big = await Promise.allSettled(heavy.map((p) => recognizer.detect(p)))
    const [broken, fine] = (await small) ?? []
    expect(big.every((r) => r.status === "fulfilled")).toBe(true)
    expect(broken?.status).toBe("rejected")
    expect(fine?.status).toBe("fulfilled")
    await expect(recognizer.detect(words(9))).resolves.toEqual([])
    // The failed text was not cached, and its caller is let in again.
    const before = runs.length
    await expect(recognizer.detect(late[0] as string, { caller: callers[0] })).rejects.toThrow(
      "model run failed",
    )
    expect(runs.length).toBe(before + 1)
  })

  it("answers every call once, right and without starving a long job, in random schedules", async () => {
    const total = { calls: 0, contested: 0, repeated: 0, longJobs: 0 }
    for (let seed = 1; seed <= 60; seed++) {
      runs = []
      const rnd = seeded(seed)
      const recognizer = await load()
      const callers = [undefined, {}, {}]
      const pool: string[] = []
      const paragraph = () => {
        const old = pool[rnd(pool.length)]
        if (old && !rnd(6)) {
          total.repeated++
          return old
        }
        const text = words(12 + rnd(150)) + (rnd(3) ? "" : ` w${NAME_ID}`)
        pool.push(text)
        return text
      }
      const jobs: Promise<void>[] = []
      let answers = 0
      const issue = () => {
        const text = Array.from({ length: rnd(4) ? 1 + rnd(3) : 1 + rnd(40) }, paragraph).join(
          "\n\n",
        )
        const at = [...text.matchAll(new RegExp(`w${NAME_ID}(?!\\d)`, "g"))].map((m) => m.index)
        const caller = rnd(3) ? {} : callers[rnd(callers.length)]
        jobs.push(
          recognizer.detect(text, { caller }).then((found) => {
            answers++
            expect(found.map((d) => d.start)).toEqual(at)
          }),
        )
      }
      // This job starts first, so it is the oldest until it is done.
      const long = Array.from({ length: 40 + rnd(80) }, () => words(60 + rnd(150)))
      const own = new Set(long)
      let longDone = 0
      jobs.push(
        recognizer.detect(long.join("\n\n"), { caller: {} }).then(() => {
          answers++
          longDone = runs.length
        }),
      )
      let left = 40
      onRun = () => {
        for (let n = rnd(4); n > 0 && left > 0; n--, left--) issue()
      }
      for (let i = 0; i < jobs.length; i++) await jobs[i]

      expect(answers).toBe(jobs.length)
      const seen = runs.flat()
      expect(new Set(seen).size, "a text ran twice").toBe(seen.length)
      expect(new Set(seen)).toEqual(new Set([...long, ...pool]))
      for (const run of runs) expect(wave(run)).toHaveLength(1)
      expect(runs.filter((run) => own.has(run[0] as string))).toEqual(wave(long))
      const others = runs.slice(0, longDone).map((run) => !own.has(run[0] as string))
      others.forEach((other, i) => {
        expect(other && others[i + 1], `seed ${seed}: long job skipped twice`).not.toBe(true)
        if (other) total.contested++
      })
      total.calls += jobs.length
      total.longJobs++
    }
    expect(total.calls).toBeGreaterThan(1000)
    expect(total.contested).toBeGreaterThan(300)
    expect(total.repeated).toBeGreaterThan(200)
  })
})

// @vitest-environment jsdom
import { redact } from "@maskera/core"
import { act, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { demoDetectors } from "../src/detectors"
import type { NerWorkerMsg, NerWorkerRequest } from "../src/ner.worker"
import { createInferenceQueue } from "../src/nerWorkerQueue"
import { useSwedishNer, WORKER_SILENCE_TIMEOUT_MS } from "../src/useSwedishNer"

/**
 * Random orders of edits, progress, answers, failures, silence and retries, against the
 * real hook and the real worker queue. Only the model is simulated: a text takes one step
 * per word, and messages in both directions are delivered when the test says so.
 *
 * Replay one order with NER_CHECK_SEED=<seed>; NER_CHECK_ORDERS sets how many to run.
 */
const ORDERS = Number(process.env.NER_CHECK_ORDERS ?? 120)
const FIRST_SEED = Number(process.env.NER_CHECK_SEED ?? 1)
const STEPS = 60
const TYPING_PAUSE_MS = 80

const steps = (text: string) => text.split(" ").length
const answerTo = (text: string) => `whole answer to: ${text}`

class SimulatedWorker {
  static current: SimulatedWorker
  onmessage: ((event: MessageEvent<NerWorkerMsg>) => void) | null = null
  onerror: (() => void) | null = null
  terminated = false
  /** A silent worker has stopped for good: it neither listens, works nor answers. */
  silent = false
  /** A broken model fails on every text until the worker is replaced. */
  broken = false
  /** Since when the page has waited for a sign of life, or null when it waits for nothing. */
  quietSince: number | null = null
  lastMessageAt = Date.now()
  private lastJob = 0
  readonly unanswered = new Set<number>()
  private readonly toWorker: NerWorkerRequest[] = []
  private readonly toPage: NerWorkerMsg[] = [{ type: "ready" }]
  private finishStep: (() => void) | null = null
  private readonly queue = createInferenceQueue({
    run: async (job, signal) => {
      const { id, text } = job
      const total = steps(text)
      for (let done = 1; done <= total; done++) {
        await new Promise<void>((resolve) => {
          this.finishStep = resolve
        })
        if (this.broken || (signal.aborted && done < total)) {
          this.toPage.push({ type: "result", id, ok: false })
          return
        }
        if (done < total) {
          const percent = Math.floor((done / total) * 100)
          this.toPage.push({ type: "job-progress", id, percent })
        }
      }
      const answer = { text: answerTo(text), map: {}, redactions: [] }
      this.toPage.push({ type: "result", id, ok: true, ...answer })
    },
    onDropped: ({ id }) => this.toPage.push({ type: "result", id, ok: false }),
  })

  constructor() {
    SimulatedWorker.current = this
  }

  postMessage(request: NerWorkerRequest) {
    this.toWorker.push(request)
    if (request.type === "cancel") return
    this.unanswered.add(request.id)
    this.lastJob = request.id
    this.quietSince ??= Date.now()
  }

  terminate() {
    this.terminated = true
  }

  /** The worker takes in everything the page has sent. */
  receive() {
    if (this.silent) return
    for (const request of this.toWorker.splice(0)) {
      if (request.type === "cancel") this.queue.cancel(request.id)
      else {
        const { id, text, priority = id < 0 ? "rpc" : "user" } = request
        this.queue.enqueue({ id, text, priority })
      }
    }
  }

  /** The model finishes one step of the running text. */
  step() {
    if (this.silent) return
    const finish = this.finishStep
    this.finishStep = null
    finish?.()
  }

  /** The page gets the oldest message the worker has sent. */
  deliver() {
    const msg = this.toPage.shift()
    if (!msg || this.terminated) return
    if (msg.type === "result") this.unanswered.delete(msg.id)
    this.lastMessageAt = Date.now()
    const awaited =
      this.unanswered.has(this.lastJob) || [...this.unanswered].some((unanswered) => unanswered < 0)
    this.quietSince = awaited ? this.lastMessageAt : null
    this.onmessage?.({ data: msg } as MessageEvent<NerWorkerMsg>)
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal("Worker", SimulatedWorker)
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    callback(0)
    return 1
  })
  vi.stubGlobal("cancelAnimationFrame", vi.fn())
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const TEXTS = [
  "",
  "Anna",
  "Anna bor i Lund",
  "Anna bor i Lund med Bo",
  "Ett långt möte i Boden om allt som hände den dagen",
  "Bo skrev till Åsa och sedan till alla andra i laget",
]
const EXAMPLES = ["Exempel ett", "Exempel två om Nora", TEXTS[2]]

async function checkOrder(seed: number) {
  let state = seed >>> 0
  const next = (n: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return Math.floor((state / 2 ** 32) * n)
  }
  const log: string[] = []
  const props = { text: TEXTS[next(TEXTS.length)], attempt: 1 }
  const view = renderHook(({ text, attempt }) => useSwedishNer(text, attempt, EXAMPLES), {
    initialProps: { ...props },
  })
  const fileParts: { waiting: boolean }[] = []
  let filePartProblem = ""
  let crashed = false
  const seen = { answered: 0, stalled: 0, failed: 0, crashed: 0 }

  const say = (problem: string) =>
    `seed ${seed}: ${problem}\ntext: ${JSON.stringify(props.text)}\n${log.join("\n")}`

  const run = async (name: string, action: () => void) => {
    log.push(name)
    const before = view.result.current.status
    const worker = SimulatedWorker.current
    await act(async () => {
      action()
      await vi.advanceTimersByTimeAsync(0)
    })
    const ner = view.result.current
    const { text } = props
    const busy = ner.analyzing || ner.pending
    expect(filePartProblem, say(filePartProblem)).toBe("")
    if (ner.status === "ready") {
      if (text !== "" && !busy) {
        expect(ner.result.text, say("looks done without the whole answer")).toBe(answerTo(text))
        seen.answered++
      }
      if (!busy && !fileParts.some((part) => part.waiting)) worker.quietSince = null
      const quiet = worker.quietSince === null ? 0 : Date.now() - worker.quietSince
      // The page starts its clock when an edit has waited out its typing pause.
      expect(quiet, say("a silent worker is still waited for")).toBeLessThan(
        WORKER_SILENCE_TIMEOUT_MS + TYPING_PAUSE_MS,
      )
    } else {
      expect(busy, say("looks busy without a working model")).toBe(false)
      expect(
        fileParts.some((part) => part.waiting),
        say("a file part still waits for a stopped worker"),
      ).toBe(false)
    }
    if (text !== "" && ner.result.text !== answerTo(text)) {
      const rules = redact(text, { detectors: demoDetectors }).text
      expect(ner.result.text, say("shows an answer that is not for this text")).toBe(rules)
    }
    if (before === "ready" && ner.status === "error") {
      const quiet = Date.now() - worker.lastMessageAt
      if (crashed) seen.crashed++
      else if (quiet >= WORKER_SILENCE_TIMEOUT_MS) {
        expect(worker.unanswered.size, say("stopped a worker that owed nothing")).not.toBe(0)
        seen.stalled++
      } else {
        expect(worker.broken, say("a working worker was stopped")).toBe(true)
        seen.failed++
      }
      expect(worker.terminated || crashed, say("a stopped worker was left running")).toBe(true)
    }
  }

  const actions: [weight: number, name: string, action: () => void][] = [
    [
      5,
      "edit",
      () => {
        props.text = TEXTS[next(TEXTS.length)]
        log.push(`  ${JSON.stringify(props.text)}`)
        view.rerender({ ...props })
      },
    ],
    [4, "a moment passes", () => vi.advanceTimersByTime(1 + next(500))],
    [1, "a while passes", () => vi.advanceTimersByTime(1_000 * (1 + next(29)))],
    [6, "worker listens", () => SimulatedWorker.current.receive()],
    [8, "model step", () => SimulatedWorker.current.step()],
    [8, "page gets a message", () => SimulatedWorker.current.deliver()],
    [
      1,
      "file part",
      () => {
        const part = { waiting: true }
        const input = `del ${next(3)}`
        const wasReady = view.result.current.status === "ready"
        const worker = SimulatedWorker.current
        fileParts.push(part)
        view.result.current.redactText(input).then(
          ({ text }) => {
            part.waiting = false
            if (text !== answerTo(input)) filePartProblem = "a file part got another answer"
          },
          () => {
            part.waiting = false
            const hadReason = worker.broken || worker.terminated || crashed || !wasReady
            if (!hadReason) filePartProblem = "a file part failed in a working worker"
          },
        )
      },
    ],
  ]
  // At most one of these per order, or few orders would get past the first steps.
  const trouble = next(5)
  const troubleAt = 5 + next(STEPS - 5)
  const bag = actions.flatMap((action) => Array<typeof action>(action[0]).fill(action))

  const retryIfStopped = async () => {
    if (view.result.current.status !== "error") return
    crashed = false
    props.attempt++
    await run("retry", () => view.rerender({ ...props }))
  }

  for (let step = 0; step < STEPS; step++) {
    if (step === troubleAt && view.result.current.status === "ready") {
      if (trouble === 1) {
        await run("worker goes silent", () => {
          SimulatedWorker.current.silent = true
        })
      } else if (trouble === 2) {
        await run("worker crashes", () => {
          crashed = true
          SimulatedWorker.current.onerror?.()
        })
      } else if (trouble === 3) {
        await run("model breaks", () => {
          SimulatedWorker.current.broken = true
        })
      }
    }
    if (next(4) === 0) await retryIfStopped()
    const [, name, action] = bag[next(bag.length)]
    await run(name, action)
  }

  // Left alone, every order ends with the whole answer to the text on screen.
  for (let turn = 0; turn < 400; turn++) {
    await retryIfStopped()
    await run("worker listens", () => SimulatedWorker.current.receive())
    await run("model step", () => SimulatedWorker.current.step())
    await run("page gets a message", () => SimulatedWorker.current.deliver())
    await run("a moment passes", () => vi.advanceTimersByTime(500))
    const ner = view.result.current
    const waiting = ner.pending || ner.analyzing || fileParts.some((part) => part.waiting)
    if (ner.status === "ready" && !waiting) break
  }
  expect(view.result.current.status, say("never got a working model")).toBe("ready")
  expect(view.result.current.pending, say("never got an answer")).toBe(false)
  expect(
    fileParts.some((part) => part.waiting),
    say("a file part never got an answer"),
  ).toBe(false)
  view.unmount()
  return seen
}

describe("NER job, cancel, progress and silence in random order", () => {
  it("gives every text its whole answer or a visible error, and always catches a stuck worker", async () => {
    const totals = { answered: 0, stalled: 0, failed: 0, crashed: 0 }
    for (let seed = FIRST_SEED; seed < FIRST_SEED + ORDERS; seed++) {
      const seen = await checkOrder(seed)
      for (const key of Object.keys(totals) as (keyof typeof totals)[]) totals[key] += seen[key]
    }
    if (ORDERS > 1) {
      for (const [outcome, count] of Object.entries(totals)) {
        expect(count, `no order ended up ${outcome}`).toBeGreaterThan(0)
      }
    }
    if (process.env.NER_CHECK_ORDERS) console.log(ORDERS, "orders", totals)
  }, 180_000)
})

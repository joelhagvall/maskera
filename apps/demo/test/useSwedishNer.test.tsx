// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { NerWorkerMsg } from "../src/ner.worker"
import { PREWARM_DELAY_MS, useSwedishNer, WORKER_SILENCE_TIMEOUT_MS } from "../src/useSwedishNer"

class FakeWorker {
  static instances: FakeWorker[] = []
  onmessage: ((event: MessageEvent<NerWorkerMsg>) => void) | null = null
  postMessage = vi.fn()
  terminate = vi.fn()

  constructor() {
    FakeWorker.instances.push(this)
  }

  emit(data: NerWorkerMsg) {
    this.onmessage?.({ data } as MessageEvent<NerWorkerMsg>)
  }
}

beforeEach(() => {
  FakeWorker.instances = []
  let frame = 0
  vi.stubGlobal("Worker", FakeWorker)
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frame += 1
    callback(0)
    return frame
  })
  vi.stubGlobal("cancelAnimationFrame", vi.fn())
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe("useSwedishNer model activation", () => {
  it("keeps rules active without constructing a worker while the model is disabled", () => {
    const { result, unmount } = renderHook(() => useSwedishNer("anna@example.com", 0))

    expect(result.current.status).toBe("idle")
    expect(result.current.result.redactions).toHaveLength(1)
    expect(FakeWorker.instances).toHaveLength(0)
    unmount()
  })

  it("constructs the worker after activation and analyzes non-empty text", () => {
    vi.useFakeTimers()
    const { result, rerender, unmount } = renderHook(
      ({ activation }) => useSwedishNer("Anna Karlsson", activation),
      { initialProps: { activation: 0 } },
    )

    rerender({ activation: 1 })
    act(() => vi.advanceTimersByTime(40))
    expect(result.current.status).toBe("loading")
    expect(FakeWorker.instances).toHaveLength(1)

    act(() => FakeWorker.instances[0].emit({ type: "ready" }))
    expect(result.current.status).toBe("ready")
    expect(result.current.analyzing).toBe(true)
    // Initial text dispatches immediately on worker ready without waiting for the typing debounce.
    expect(FakeWorker.instances[0].postMessage).toHaveBeenCalledWith({
      id: expect.any(Number),
      text: "Anna Karlsson",
    })
    unmount()
  })

  it("never sends empty text for inference", () => {
    vi.useFakeTimers()
    const { result, unmount } = renderHook(() => useSwedishNer("", 1))

    act(() => vi.advanceTimersByTime(40))
    expect(FakeWorker.instances).toHaveLength(1)
    act(() => FakeWorker.instances[0].emit({ type: "ready" }))
    act(() => vi.advanceTimersByTime(300))

    expect(result.current.status).toBe("ready")
    expect(result.current.analyzing).toBe(false)
    expect(FakeWorker.instances[0].postMessage).not.toHaveBeenCalled()
    unmount()
  })

  it("replaces a failed worker when the user retries", () => {
    vi.useFakeTimers()
    const { result, rerender, unmount } = renderHook(
      ({ activation }) => useSwedishNer("Anna Karlsson", activation),
      { initialProps: { activation: 1 } },
    )

    act(() => vi.advanceTimersByTime(40))
    const failedWorker = FakeWorker.instances[0]
    act(() => failedWorker.emit({ type: "error" }))
    expect(result.current.status).toBe("error")

    rerender({ activation: 2 })
    act(() => vi.advanceTimersByTime(40))
    expect(failedWorker.terminate).toHaveBeenCalledOnce()
    expect(FakeWorker.instances).toHaveLength(2)

    act(() => FakeWorker.instances[1].emit({ type: "ready" }))
    expect(result.current.status).toBe("ready")
    unmount()
  })

  it("drops the running job for each edit typed during a slow inference", () => {
    vi.useFakeTimers()
    const { result, rerender, unmount } = renderHook(({ text }) => useSwedishNer(text, 1), {
      initialProps: { text: "Anna Karlsson" },
    })

    act(() => vi.advanceTimersByTime(40))
    const worker = FakeWorker.instances[0]
    act(() => worker.emit({ type: "ready" }))
    act(() => vi.advanceTimersByTime(250))
    expect(worker.postMessage).toHaveBeenCalledTimes(1)

    const edits = ["Anna Karlsson bor i Stockholm", "Anna Karlsson bor i Stockholm sedan 1990"]
    for (const text of edits) {
      rerender({ text })
      act(() => vi.advanceTimersByTime(250))
    }
    expect(worker.postMessage.mock.calls.map(([message]) => message)).toEqual([
      { id: 1, text: "Anna Karlsson" },
      { type: "cancel", id: 1 },
      { id: 2, text: edits[0] },
      { type: "cancel", id: 2 },
      { id: 3, text: edits[1] },
    ])

    // The dropped jobs answer late: the latest text is still being analyzed.
    act(() => worker.emit({ type: "result", id: 1, ok: false }))
    act(() => worker.emit({ type: "result", id: 2, ok: false }))
    expect(result.current.analyzing).toBe(true)
    expect(result.current.pending).toBe(true)
    act(() =>
      worker.emit({
        type: "result",
        id: 3,
        ok: true,
        text: "[NAMN_1] bor i [PLATS_1] sedan 1990",
        map: { "[NAMN_1]": "Anna Karlsson", "[PLATS_1]": "Stockholm" },
        redactions: [],
      }),
    )
    expect(result.current.pending).toBe(false)
    expect(result.current.result.text).toBe("[NAMN_1] bor i [PLATS_1] sedan 1990")
    unmount()
  })

  it("lets a long text run past the silence limit while the worker reports progress", async () => {
    vi.useFakeTimers()
    const { result, unmount } = renderHook(() => useSwedishNer("Ett långt möte i Boden.", 1))
    act(() => vi.advanceTimersByTime(40))
    const worker = FakeWorker.instances[0]
    act(() => worker.emit({ type: "ready" }))
    // A file part waits behind the long text; its wait is not silence either.
    const part = result.current.redactText("Flik: Bo Ek")

    const shown: (number | null)[] = []
    for (const percent of [20, 40, 60, 80]) {
      act(() => vi.advanceTimersByTime(WORKER_SILENCE_TIMEOUT_MS - 1))
      act(() => worker.emit({ type: "job-progress", id: 1, percent }))
      expect(result.current.status).toBe("ready")
      expect(result.current.analyzing).toBe(true)
      expect(result.current.pending).toBe(true)
      shown.push(result.current.analyzedPercent)
      // Nothing the model has found so far reaches the result before the whole text is done.
      expect(result.current.result.map).toEqual({})
    }
    expect(shown).toEqual([20, 40, 60, 80])
    expect(worker.terminate).not.toHaveBeenCalled()

    act(() =>
      worker.emit({
        type: "result",
        id: 1,
        ok: true,
        text: "Ett långt möte i [PLATS_1].",
        map: { "[PLATS_1]": "Boden" },
        redactions: [],
      }),
    )
    expect(result.current.pending).toBe(false)
    expect(result.current.analyzedPercent).toBeNull()

    // The file part is still owed, so silence now is caught.
    const rejected = expect(part).rejects.toThrow("AI model inference timed out")
    act(() => vi.advanceTimersByTime(WORKER_SILENCE_TIMEOUT_MS))
    await rejected
    expect(worker.terminate).toHaveBeenCalledOnce()
    expect(result.current.status).toBe("error")
    unmount()
  })

  it("catches a worker that stops halfway, however much the user types meanwhile", () => {
    vi.useFakeTimers()
    const { result, rerender, unmount } = renderHook(({ text }) => useSwedishNer(text, 1), {
      initialProps: { text: "Anna" },
    })
    act(() => vi.advanceTimersByTime(40))
    const worker = FakeWorker.instances[0]
    act(() => worker.emit({ type: "ready" }))
    act(() => worker.emit({ type: "job-progress", id: 1, percent: 50 }))
    for (let second = 1; second < WORKER_SILENCE_TIMEOUT_MS / 1000; second++) {
      rerender({ text: `Anna ${second}` })
      act(() => vi.advanceTimersByTime(1000))
      expect(result.current.status).toBe("ready")
    }
    act(() => vi.advanceTimersByTime(1000))
    expect(worker.terminate).toHaveBeenCalledOnce()
    expect(result.current.status).toBe("error")
    unmount()
  })

  it("has no clock running once nothing is owed", () => {
    vi.useFakeTimers()
    const { result, unmount } = renderHook(() => useSwedishNer("Anna", 1))
    act(() => vi.advanceTimersByTime(40))
    const worker = FakeWorker.instances[0]
    act(() => worker.emit({ type: "ready" }))
    act(() =>
      worker.emit({ type: "result", id: 1, ok: true, text: "Anna", map: {}, redactions: [] }),
    )
    act(() => vi.advanceTimersByTime(WORKER_SILENCE_TIMEOUT_MS * 2))
    expect(result.current.status).toBe("ready")
    expect(worker.terminate).not.toHaveBeenCalled()
    unmount()
  })

  it("is pending from the first render of a new text until the model answers for it", () => {
    vi.useFakeTimers()
    const { result, rerender, unmount } = renderHook(({ text }) => useSwedishNer(text, 1), {
      initialProps: { text: "Bo ska bo i Boden." },
    })

    act(() => vi.advanceTimersByTime(40))
    const worker = FakeWorker.instances[0]
    expect(result.current.pending).toBe(false)
    act(() => worker.emit({ type: "ready" }))
    expect(result.current.pending).toBe(true)

    act(() => vi.advanceTimersByTime(250))
    const firstId = (worker.postMessage.mock.calls[0][0] as { id: number }).id
    act(() =>
      worker.emit({
        type: "result",
        id: firstId,
        ok: true,
        text: "[NAMN_1] ska bo i Boden.",
        map: { "[NAMN_1]": "Bo" },
        redactions: [],
      }),
    )
    expect(result.current.pending).toBe(false)
    expect(result.current.result.map).toEqual({ "[NAMN_1]": "Bo" })

    rerender({ text: "Liv jobbar på Karolinska." })
    expect(result.current.pending).toBe(true)

    // A failed inference is shown as an error with a retry, never as a finished text.
    act(() => vi.advanceTimersByTime(250))
    const lastCall = worker.postMessage.mock.calls.at(-1)
    if (!lastCall) throw new Error("Expected postMessage to have been called")
    const lastId = (lastCall[0] as { id: number }).id
    act(() => worker.emit({ type: "result", id: lastId, ok: false }))
    expect(result.current.pending).toBe(false)
    expect(result.current.status).toBe("error")
    expect(worker.terminate).toHaveBeenCalledOnce()
    unmount()
  })

  function answer(worker: FakeWorker, call: number, map: Record<string, string>) {
    const { id, text } = worker.postMessage.mock.calls[call][0] as { id: number; text: string }
    act(() =>
      worker.emit({ type: "result", id, ok: true, text: `masked ${text}`, map, redactions: [] }),
    )
  }

  it("shows a text the model has answered for at once, without another request", () => {
    vi.useFakeTimers()
    const { result, rerender, unmount } = renderHook(({ text }) => useSwedishNer(text, 1), {
      initialProps: { text: "Bo ska bo i Boden." },
    })
    act(() => vi.advanceTimersByTime(40))
    const worker = FakeWorker.instances[0]
    act(() => worker.emit({ type: "ready" }))
    act(() => vi.advanceTimersByTime(250))
    answer(worker, 0, { "[NAMN_1]": "Bo" })

    rerender({ text: "Liv jobbar på Karolinska." })
    act(() => vi.advanceTimersByTime(250))
    answer(worker, 1, { "[NAMN_1]": "Liv" })
    expect(worker.postMessage).toHaveBeenCalledTimes(2)

    // Back to the first text: answered from memory, no wait and no request.
    rerender({ text: "Bo ska bo i Boden." })
    expect(result.current.pending).toBe(false)
    expect(result.current.result.map).toEqual({ "[NAMN_1]": "Bo" })
    act(() => vi.advanceTimersByTime(1000))
    expect(worker.postMessage).toHaveBeenCalledTimes(2)
    unmount()
  })

  it("prewarms example texts after the visitor's own text, so a first pick needs no wait", () => {
    vi.useFakeTimers()
    const examples = ["Bo ska bo i Boden.", "Liv jobbar på Karolinska."]
    const { result, rerender, unmount } = renderHook(
      ({ text }) => useSwedishNer(text, 1, examples),
      { initialProps: { text: "Egen text om Dag." } },
    )
    act(() => vi.advanceTimersByTime(40))
    const worker = FakeWorker.instances[0]
    act(() => worker.emit({ type: "ready" }))

    // The visitor's text goes first, after the debounce.
    act(() => vi.advanceTimersByTime(250))
    expect(worker.postMessage).toHaveBeenNthCalledWith(1, {
      id: expect.any(Number),
      text: "Egen text om Dag.",
    })
    answer(worker, 0, { "[NAMN_1]": "Dag" })

    // Then the examples, one at a time, after the idle prewarm delay.
    expect(worker.postMessage).toHaveBeenCalledTimes(1)
    act(() => vi.advanceTimersByTime(PREWARM_DELAY_MS))
    expect(worker.postMessage).toHaveBeenNthCalledWith(2, {
      id: expect.any(Number),
      text: examples[0],
      priority: "prewarm",
    })
    answer(worker, 1, { "[NAMN_1]": "Bo" })
    act(() => vi.advanceTimersByTime(PREWARM_DELAY_MS))
    expect(worker.postMessage).toHaveBeenNthCalledWith(3, {
      id: expect.any(Number),
      text: examples[1],
      priority: "prewarm",
    })
    answer(worker, 2, { "[NAMN_1]": "Liv" })

    rerender({ text: examples[1] })
    expect(result.current.pending).toBe(false)
    expect(result.current.result.map).toEqual({ "[NAMN_1]": "Liv" })
    act(() => vi.advanceTimersByTime(1000))
    expect(worker.postMessage).toHaveBeenCalledTimes(3)
    unmount()
  })

  it("cancels scheduled prewarm when the user starts typing during the idle delay", () => {
    vi.useFakeTimers()
    const examples = ["Bo ska bo i Boden.", "Liv jobbar på Karolinska."]
    const { rerender, unmount } = renderHook(({ text }) => useSwedishNer(text, 1, examples), {
      initialProps: { text: "" },
    })
    act(() => vi.advanceTimersByTime(40))
    const worker = FakeWorker.instances[0]
    act(() => worker.emit({ type: "ready" }))

    // Prewarm does not immediately hog the worker on ready.
    expect(worker.postMessage).not.toHaveBeenCalled()

    // User types before PREWARM_DELAY_MS elapses: user text preempts prewarm.
    act(() => vi.advanceTimersByTime(PREWARM_DELAY_MS - 100))
    rerender({ text: "Anna Karlsson" })
    act(() => vi.advanceTimersByTime(100))
    expect(worker.postMessage).toHaveBeenCalledTimes(1)
    expect(worker.postMessage).toHaveBeenCalledWith({
      id: expect.any(Number),
      text: "Anna Karlsson",
    })
    unmount()
  })

  it("terminates a hung worker when inference exceeds the watchdog timeout and recovers on retry", () => {
    vi.useFakeTimers()
    const { result, rerender, unmount } = renderHook(
      ({ activation }) => useSwedishNer("Anna Karlsson", activation),
      { initialProps: { activation: 1 } },
    )

    act(() => vi.advanceTimersByTime(40))
    const hungWorker = FakeWorker.instances[0]
    act(() => hungWorker.emit({ type: "ready" }))
    expect(result.current.analyzing).toBe(true)
    expect(result.current.pending).toBe(true)

    // Worker never responds: watchdog fires and restores liveness with error + retry path.
    act(() => vi.advanceTimersByTime(WORKER_SILENCE_TIMEOUT_MS))
    expect(hungWorker.terminate).toHaveBeenCalledOnce()
    expect(result.current.status).toBe("error")
    expect(result.current.analyzing).toBe(false)
    expect(result.current.pending).toBe(false)

    // Retry spins up a clean worker that answers normally.
    rerender({ activation: 2 })
    act(() => vi.advanceTimersByTime(40))
    const freshWorker = FakeWorker.instances[1]
    act(() => freshWorker.emit({ type: "ready" }))
    answer(freshWorker, 0, { "[NAMN_1]": "Anna Karlsson" })
    expect(result.current.status).toBe("ready")
    expect(result.current.result.map).toEqual({ "[NAMN_1]": "Anna Karlsson" })
    unmount()
  })

  it("exposes fail-closed redactText RPC that uses cache, calls worker for sub-parts, and rejects when unavailable", async () => {
    vi.useFakeTimers()
    const { result, unmount } = renderHook(
      ({ activation }) => useSwedishNer("Anna Karlsson", activation),
      { initialProps: { activation: 0 } },
    )

    // Dormant model fails closed.
    await expect(result.current.redactText("Bo Ek")).rejects.toThrow("AI model is not ready")

    // Activate and settle initial text.
    const { rerender } = renderHook(() => null)
    void rerender
    unmount()

    const active = renderHook(() => useSwedishNer("Anna Karlsson", 1))
    act(() => vi.advanceTimersByTime(40))
    const worker = FakeWorker.instances.at(-1)
    if (!worker) throw new Error("Expected worker")
    act(() => worker.emit({ type: "ready" }))
    answer(worker, 0, { "[NAMN_1]": "Anna Karlsson" })

    // Cached text returns immediately without posting to worker.
    const callsBefore = worker.postMessage.mock.calls.length
    const cached = await active.result.current.redactText("Anna Karlsson")
    expect(cached.map).toEqual({ "[NAMN_1]": "Anna Karlsson" })
    expect(worker.postMessage.mock.calls.length).toBe(callsBefore)

    // Uncached sub-part (e.g. hyperlink or sheet name) posts a negative-id RPC to the worker.
    const rpcPromise = active.result.current.redactText("Flik: Bo Ek")
    const rpcCall = worker.postMessage.mock.calls.at(-1)?.[0] as { id: number; text: string }
    expect(rpcCall.id).toBeLessThan(0)
    expect(rpcCall.text).toBe("Flik: Bo Ek")
    act(() =>
      worker.emit({
        type: "result",
        id: rpcCall.id,
        ok: true,
        text: "Flik: [NAMN_1]",
        map: { "[NAMN_1]": "Bo Ek" },
        redactions: [],
      }),
    )
    const rpcRes = await rpcPromise
    expect(rpcRes.text).toBe("Flik: [NAMN_1]")
    expect(rpcRes.restore("Flik: [NAMN_1]")).toBe("Flik: Bo Ek")

    // Failed worker RPC rejects fail-closed.
    const failedRpc = active.result.current.redactText("Trasig")
    const failedCall = worker.postMessage.mock.calls.at(-1)?.[0] as { id: number }
    act(() => worker.emit({ type: "result", id: failedCall.id, ok: false }))
    await expect(failedRpc).rejects.toThrow("AI model inference failed")
    active.unmount()
  })
})

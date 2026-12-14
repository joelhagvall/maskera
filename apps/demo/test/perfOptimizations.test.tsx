// @vitest-environment jsdom
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import type { Redaction } from "@maskera/core"
import { render } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import { namn } from "../src/detectors"
import { invalidPersonnummer } from "../src/hints"
import { hlStyle, labelMeta, pillStyle } from "../src/labels"
import { loadVerifiedModelFiles, sha256Hex } from "../src/model-integrity"
import { createInferenceQueue, type InferenceQueueJob } from "../src/nerWorkerQueue"
import { SurrogateHighlight, SurrogateRestoredText, SurrogateText } from "../src/segments"
import { createInitialNerState, transitionNerMachine } from "../src/useSwedishNer"

describe("performance optimization invariants", () => {
  it("short-circuits duplicate WORKER_PROGRESS transitions without allocating new state", () => {
    let state = createInitialNerState(true)
    const first = transitionNerMachine(state, { type: "WORKER_PROGRESS", progress: 42 })
    expect(first.state).not.toBe(state)
    state = first.state

    // Identical percentage must return exact same state reference.
    const dup = transitionNerMachine(state, { type: "WORKER_PROGRESS", progress: 42 })
    expect(dup.state).toBe(state)
    expect(dup.effects).toEqual([])

    // Transition to initializing at 100%, then ignore subsequent >=100% progress ticks.
    const init = transitionNerMachine(state, { type: "WORKER_PROGRESS", progress: 100 })
    expect(init.state.phase).toEqual({ tag: "initializing" })
    const dupInit = transitionNerMachine(init.state, { type: "WORKER_PROGRESS", progress: 100 })
    expect(dupInit.state).toBe(init.state)
  })

  it("serializes inference jobs, prioritizes user > rpc > prewarm, and coalesces stale user jobs", async () => {
    const started: number[] = []
    const dropped: number[] = []
    let concurrent = 0
    let maxConcurrent = 0
    const resolvers = new Map<number, () => void>()

    const queue = createInferenceQueue({
      async run(job: InferenceQueueJob) {
        started.push(job.id)
        concurrent += 1
        maxConcurrent = Math.max(maxConcurrent, concurrent)
        await new Promise<void>((resolveJob) => {
          resolvers.set(job.id, resolveJob)
        })
        concurrent -= 1
      },
      onDropped(job) {
        dropped.push(job.id)
      },
    })

    // Job 1 starts immediately and holds the single worker slot.
    queue.enqueue({ id: 1, text: "first", priority: "prewarm" })
    // Queue prewarm, rpc, and two user edits while job 1 is running.
    queue.enqueue({ id: 2, text: "prewarm-2", priority: "prewarm" })
    queue.enqueue({ id: -1, text: "rpc-1", priority: "rpc" })
    queue.enqueue({ id: 3, text: "user-stale", priority: "user" })
    queue.enqueue({ id: 4, text: "user-latest", priority: "user" })

    // Stale queued user job (3) must be coalesced immediately.
    expect(dropped).toEqual([3])
    expect(started).toEqual([1])

    // Finish job 1 -> user-latest (4) runs next, then rpc (-1), then prewarm (2).
    resolvers.get(1)?.()
    await vi.waitFor(() => expect(started).toEqual([1, 4]))

    resolvers.get(4)?.()
    await vi.waitFor(() => expect(started).toEqual([1, 4, -1]))

    resolvers.get(-1)?.()
    await vi.waitFor(() => expect(started).toEqual([1, 4, -1, 2]))

    resolvers.get(2)?.()
    await vi.waitFor(() => expect(queue.isActive()).toBe(false))
    expect(maxConcurrent).toBe(1)
  })

  it("handles exact, short, overflow, and missing Content-Length in loadVerifiedModelFiles and does not block on cache.put", async () => {
    const enc = new TextEncoder()
    const payload = enc.encode("0123456789abcdef-onnx-payload")
    const expectedHash = await sha256Hex(payload)

    const makeStreamedResponse = (contentLengthHeader?: string) => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(payload.subarray(0, 7))
          controller.enqueue(payload.subarray(7, 17))
          controller.enqueue(payload.subarray(17))
          controller.close()
        },
      })
      const headers = new Headers()
      if (contentLengthHeader !== undefined) headers.set("Content-Length", contentLengthHeader)
      return new Response(stream, { status: 200, headers })
    }

    // Hanging cache.put must NOT block loadVerifiedModelFiles from returning verified bytes.
    let putCalled = false
    const hangingCache: Cache = {
      async match() {
        return undefined
      },
      put() {
        putCalled = true
        return new Promise<void>(() => {})
      },
      async delete() {
        return true
      },
      async add() {},
      async addAll() {},
      async keys() {
        return []
      },
      async matchAll() {
        return []
      },
    }
    const cachesImpl = {
      async open() {
        return hangingCache
      },
      async delete() {
        return true
      },
      async has() {
        return true
      },
      async keys() {
        return []
      },
      async match() {
        return undefined
      },
    } as unknown as CacheStorage

    for (const header of [
      String(payload.byteLength), // exact pre-allocation
      String(payload.byteLength + 10), // shorter stream than Content-Length
      String(payload.byteLength - 10), // overflow beyond Content-Length
      undefined, // missing Content-Length
    ]) {
      putCalled = false
      const loadedSteps: number[] = []
      const verified = await loadVerifiedModelFiles({
        cacheName: "transformers-cache",
        directory: "test-v1",
        files: { "onnx/model_q4.onnx": expectedHash },
        fetchImpl: async () => makeStreamedResponse(header),
        cachesImpl,
        onOnnxLoaded: (n) => loadedSteps.push(n),
      })
      expect(Array.from(verified.get("/models/test-v1/onnx/model_q4.onnx") ?? [])).toEqual(
        Array.from(payload),
      )
      expect(loadedSteps.at(-1)).toBe(payload.byteLength)
      expect(putCalled).toBe(true)
    }
  })

  it("memoizes and freezes per-label metadata and CSS variable style objects", () => {
    const a = labelMeta("NAMN")
    const b = labelMeta("NAMN")
    expect(a).toBe(b)

    const hlA = hlStyle(a)
    const hlB = hlStyle(b)
    expect(hlA).toBe(hlB)
    expect(Object.isFrozen(hlA)).toBe(true)

    const pillA = pillStyle(a)
    const pillB = pillStyle(b)
    expect(pillA).toBe(pillB)
    expect(Object.isFrozen(pillA)).toBe(true)
  })

  it("keeps the factored namn gazetteer regex compact and matches edge cases identically", () => {
    expect(
      namn
        .detect(
          "Anna Karlsson, Per Persson, Per Bergström, Per Bergåsen, Persson, Bergman, KENT PERSSON, KENT, Öberg",
        )
        .map((d) => d.value),
    ).toEqual([
      "Anna Karlsson",
      "Per Persson",
      "Per Bergström",
      "Per",
      "Persson",
      "Bergman",
      "KENT PERSSON",
      "KENT",
      "Öberg",
    ])
  })

  it("handles unsorted and overlapping redactions in invalidPersonnummer O(M + R) sweep", () => {
    const text = "a 19901301-2385 b 070174-0658 c 20250230-1234"
    const p2Start = text.indexOf("070174-0658")
    const redactions: Redaction[] = [
      {
        label: "TELEFON",
        value: "070174-0658",
        start: p2Start,
        end: p2Start + "070174-0658".length,
        replacement: "[TELEFON_1]",
      },
      {
        label: "NAMN",
        value: "a",
        start: 0,
        end: 1,
        replacement: "[NAMN_1]",
      },
    ]
    expect(invalidPersonnummer(text, redactions)).toEqual(["19901301-2385", "20250230-1234"])
  })

  it("matches longest-first Ghost Twin surrogates including regex metacharacters in a single pass", () => {
    const tokenToSurrogate = {
      "[NAMN_1]": "Anna",
      "[NAMN_2]": "Anna Karlsson",
      "[TELEFON_1]": "+46 (0)70-123.45",
    }
    const map = {
      "[NAMN_1]": "Lisa",
      "[NAMN_2]": "Lisa Lind",
      "[TELEFON_1]": "070-174 06 58",
    }
    const reply = "Ring Anna Karlsson på +46 (0)70-123.45 eller Anna direkt."

    const { container: c1 } = render(
      <SurrogateText text={reply} tokenToSurrogate={tokenToSurrogate} />,
    )
    expect([...c1.querySelectorAll("span.token")].map((el) => el.textContent)).toEqual([
      "Anna Karlsson",
      "+46 (0)70-123.45",
      "Anna",
    ])

    const { container: c2 } = render(
      <SurrogateHighlight text={reply} tokenToSurrogate={tokenToSurrogate} />,
    )
    expect([...c2.querySelectorAll("mark.hl")].map((el) => el.textContent)).toEqual([
      "Anna Karlsson",
      "+46 (0)70-123.45",
      "Anna",
    ])

    const { container: c3 } = render(
      <SurrogateRestoredText text={reply} tokenToSurrogate={tokenToSurrogate} map={map} />,
    )
    expect(c3.textContent).toBe("Ring Lisa Lind på 070-174 06 58 eller Lisa direkt.")
  })

  it("keeps client-runtime routeMeta.ts free of benchmark JSON and JSON-LD builders", () => {
    const routeMetaSrc = readFileSync(resolve(__dirname, "../src/routeMeta.ts"), "utf8")
    expect(routeMetaSrc).not.toMatch(/benchmark-release\.json/)
    expect(routeMetaSrc).not.toMatch(/product-contract\.json/)
    expect(routeMetaSrc).not.toMatch(/independentBench/)
    expect(routeMetaSrc).not.toMatch(/jsonLdFor|renderRouteHtml/)

    const homeTracksSrc = readFileSync(
      resolve(__dirname, "../src/components/HomeTracks.tsx"),
      "utf8",
    )
    expect(homeTracksSrc).not.toMatch(/independentBench/)

    const securitySrc = readFileSync(resolve(__dirname, "../src/components/Security.tsx"), "utf8")
    expect(securitySrc).not.toMatch(/independentBench/)
  })

  it("strips bundled ort-wasm-*.wasm in vite.config.ts and enforces zero dead WASM post-build", () => {
    // `pnpm --filter @maskera/demo build` runs `pnpm test` BEFORE `vite build`, so
    // inspecting `dist/assets/` here would deadlock checkouts with a stale prior
    // build. Enforce the build config here; `scripts/prepare-cf-assets.mjs` checks
    // the freshly built `dist/assets/` right after `vite build`.
    const viteConfigSrc = readFileSync(resolve(__dirname, "../vite.config.ts"), "utf8")
    expect(viteConfigSrc).toMatch(/function dropBundledOrtWasm\(/)
    expect(viteConfigSrc).toMatch(/plugins:\s*\[[^\]]*dropBundledOrtWasm\(\)/)
    expect(viteConfigSrc).toMatch(/worker:\s*\{[^}]*dropBundledOrtWasm\(\)/)

    const cfAssetsSrc = readFileSync(resolve(__dirname, "../scripts/prepare-cf-assets.mjs"), "utf8")
    expect(cfAssetsSrc).toMatch(/assets\\\/ort-wasm-/)
    expect(cfAssetsSrc).toMatch(/Dead bundled ORT WASM found in dist\/assets\//)
  })
})

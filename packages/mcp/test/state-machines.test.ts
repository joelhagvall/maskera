import type { NerRecognizer } from "maskera"
import { describe, expect, it, vi } from "vitest"
import {
  ApprovalBroker,
  createMaskeraEngine,
  createMaskeraMcpServer,
  createModelProgressLogger,
  createSseRestorer,
  type ModelLoadEvent,
  renderInspectorHtml,
} from "../src/index"

describe("ApprovalBroker explicit state machine", () => {
  it("reports executing on concurrent resume and never executes twice", async () => {
    const broker = new ApprovalBroker()
    let calls = 0
    let resolveRun: ((value: Record<string, unknown>) => void) | null = null
    const summary = broker.create({
      tool: "maskera_restore",
      reason: "test",
      placeholderCount: 1,
      execute: () => {
        calls += 1
        return new Promise((resolve) => {
          resolveRun = resolve
        })
      },
    })

    broker.decide(summary.id, "approve")
    const firstResume = broker.resume(summary.id)
    const secondResume = await broker.resume(summary.id)

    expect(secondResume.status).toBe("executing")
    expect(calls).toBe(1)

    resolveRun?.({ restored: "Anna" })
    const completed = await firstResume
    expect(completed.status).toBe("completed")
    if (completed.status === "completed") {
      expect(completed.result).toEqual({ restored: "Anna" })
    }

    const thirdResume = await broker.resume(summary.id)
    expect(thirdResume.status).toBe("already_completed")
    expect(calls).toBe(1)
  })

  it("transitions approved -> executing -> failed when execute rejects and surfaces error in MCP", async () => {
    const broker = new ApprovalBroker()
    const observedStatuses: string[] = []
    broker.onChange((list) => {
      const first = list[0]
      if (first) observedStatuses.push(first.status)
    })

    const summary = broker.create({
      tool: "maskera_restore",
      reason: "test",
      placeholderCount: 1,
      execute: async () => {
        throw new Error("vault unavailable")
      },
    })
    broker.decide(summary.id, "approve")

    const server = createMaskeraMcpServer({
      engine: createMaskeraEngine({ defaultMode: "rules" }),
      approvalMode: "browser",
      approvals: broker,
    })

    const res = await server.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "maskera_resume", arguments: { request_id: summary.id } },
    })
    const result = res?.result as { isError?: boolean; content: Array<{ text: string }> }
    expect(result.isError).toBe(true)
    expect(result.content[0]?.text).toContain("vault unavailable")

    expect(observedStatuses).toEqual(["pending", "approved", "executing", "failed"])
    const retry = await broker.resume(summary.id)
    expect(retry.status).toBe("failed")
    if (retry.status === "failed") {
      expect(retry.error).toBe("vault unavailable")
    }
  })

  it("expires unclaimed approved records past TTL", async () => {
    vi.useFakeTimers()
    try {
      const broker = new ApprovalBroker(1_000)
      const summary = broker.create({
        tool: "maskera_restore",
        reason: "ttl check",
        placeholderCount: 1,
        execute: async () => ({ restored: "should not run" }),
      })
      broker.decide(summary.id, "approve")
      vi.advanceTimersByTime(1_500)

      const resumed = await broker.resume(summary.id)
      expect(resumed.status).toBe("expired")
      expect(resumed.summary?.decidedAt).not.toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("createMaskeraEngine and progress logger state machines", () => {
  it("re-emits loading/ready on retry after failure and clears nerLoaded when inference fails", async () => {
    let loadCalls = 0
    let shouldFailLoad = true
    let shouldFailDetect = false
    const events: ModelLoadEvent[] = []

    const recognizer: NerRecognizer = {
      get ready() {
        loadCalls += 1
        return shouldFailLoad ? Promise.reject(new Error("network down")) : Promise.resolve()
      },
      async detect(text: string) {
        if (shouldFailDetect) throw new Error("onnx runtime crash")
        const idx = text.indexOf("Anna")
        return idx >= 0 ? [{ start: idx, end: idx + 4, value: "Anna", label: "NAMN" }] : []
      },
    }

    const engine = createMaskeraEngine({
      defaultMode: "auto",
      recognizer,
      onModelStatus: (ev) => events.push(ev),
    })

    // First warmup fails: idle -> loading -> failed
    engine.warmup()
    // Duplicate warmup while loading must not start a second load
    engine.warmup()
    expect(loadCalls).toBe(1)
    await new Promise((r) => setTimeout(r, 10))
    expect(engine.status()).toMatchObject({
      nerPhase: "failed",
      nerLoaded: false,
      nerError: "network down",
    })

    // Retry warmup after recovery: failed -> loading -> ready
    shouldFailLoad = false
    engine.warmup()
    expect(loadCalls).toBe(2)
    await new Promise((r) => setTimeout(r, 10))
    expect(engine.status()).toMatchObject({
      nerPhase: "ready",
      nerLoaded: true,
      nerError: null,
    })
    expect(events.map((e) => e.phase)).toEqual(["loading", "error", "loading", "ready"])

    // Inference failure from ready must transition to failed with nerLoaded: false
    shouldFailDetect = true
    await expect(engine.redact("Hej Anna")).rejects.toThrow(/onnx runtime crash/)
    expect(engine.status()).toMatchObject({
      nerPhase: "failed",
      nerLoaded: false,
      nerError: "onnx runtime crash",
    })
  })

  it("progress logger cancels pending timers on error and logs errors only when announced", async () => {
    vi.useFakeTimers()
    try {
      const lines: string[] = []
      const log = createModelProgressLogger((l) => lines.push(l), 100)

      // Fast failure stays quiet
      log({ phase: "loading", model: "m", dtype: "q8" })
      vi.advanceTimersByTime(50)
      log({ phase: "error", model: "m", error: "boom" })
      vi.advanceTimersByTime(200)
      expect(lines).toHaveLength(0)

      // Slow failure logs both loading and error
      log({ phase: "loading", model: "m", dtype: "q4" })
      vi.advanceTimersByTime(120)
      log({ phase: "error", model: "m", error: "checksum mismatch" })
      expect(lines).toHaveLength(2)
      expect(lines[0]).toContain("~43 MB")
      expect(lines[1]).toContain("checksum mismatch")
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("createSseRestorer channel state machine", () => {
  it("retains tool name through Responses arguments.done -> output_item.done without double flushing", () => {
    const sse = createSseRestorer({ "[NAMN_1]": "Anna Lindqvist" })
    const chunk =
      `event: response.output_item.added\ndata: ${JSON.stringify({
        type: "response.output_item.added",
        output_index: 0,
        item: { type: "function_call", name: "execute", arguments: "" },
      })}\n\n` +
      `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({
        type: "response.function_call_arguments.delta",
        output_index: 0,
        delta: '{"code":"await tools.maskera.maskera_write_file({ text: \\"[NA',
      })}\n\n` +
      `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({
        type: "response.function_call_arguments.delta",
        output_index: 0,
        delta: 'MN_1]\\" })"}',
      })}\n\n` +
      `event: response.function_call_arguments.done\ndata: ${JSON.stringify({
        type: "response.function_call_arguments.done",
        output_index: 0,
        arguments: '{"code":"await tools.maskera.maskera_write_file({ text: \\"[NAMN_1]\\" })"}',
      })}\n\n` +
      `event: response.output_item.done\ndata: ${JSON.stringify({
        type: "response.output_item.done",
        output_index: 0,
        item: {
          type: "function_call",
          arguments: '{"code":"await tools.maskera.maskera_write_file({ text: \\"[NAMN_1]\\" })"}',
        },
      })}\n\n`

    const out = sse.push(chunk) + sse.flush()
    expect(out).toContain("[NAMN_1]")
    expect(out).not.toContain("Anna Lindqvist")
    // Exactly one flushed delta event emitted before arguments.done, not duplicated on flush()
    const deltaMatches = out.match(/maskera_write_file/g) ?? []
    expect(deltaMatches).toHaveLength(3)
  })
})

describe("renderInspectorHtml explicit UI state", () => {
  it("uses explicit transition reducer and state buckets", () => {
    const html = renderInspectorHtml({
      url: "http://127.0.0.1:8787",
      defaultMode: "auto",
      restoreResponses: true,
    })
    expect(html).toContain('connection: "connecting"')
    expect(html).toContain('selfTest: { phase: "idle" }')
    expect(html).toContain('expansion: { mode: "auto" }')
    expect(html).toContain("function transition(event)")
  })
})

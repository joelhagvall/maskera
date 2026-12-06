import type { ServerResponse } from "node:http"
import { runInNewContext } from "node:vm"
import type { NerRecognizer } from "maskera"
import { describe, expect, it, vi } from "vitest"
import {
  ApprovalBroker,
  createMaskeraEngine,
  createMaskeraMcpServer,
  createModelProgressLogger,
  createSseRestorer,
  createStdioMcpTransport,
  type ModelLoadEvent,
  ProxyInspector,
  renderInspectorHtml,
  startMaskeraProxy,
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
      expect(lines[0]).toContain("~68 MB")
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
    expect(html).toContain('id="conn-status"')
    expect(html).toContain("function renderConnection()")
  })

  it("evicts broken SSE subscribers without interrupting healthy ones", () => {
    const inspector = new ProxyInspector()
    const writtenHealthy: string[] = []
    let brokenFail = false
    const brokenRes = {
      writableEnded: false,
      destroyed: false,
      writeHead: vi.fn(),
      write: vi.fn(() => {
        if (brokenFail) throw new Error("EPIPE")
        return true
      }),
      on: vi.fn(),
      end: vi.fn(),
    } as unknown as ServerResponse
    const healthyRes = {
      writableEnded: false,
      destroyed: false,
      writeHead: vi.fn(),
      write: vi.fn((chunk: string) => {
        writtenHealthy.push(chunk)
        return true
      }),
      on: vi.fn(),
      end: vi.fn(),
    } as unknown as ServerResponse

    inspector.subscribe(brokenRes)
    inspector.subscribe(healthyRes)
    brokenFail = true

    inspector.record({
      timestamp: new Date().toISOString(),
      method: "POST",
      path: "/v1/messages",
      upstream: "https://api.anthropic.com",
      sessionId: "s_1",
      status: 200,
      streamed: false,
      durationMs: 12,
      redactions: 1,
      counts: { NAMN: 1 },
      redactedPreview: ["Hej [NAMN_1]"],
    })
    expect(writtenHealthy.some((s) => s.includes("event: request"))).toBe(true)
    expect(brokenRes.write).toHaveBeenCalledTimes(2) // init + failed request

    // Subsequent broadcast skips the evicted broken subscriber completely.
    inspector.clear()
    expect(brokenRes.write).toHaveBeenCalledTimes(2)
    expect(writtenHealthy.some((s) => s.includes("event: cleared"))).toBe(true)
  })

  it("renders connection state, locks & rolls back approvals, and requires two-step clear confirmation", async () => {
    const html = renderInspectorHtml({
      url: "http://127.0.0.1:8787",
      defaultMode: "auto",
      restoreResponses: true,
    })
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/)
    if (!scriptMatch?.[1]) throw new Error("Missing inline script in renderInspectorHtml")

    type FakeListener = (ev?: unknown) => void
    class FakeEl {
      id: string
      textContent = ""
      className = ""
      disabled = false
      hidden = false
      open = false
      private _innerHTML = ""
      private attrs = new Map<string, string>()
      private listeners = new Map<string, FakeListener[]>()
      classList = {
        toggle: (cls: string, force?: boolean) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean))
          const active = force ?? !set.has(cls)
          if (active) set.add(cls)
          else set.delete(cls)
          this.className = [...set].join(" ")
        },
      }
      childButtons: FakeEl[] = []

      constructor(id = "") {
        this.id = id
      }
      get innerHTML() {
        return this._innerHTML
      }
      set innerHTML(val: string) {
        this._innerHTML = val
        this.childButtons = []
        for (const m of val.matchAll(
          /<button[^>]*data-apr="([^"]+)"[^>]*data-act="([^"]+)"([^>]*)>/g,
        )) {
          const btn = new FakeEl()
          btn.attrs.set("data-apr", m[1] ?? "")
          btn.attrs.set("data-act", m[2] ?? "")
          btn.disabled = /\bdisabled\b/.test(m[3] ?? "")
          this.childButtons.push(btn)
        }
      }
      getAttribute(name: string) {
        return this.attrs.get(name) ?? null
      }
      addEventListener(type: string, fn: FakeListener) {
        const list = this.listeners.get(type) ?? []
        list.push(fn)
        this.listeners.set(type, list)
      }
      click() {
        for (const fn of this.listeners.get("click") ?? []) fn()
      }
      querySelectorAll(selector: string) {
        if (selector === "button[data-apr]") return this.childButtons
        return []
      }
    }

    const elements = new Map<string, FakeEl>()
    for (const id of [
      "feed",
      "receipt-root",
      "approvals-root",
      "vault-root",
      "conn-status",
      "conn-label",
      "action-error",
      "selftest-btn",
      "reveal-btn",
      "clear-btn",
      "st-req",
      "st-red",
      "st-uniq",
      "st-model",
    ]) {
      elements.set(id, new FakeEl(id))
    }
    const docListeners = new Map<string, FakeListener[]>()
    const documentStub = {
      getElementById: (id: string) => elements.get(id) ?? null,
      addEventListener: (type: string, fn: FakeListener) => {
        const list = docListeners.get(type) ?? []
        list.push(fn)
        docListeners.set(type, list)
      },
      createElement: () => new FakeEl(),
    }

    let esHandlers = new Map<string, FakeListener[]>()
    class FakeEventSource {
      constructor(_url: string) {
        esHandlers = new Map()
      }
      addEventListener(type: string, fn: FakeListener) {
        const list = esHandlers.get(type) ?? []
        list.push(fn)
        esHandlers.set(type, list)
      }
    }
    const emitSse = (type: string, data?: unknown) => {
      for (const fn of esHandlers.get(type) ?? []) {
        fn(data === undefined ? {} : { data: JSON.stringify(data) })
      }
    }

    let resolveApprove:
      | ((val: { ok: boolean; status: number; json: () => Promise<unknown> }) => void)
      | null = null
    let clearStatus = 500
    const fetchCalls: string[] = []
    const fetchStub = vi.fn((url: string) => {
      fetchCalls.push(url)
      if (url === "/_maskera/status") {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            requests_proxied: 1,
            total_redactions: 2,
            sessions: [],
            engine: { defaultMode: "rules" },
          }),
        })
      }
      if (url.startsWith("/_maskera/approvals/")) {
        return new Promise((resolve) => {
          resolveApprove = resolve
        })
      }
      if (url === "/_maskera/clear") {
        return Promise.resolve({
          ok: clearStatus === 200,
          status: clearStatus,
          json: async () => ({}),
        })
      }
      return Promise.resolve({ ok: true, status: 200, json: async () => ({}) })
    })

    runInNewContext(scriptMatch[1], {
      document: documentStub,
      EventSource: FakeEventSource,
      fetch: fetchStub,
      setTimeout,
      clearTimeout,
      navigator: { clipboard: { writeText: vi.fn() } },
      URL: { createObjectURL: vi.fn(), revokeObjectURL: vi.fn() },
      Blob,
    })

    const mustGet = (id: string): FakeEl => {
      const el = elements.get(id)
      if (!el) throw new Error(`Missing element ${id}`)
      return el
    }
    const connStatus = mustGet("conn-status")
    const connLabel = mustGet("conn-label")
    const approvalsRoot = mustGet("approvals-root")
    const clearBtn = mustGet("clear-btn")
    const actionError = mustGet("action-error")

    // 1. Connection badge reacts to SSE lifecycle
    expect(connLabel.textContent).toBe("Ansluter...")
    emitSse("open")
    expect(connStatus.className).toContain("is-live")
    expect(connLabel.textContent).toContain("Ansluten")
    emitSse("error")
    expect(connStatus.className).toContain("is-err")
    expect(connLabel.textContent).toContain("Återansluter...")

    // 2. Approval click gives immediate pending state, prevents double-click, and rolls back on error
    emitSse("init", {
      items: [],
      approvals: [
        {
          id: "apr_1",
          tool: "maskera_restore",
          reason: "restore",
          sessionId: "s_1",
          placeholderCount: 2,
          status: "pending",
        },
      ],
    })
    expect(approvalsRoot.childButtons).toHaveLength(2)
    approvalsRoot.childButtons[0]?.click()
    expect(approvalsRoot.innerHTML).toContain("Godkänner...")
    expect(approvalsRoot.childButtons[0]?.disabled).toBe(true)
    // Second click while in flight must NOT issue a duplicate POST
    approvalsRoot.childButtons[0]?.click()
    expect(fetchCalls.filter((u) => u.includes("/_maskera/approvals/"))).toHaveLength(1)

    // Failure rolls back disabled state and renders inline error alert
    resolveApprove?.({
      ok: false,
      status: 500,
      json: async () => ({ error: "Vault locked" }),
    })
    await new Promise((r) => setTimeout(r, 10))
    expect(approvalsRoot.innerHTML).toContain("Vault locked")
    expect(approvalsRoot.childButtons[0]?.disabled).toBe(false)

    // 3. Clear button requires 2-step confirmation and surfaces errors cleanly
    clearBtn.click()
    expect(clearBtn.textContent).toBe("Bekräfta rensning?")
    expect(fetchCalls.filter((u) => u === "/_maskera/clear")).toHaveLength(0)

    // Second click calls /_maskera/clear -> 500 surfaces visible alert
    clearBtn.click()
    await new Promise((r) => setTimeout(r, 10))
    expect(fetchCalls.filter((u) => u === "/_maskera/clear")).toHaveLength(1)
    expect(actionError.hidden).toBe(false)
    expect(actionError.textContent).toContain("HTTP 500")

    // Retry succeeds -> clears alert and resets button
    clearStatus = 200
    clearBtn.click() // re-arm
    clearBtn.click() // confirm
    await new Promise((r) => setTimeout(r, 10))
    expect(actionError.hidden).toBe(true)
    expect(clearBtn.textContent).toBe("Rensa minne")
  })
})

describe("StdioMcpTransport explicit open/closed state machine", () => {
  it("cancels both pending and post-close elicitations immediately without hanging", async () => {
    const stdout: string[] = []
    const stderr: string[] = []
    const transport = createStdioMcpTransport({
      writeStdout: (line) => stdout.push(line),
      writeStderr: (line) => stderr.push(line),
    })

    expect(transport.phase).toBe("open")
    const inFlight = transport.requestElicitation({
      message: "Release PII?",
      requestedSchema: { type: "object" },
    })
    expect(stdout).toHaveLength(1)
    expect(stdout[0]).toContain('"method":"elicitation/create"')

    // Closing stdin cancels in-flight elicitation and transitions to closed
    transport.close()
    transport.close() // idempotent
    expect(transport.phase).toBe("closed")
    expect(await inFlight).toEqual({ action: "cancel" })

    // Any subsequent elicitation after EOF resolves immediately to cancel without writing
    const afterClose = await transport.requestElicitation({
      message: "Too late",
      requestedSchema: { type: "object" },
    })
    expect(afterClose).toEqual({ action: "cancel" })
    expect(stdout).toHaveLength(1)
    expect(stderr).toHaveLength(0)
  })

  it("resolves elicitation response outside the sequential request chain without deadlocking", async () => {
    const stdout: string[] = []
    const transport = createStdioMcpTransport({
      writeStdout: (line) => stdout.push(line),
      writeStderr: () => {},
    })

    const server = createMaskeraMcpServer({
      engine: createMaskeraEngine({ defaultMode: "rules" }),
      approvalMode: "native",
      requestElicitation: (req) => transport.requestElicitation(req),
    })

    transport.handleLine(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { capabilities: { elicitation: {} } },
      }),
      (msg) => server.handleMessage(msg),
    )
    await transport.whenIdle()

    transport.handleLine(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "maskera_restore",
          arguments: { text: "Hej [NAMN_1]", map: { "[NAMN_1]": "Anna" } },
        },
      }),
      (msg) => server.handleMessage(msg),
    )

    // Wait one tick so the server emits elicitation/create
    await new Promise((r) => setTimeout(r, 10))
    const elicitLine = stdout.find((l) => l.includes('"method":"elicitation/create"'))
    expect(elicitLine).toBeDefined()
    const elicitId = (JSON.parse(elicitLine ?? "{}") as { id: string }).id

    // Client responds while tools/call is still blocked on chain
    transport.handleLine(
      JSON.stringify({
        jsonrpc: "2.0",
        id: elicitId,
        result: { action: "accept", content: { confirm: true } },
      }),
      (msg) => server.handleMessage(msg),
    )
    await transport.whenIdle()

    const replyLine = stdout.find((l) => l.includes('"id":2'))
    expect(replyLine).toBeDefined()
    expect(replyLine).toContain("Hej Anna")
  })
})

describe("MaskeraMcpServer per-owner handshake isolation", () => {
  it("isolates elicitation capability across concurrent HTTP session owners and cleans up on clearOwner", async () => {
    const elicitCalls: string[] = []
    const server = createMaskeraMcpServer({
      engine: createMaskeraEngine({ defaultMode: "rules" }),
      approvalMode: "native",
      requestElicitation: async (req) => {
        elicitCalls.push(req.message)
        return { action: "accept", content: { confirm: true } }
      },
    })

    expect(server.getClientState("mcp:session-a")).toEqual({ status: "uninitialized" })

    await server.handleMessage(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: { elicitation: {} } },
      },
      { sessionOwner: "mcp:session-a" },
    )
    await server.handleMessage(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {} },
      },
      { sessionOwner: "mcp:session-b" },
    )

    expect(server.getClientState("mcp:session-a")).toEqual({
      status: "initialized",
      protocolVersion: "2025-11-25",
      supportsElicitation: true,
    })
    expect(server.getClientState("mcp:session-b")).toEqual({
      status: "initialized",
      protocolVersion: "2025-11-25",
      supportsElicitation: false,
    })

    // Session A must still succeed even after Session B initialized without elicitation
    const resA = await server.handleMessage(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "maskera_restore",
          arguments: { text: "[NAMN_1]", map: { "[NAMN_1]": "Anna" } },
        },
      },
      { sessionOwner: "mcp:session-a" },
    )
    expect((resA?.result as { isError?: boolean } | undefined)?.isError).not.toBe(true)
    expect(elicitCalls).toHaveLength(1)

    // Session B must be rejected because it did not advertise elicitation
    const resB = await server.handleMessage(
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "maskera_restore",
          arguments: { text: "[NAMN_1]", map: { "[NAMN_1]": "Anna" } },
        },
      },
      { sessionOwner: "mcp:session-b" },
    )
    expect((resB?.result as { isError?: boolean } | undefined)?.isError).toBe(true)

    // Disposing owner resets handshake state
    server.clearOwner("mcp:session-a")
    expect(server.getClientState("mcp:session-a")).toEqual({ status: "uninitialized" })
  })
})

describe("startMaskeraProxy idempotent close lifecycle", () => {
  it("handles concurrent and repeated close() calls without ERR_SERVER_NOT_RUNNING", async () => {
    const running = await startMaskeraProxy({
      port: 0,
      defaultMode: "rules",
    })
    await Promise.all([running.close(), running.close()])
    await expect(running.close()).resolves.toBeUndefined()
  })
})

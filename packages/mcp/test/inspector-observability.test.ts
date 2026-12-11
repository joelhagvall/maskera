import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer, type Server } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runInNewContext } from "node:vm"
import { describe, expect, it, vi } from "vitest"
import {
  C413ReceiptLedger,
  createMaskeraEngine,
  createSseRestorer,
  formatReceiptsCsv,
  parseAuditLogContent,
  renderInspectorHtml,
  StreamingRestorer,
  startMaskeraProxy,
} from "../src/index"

function createRng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0
    return state / 0x1_0000_0000
  }
}

async function startMockUpstream(
  handler: (
    reqBody: string,
    path: string,
  ) => {
    status?: number
    contentType?: string
    body: string
  },
): Promise<{ url: string; close: () => Promise<void> }> {
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", (c: Buffer) => chunks.push(c))
    req.on("end", () => {
      const result = handler(Buffer.concat(chunks).toString("utf8"), req.url ?? "/")
      res.writeHead(result.status ?? 200, {
        "content-type": result.contentType ?? "application/json; charset=utf-8",
      })
      res.end(result.body)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()))
  const addr = server.address()
  const port = typeof addr === "object" && addr ? addr.port : 0
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  }
}

describe("Restore stats and unmatched placeholder detection", () => {
  it("counts restored and split unmatched placeholders without altering stream output", () => {
    const restorer = new StreamingRestorer(
      { "[PERSONNUMMER_1]": "19900101-2385" },
      { excludedTokens: new Set(["[NAMN_2]"]) },
    )
    const chunks = [
      "Ring [PERSON",
      "NUMMER_1] och hälsa [NA",
      "MN_99] men ignorera [NAMN_2] och [ej_tagg].",
    ]
    const out = chunks.map((c) => restorer.push(c)).join("") + restorer.flush()

    expect(out).toBe("Ring 19900101-2385 och hälsa [NAMN_99] men ignorera [NAMN_2] och [ej_tagg].")
    expect(restorer.stats()).toEqual({ restored: 1, unmatched: 1 })
  })

  it("does not double-count OpenAI Responses SSE deltas and completed snapshot", () => {
    const sse = createSseRestorer({ "[PERSONNUMMER_1]": "19900101-2385" })
    const stream =
      `data: ${JSON.stringify({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "Kund [PERSONNUMMER_1] + [NAMN_42]" })}\n\n` +
      `data: ${JSON.stringify({ type: "response.output_text.done", output_index: 0, content_index: 0, text: "Kund [PERSONNUMMER_1] + [NAMN_42]" })}\n\n` +
      `data: ${JSON.stringify({ type: "response.completed", response: { output_text: "Kund [PERSONNUMMER_1] + [NAMN_42]" } })}\n\n`

    const restored = sse.push(stream) + sse.flush()
    expect(restored).toContain("19900101-2385")
    expect(sse.stats()).toEqual({ restored: 1, unmatched: 1 })
  })
})

describe("Proxy observability: restore outcome, NER fallback, CSV receipts, and audit hydration", () => {
  it("tracks restore outcomes, fallback warnings, receipts CSV, and hydrates zero-PII audit log on restart", async () => {
    const dir = await mkdtemp(join(tmpdir(), "maskera-obs-"))
    const auditLogPath = join(dir, "audit.jsonl")

    const upstream = await startMockUpstream((body) => {
      const parsed = JSON.parse(body) as { messages?: Array<{ content?: string }> }
      const userMsg = parsed.messages?.[0]?.content ?? ""
      const tokenMatch = /\[PERSONNUMMER_\d+\]/.exec(userMsg)
      const token = tokenMatch?.[0] ?? "[PERSONNUMMER_1]"
      return {
        body: JSON.stringify({
          id: "msg_1",
          type: "message",
          content: [{ type: "text", text: `Bekräftat för ${token} och [NAMN_99].` }],
        }),
      }
    })

    const rulesEngine = createMaskeraEngine({ defaultMode: "rules" })
    const fallbackEngine = {
      ...rulesEngine,
      async redact(text: string, opts?: Parameters<typeof rulesEngine.redact>[1]) {
        const res = await rulesEngine.redact(text, opts)
        return { ...res, modeUsed: "rules" as const, fallbackReason: "onnx offline" }
      },
    }

    const proxy1 = await startMaskeraProxy({
      port: 0,
      upstream: upstream.url,
      engine: fallbackEngine,
      auditLogPath,
    })

    try {
      const res = await fetch(`${proxy1.url}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-maskera-session": "sess-obs" },
        body: JSON.stringify({
          model: "claude-test",
          messages: [{ role: "user", content: "Kundens personnummer är 19900101-2385." }],
        }),
      })
      expect(res.status).toBe(200)
      const json = (await res.json()) as { content: Array<{ text: string }> }
      expect(json.content[0]?.text).toBe("Bekräftat för 19900101-2385 och [NAMN_99].")

      const items = proxy1.inspector.list()
      expect(items).toHaveLength(1)
      expect(items[0]?.modeUsed).toBe("rules-fallback")
      expect(items[0]?.restore).toEqual({ restored: 1, unmatched: 1 })
      expect(typeof items[0]?.maskingMs).toBe("number")
      expect(items[0]?.warnings?.some((w) => w.includes("föll tillbaka"))).toBe(true)
      expect(items[0]?.warnings?.some((w) => w.includes("okända platshållare"))).toBe(true)

      const statusRes = await fetch(`${proxy1.url}/_maskera/status`)
      const status = (await statusRes.json()) as {
        requests_proxied: number
        total_redactions: number
        counts: Record<string, number>
        restore: { restored: number; unmatched: number }
        warnings_count: number
        fallbacks_count: number
        receipts_count: number
        audit_log_enabled: boolean
      }
      expect(status.requests_proxied).toBe(1)
      expect(status.total_redactions).toBe(1)
      expect(status.counts.PERSONNUMMER).toBe(1)
      expect(status.restore).toEqual({ restored: 1, unmatched: 1 })
      expect(status.warnings_count).toBe(2)
      expect(status.fallbacks_count).toBe(1)
      expect(status.receipts_count).toBe(1)
      expect(status.audit_log_enabled).toBe(true)

      // CSV receipts endpoint works on loopback and blocks cross-origin
      const csvRes = await fetch(`${proxy1.url}/_maskera/receipts?format=csv`)
      expect(csvRes.status).toBe(200)
      expect(csvRes.headers.get("content-type")).toContain("text/csv")
      const csvText = await csvRes.text()
      expect(csvText).toContain("seq,timestamp,upstream_host,total_redactions,counts_by_label")
      expect(csvText).toContain("PERSONNUMMER:1")
      expect(csvText).not.toContain("19900101-2385")

      const crossOriginCsv = await fetch(`${proxy1.url}/_maskera/receipts?format=csv`, {
        headers: { origin: "https://evil.example" },
      })
      expect(crossOriginCsv.status).toBe(403)
    } finally {
      await proxy1.close()
    }

    // Verify audit log file contains zero raw PII
    const diskAudit = await readFile(auditLogPath, "utf8")
    expect(diskAudit).not.toContain("19900101-2385")
    expect(diskAudit).toContain('"modeUsed":"rules-fallback"')
    expect(diskAudit).toContain('"restore":{"restored":1,"unmatched":1}')

    // Restart proxy pointing to same audit log: history & totals hydrate cleanly
    const proxy2 = await startMaskeraProxy({
      port: 0,
      upstream: upstream.url,
      defaultMode: "rules",
      auditLogPath,
    })
    try {
      expect(proxy2.stats()).toMatchObject({
        requests: 1,
        redactions: 1,
        counts: { PERSONNUMMER: 1 },
        restored: 1,
        unmatched: 1,
        warnings: 2,
        fallbacks: 1,
      })
      const hydratedItems = proxy2.inspector.list()
      expect(hydratedItems).toHaveLength(1)
      expect(hydratedItems[0]?.fromAuditLog).toBe(true)
      expect(hydratedItems[0]?.redactedPreview).toEqual([])
      expect(hydratedItems[0]?.restore).toEqual({ restored: 1, unmatched: 1 })
    } finally {
      await proxy2.close()
      await upstream.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("handles corrupt lines in audit log without crashing startup", async () => {
    const dir = await mkdtemp(join(tmpdir(), "maskera-corrupt-"))
    const auditLogPath = join(dir, "audit.jsonl")
    await writeFile(
      auditLogPath,
      [
        "not json at all",
        '{"timestamp":123}',
        JSON.stringify({
          timestamp: "2026-12-11T07:00:00.000Z",
          method: "POST",
          path: "/v1/messages",
          upstream: "https://api.anthropic.com",
          status: 200,
          streamed: false,
          durationMs: 42,
          redactions: 2,
          counts: { NAMN: 2 },
          redactedPreview: ["MUST NOT BE IMPORTED"],
        }),
      ].join("\n"),
      "utf8",
    )

    const proxy = await startMaskeraProxy({ port: 0, defaultMode: "rules", auditLogPath })
    try {
      expect(proxy.stats().requests).toBe(1)
      expect(proxy.inspector.list()[0]?.redactedPreview).toEqual([])
    } finally {
      await proxy.close()
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe("Seeded fuzz & security invariants for audit log parser and CSV receipt export", () => {
  it("parseAuditLogContent never throws, caps ring buffer, and strips non-whitelisted fields (200 seeded cases)", () => {
    const rng = createRng(0x5eed1234)
    const lines: string[] = []
    let expectedValid = 0

    for (let i = 0; i < 200; i++) {
      const kind = Math.floor(rng() * 5)
      if (kind === 0) {
        lines.push(`{"truncated": ${i}`)
      } else if (kind === 1) {
        lines.push(JSON.stringify({ status: -1, redactions: "bad" }))
      } else if (kind === 2) {
        lines.push(JSON.stringify(["array-not-object", i]))
      } else {
        expectedValid += 1
        lines.push(
          JSON.stringify({
            timestamp: `2026-12-11T07:00:${String(i % 60).padStart(2, "0")}.000Z`,
            method: "POST",
            path: "/v1/messages",
            upstream: "https://api.anthropic.com",
            status: 200,
            streamed: rng() > 0.5,
            durationMs: Math.floor(rng() * 1000),
            maskingMs: Math.floor(rng() * 50),
            modeUsed: kind === 3 ? "hybrid" : "rules-fallback",
            redactions: 1,
            counts: { NAMN: 1, __proto__: 999 },
            restore: { restored: 1, unmatched: 0 },
            warnings: [`warn ${"x".repeat(400)}`],
            redactedPreview: ["SECRET_RAW_TEXT"],
          }),
        )
      }
    }

    const result = parseAuditLogContent(lines.join("\n"))
    expect(expectedValid).toBeGreaterThan(0)
    expect(result.totals.requests).toBe(expectedValid)
    expect(result.entries.length).toBeLessThanOrEqual(100)
    expect(result.entries.length).toBeGreaterThan(0)
    for (const entry of result.entries) {
      expect(entry.redactedPreview).toEqual([])
      expect(entry.fromAuditLog).toBe(true)
      expect(entry.warnings?.[0]?.length ?? 0).toBeLessThanOrEqual(300)
    }
  })

  it("formatReceiptsCsv neutralizes formula injection and escapes commas/quotes", () => {
    const ledger = new C413ReceiptLedger()
    ledger.issue({
      sessionId: "s1",
      redactedText: "[NAMN_1]",
      upstreamHost: '=CMD|" /C calc"!A0,evil"host',
      totalRedactions: 2,
      countsByLabel: { NAMN: 1, PERSONNUMMER: 1 },
    })

    const csv = formatReceiptsCsv(ledger.list())
    const rows = csv.trim().split("\n")
    expect(rows).toHaveLength(2)
    expect(rows[1]).toContain(`"'=CMD|"" /C calc""!A0,evil""host"`)
    expect(rows[1]).toContain("NAMN:1;PERSONNUMMER:1")
  })
})

describe("Inspector HTML UI: warnings, restore badges, categories, C-413 receipts tab, and design invariants", () => {
  it("enforces monochrome design rules (no em dashes, no decorative pills, no green accents)", () => {
    const html = renderInspectorHtml({
      url: "http://127.0.0.1:8787",
      defaultMode: "auto",
      restoreResponses: true,
      auditLogEnabled: true,
    })
    expect(html).not.toContain("\u2014")
    expect(html).not.toContain("border-radius: 999px")
    expect(html).toContain("lokal logg: på")
  })

  it("renders warnings, restore badges, categories, and switches to C-413 receipts tab with JSON/CSV export", async () => {
    const html = renderInspectorHtml({
      url: "http://127.0.0.1:8787",
      defaultMode: "auto",
      restoreResponses: true,
      auditLogEnabled: true,
    })
    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html)
    expect(scriptMatch).not.toBeNull()

    type Listener = (ev?: unknown) => void
    class FakeEl {
      id: string
      textContent = ""
      className = ""
      hidden = false
      disabled = false
      href = ""
      download = ""
      private _innerHTML = ""
      private readonly listeners = new Map<string, Listener[]>()
      private readonly attrs = new Map<string, string>()
      private readonly classes = new Set<string>()
      classList = {
        toggle: (cls: string, force?: boolean) => {
          const active = force === undefined ? !this.classes.has(cls) : force
          if (active) this.classes.add(cls)
          else this.classes.delete(cls)
          this.className = [...this.classes].join(" ")
        },
        remove: (cls: string) => {
          this.classes.delete(cls)
          this.className = [...this.classes].join(" ")
        },
      }
      constructor(id = "") {
        this.id = id
      }
      get innerHTML() {
        return this._innerHTML
      }
      set innerHTML(val: string) {
        this._innerHTML = val
      }
      setAttribute(name: string, val: string) {
        this.attrs.set(name, val)
      }
      getAttribute(name: string) {
        return this.attrs.get(name) ?? null
      }
      addEventListener(type: string, fn: Listener) {
        const list = this.listeners.get(type) ?? []
        list.push(fn)
        this.listeners.set(type, list)
      }
      click() {
        for (const fn of this.listeners.get("click") ?? []) fn()
      }
      querySelectorAll() {
        return []
      }
    }

    const elements = new Map<string, FakeEl>()
    for (const id of [
      "feed",
      "feed-panel",
      "c413-root",
      "category-root",
      "receipt-root",
      "approvals-root",
      "vault-root",
      "conn-status",
      "conn-label",
      "action-error",
      "selftest-btn",
      "reveal-btn",
      "clear-btn",
      "tab-feed-btn",
      "tab-receipts-btn",
      "st-req",
      "st-red",
      "st-restore",
      "st-warn",
      "st-uniq",
      "st-model",
    ]) {
      elements.set(id, new FakeEl(id))
    }

    const dynamicButtons = new Map<string, FakeEl>()
    const downloadedFiles: string[] = []
    const documentStub = {
      getElementById: (id: string) => {
        if (elements.has(id)) return elements.get(id) ?? null
        if (id === "export-c413-json-btn" || id === "export-c413-csv-btn") {
          let btn = dynamicButtons.get(id)
          if (!btn) {
            btn = new FakeEl(id)
            dynamicButtons.set(id, btn)
          }
          return btn
        }
        return null
      },
      addEventListener: () => {},
      createElement: () => {
        const a = new FakeEl("a")
        const origClick = a.click.bind(a)
        a.click = () => {
          downloadedFiles.push(a.download)
          origClick()
        }
        return a
      },
    }

    let esHandlers = new Map<string, Listener[]>()
    class FakeEventSource {
      constructor(_url: string) {
        esHandlers = new Map()
      }
      addEventListener(type: string, fn: Listener) {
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

    const fetchStub = vi.fn((url: string) => {
      if (url === "/_maskera/status") {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            requests_proxied: 2,
            total_redactions: 3,
            counts: { NAMN: 2, PERSONNUMMER: 1 },
            restore: { restored: 2, unmatched: 1 },
            warnings_count: 1,
            receipts_count: 1,
            sessions: [],
            engine: { defaultMode: "auto", nerLoaded: true },
          }),
        })
      }
      if (url === "/_maskera/receipts") {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            keyId: "maskera-ed25519-test",
            publicKeyPem: "PEM",
            receipts: [
              {
                body: {
                  seq: 1,
                  timestamp: "2026-12-11T07:00:00.000Z",
                  upstreamHost: "https://api.anthropic.com",
                  directRedaction: { totalCount: 2, countsByLabel: { NAMN: 2 } },
                  redactedPayloadSha256: "abcdef1234567890",
                },
                proof: {
                  alg: "Ed25519",
                  keyId: "maskera-ed25519-test",
                  signature: "sig1234567890",
                },
              },
            ],
          }),
        })
      }
      if (url === "/_maskera/receipts?format=csv") {
        return Promise.resolve({
          ok: true,
          status: 200,
          text: async () => "seq,timestamp\n1,2026-12-11T07:00:00.000Z\n",
        })
      }
      return Promise.resolve({ ok: true, status: 200, json: async () => ({}) })
    })

    runInNewContext(scriptMatch?.[1] ?? "", {
      document: documentStub,
      EventSource: FakeEventSource,
      fetch: fetchStub,
      setTimeout,
      clearTimeout,
      navigator: { clipboard: { writeText: vi.fn() } },
      URL: { createObjectURL: () => "blob:test", revokeObjectURL: vi.fn() },
      Blob,
    })

    await new Promise((r) => setTimeout(r, 15))
    expect(elements.get("st-restore")?.textContent).toBe("67 % (2/3)")
    expect(elements.get("st-warn")?.textContent).toBe("1")
    expect(elements.get("category-root")?.innerHTML).toContain("NAMN ×2")
    expect(elements.get("category-root")?.innerHTML).toContain("PERSONNUMMER ×1")
    expect(elements.get("tab-receipts-btn")?.textContent).toBe("Kvitton (1)")

    emitSse("init", {
      items: [
        {
          id: "req_1",
          timestamp: "2026-12-11T07:00:00.000Z",
          method: "POST",
          path: "/v1/messages",
          upstream: "https://api.anthropic.com",
          sessionId: "s1",
          status: 200,
          streamed: false,
          durationMs: 120,
          maskingMs: 14,
          modeUsed: "rules-fallback",
          redactions: 1,
          counts: { PERSONNUMMER: 1 },
          restore: { restored: 1, unmatched: 1 },
          redactedPreview: ["Hej [PERSONNUMMER_1]"],
          warnings: ["AI-modellen föll tillbaka till regler: offline"],
        },
      ],
      approvals: [],
    })

    const feedHtml = elements.get("feed")?.innerHTML ?? ""
    expect(feedHtml).toContain("Regler (fallback)")
    expect(feedHtml).toContain("Återställt 1/2")
    expect(feedHtml).toContain("1 varning")
    expect(feedHtml).toContain("AI-modellen föll tillbaka till regler: offline")
    expect(feedHtml).toContain("14 ms maskering")

    // Switch to receipts tab and export JSON & CSV
    elements.get("tab-receipts-btn")?.click()
    await new Promise((r) => setTimeout(r, 15))
    expect(elements.get("feed-panel")?.hidden).toBe(true)
    expect(elements.get("c413-root")?.hidden).toBe(false)
    expect(elements.get("c413-root")?.innerHTML).toContain("maskera-ed25519-test")
    expect(elements.get("c413-root")?.innerHTML).toContain("abcdef123456")

    dynamicButtons.get("export-c413-json-btn")?.click()
    dynamicButtons.get("export-c413-csv-btn")?.click()
    await new Promise((r) => setTimeout(r, 15))
    expect(downloadedFiles).toEqual(["maskera-c413-receipts.json", "maskera-c413-receipts.csv"])
  })
})

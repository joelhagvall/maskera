import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer, type Server } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
  C413ReceiptLedger,
  createMaskeraEngine,
  createSseRestorer,
  formatReceiptsCsv,
  parseAuditLogContent,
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

// @vitest-environment jsdom
import { runInNewContext } from "node:vm"
import { afterEach, describe, expect, it, vi } from "vitest"
import { LABEL_META } from "../../../apps/demo/src/labels"
import { renderInspectorHtml } from "../src/inspector"

const html = renderInspectorHtml({
  url: "http://127.0.0.1:8787",
  defaultMode: "hybrid",
  restoreResponses: true,
  auditLogEnabled: true,
})
const item = {
  id: "req_1",
  timestamp: "2026-12-11T07:00:00.000Z",
  method: "POST",
  path: "/v1/messages",
  upstream: "api.anthropic.com",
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
}
const stats = {
  requests_proxied: 2,
  total_redactions: 3,
  counts: { NAMN: 2, PERSONNUMMER: 1 },
  restore: { restored: 2, unmatched: 1 },
  warnings_count: 1,
  receipts_count: 1,
  sessions: [],
  engine: { defaultMode: "hybrid", nerLoaded: true },
}
const json = (body: unknown, status = 200) => ({
  ok: status === 200,
  status,
  json: async () => body,
})
function setup(respond: (url: string) => unknown = () => json(stats)) {
  const doc = new DOMParser().parseFromString(html, "text/html")
  const handlers = new Map<string, (event: { data: string }) => void>()
  class Events {
    addEventListener(name: string, cb: (event: { data: string }) => void) {
      handlers.set(name, cb)
    }
  }
  const emit = (type: string, data: unknown = {}) => {
    const listener = handlers.get(type)
    if (!listener) throw new Error(`Unbound event ${type}`)
    listener({ data: JSON.stringify(data) })
  }
  function get(selector: string) {
    const node = doc.querySelector<HTMLElement>(selector)
    if (!node) throw new Error(`Missing ${selector}`)
    return node
  }
  const downloads: string[] = []
  // jsdom has neither a native dialog top layer nor downloads. Exercise both in inspector-ui.mjs too.
  for (const dialog of doc.querySelectorAll("dialog")) {
    dialog.showModal = () => {
      dialog.open = true
    }
    dialog.close = () => {
      dialog.open = false
    }
  }
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    downloads.push(this.download)
  })
  const fetch = vi.fn(respond)
  runInNewContext(get("script").textContent ?? "", {
    document: doc,
    matchMedia: () => ({ matches: false }),
    EventSource: Events,
    fetch,
    setTimeout,
    URL: { createObjectURL: () => "blob:test", revokeObjectURL: vi.fn() },
    Blob,
  })
  return { doc, get, emit, fetch, downloads }
}

describe("Standalone inspector", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })
  it("keeps the monochrome shell and matches every demo token in both themes", () => {
    expect(html).not.toContain("\u2014")
    expect(html).not.toMatch(/border-radius:\s*999|text-transform:\s*uppercase/)
    const entries = Object.entries(LABEL_META)
    expect(entries.length).toBeGreaterThan(20)
    for (const [label, { color: light, dark }] of entries) {
      for (const color of [light, dark])
        expect(html).toContain(`.tok[data-label="${label}"]{--tone:${color}}`)
    }
    const { get } = setup()
    expect(get("#options").textContent).toContain("Lokal loggPå")
  })

  it("renders warnings, restore statistics, tabs and both receipt exports", async () => {
    const { emit, fetch, get, downloads } = setup((url) => {
      if (url === "/_maskera/status") return json(stats)
      if (url.endsWith("?format=csv")) return { ok: true, text: async () => "seq,timestamp\n" }
      return json({
        keyId: "maskera-ed25519-test",
        receipts: [
          {
            body: {
              seq: 1,
              timestamp: item.timestamp,
              upstreamHost: item.upstream,
              directRedaction: { totalCount: 2, countsByLabel: { NAMN: 2 } },
              redactedPayloadSha256: "abcdef1234567890",
            },
            proof: { signature: "sig1234567890" },
          },
        ],
      })
    })
    emit("open")
    emit("init", { items: [item] })
    await vi.waitFor(() => expect(get("#st-restore").textContent).toBe("67 %"))
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(get("#restore-ratio").textContent).toBe("2/3")
    expect(get("#st-warn").textContent).toBe("1")
    expect(get("#receipt-count").textContent).toBe("1")
    expect(get("#category-root").textContent).toContain("Namn2")
    expect(get("#category-root").textContent).toContain("Personnummer1")
    for (const text of [
      "Regler (fallback)",
      "Återställt 1/2",
      "1 varning",
      item.warnings[0],
      "14 ms maskering",
    ]) {
      expect(get("#detail").textContent).toContain(text)
    }
    get("#tab-receipts-btn").click()
    await vi.waitFor(() => expect(get("#c413-root").textContent).toContain("maskera-ed25519-test"))
    expect(get("#feed-panel").hidden).toBe(true)
    expect(get("#c413-root").hidden).toBe(false)
    expect(get("#c413-root").textContent).toContain("abcdef123456")
    get("#export-c413-json-btn").click()
    get("#export-c413-csv-btn").click()
    await vi.waitFor(() =>
      expect(downloads).toEqual(["maskera-c413-receipts.json", "maskera-c413-receipts.csv"]),
    )
  })

  it("reacts to connection changes, locks approval in flight and rolls back on error", async () => {
    const pending = Promise.withResolvers<ReturnType<typeof json>>()
    const { emit, get, fetch } = setup((url) =>
      url.includes("/approvals/") ? pending.promise : json(stats),
    )
    expect(get("#conn-label").textContent).toBe("Ansluter…")
    emit("open")
    expect(get("#conn-status").className).toContain("is-live")
    expect(get("#conn-label").textContent).toContain("Ansluten")
    emit("error")
    expect(get("#conn-status").className).toContain("is-err")
    expect(get("#conn-label").textContent).toContain("Återansluter…")
    emit("init", {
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
    const approve = () => get('[data-act="approve"]')
    const first = approve()
    first.click()
    expect(approve().textContent).toBe("Godkänner…")
    expect(approve().hasAttribute("disabled")).toBe(true)
    first.click()
    expect(fetch.mock.calls.filter(([url]) => url.includes("/approvals/"))).toHaveLength(1)
    pending.resolve(json({ error: "Vault locked" }, 500))
    await vi.waitFor(() => expect(get("#approvals-root").textContent).toContain("Vault locked"))
    expect(approve().hasAttribute("disabled")).toBe(false)
  })

  it("confirms before clearing, surfaces errors, retries and resets", async () => {
    let code = 500
    const { emit, get, fetch } = setup((url) =>
      url.endsWith("/clear") ? json({}, code) : json(stats),
    )
    emit("init", { items: [item] })
    const dialog = get("#clear-dialog")
    get("#clear-open").click()
    expect(dialog.hasAttribute("open")).toBe(true)
    expect(fetch.mock.calls.filter(([url]) => url.endsWith("/clear"))).toHaveLength(0)
    get("#clear-btn").click()
    await vi.waitFor(() => expect(get("#action-error").textContent).toContain("HTTP 500"))
    expect(get("#action-error").hidden).toBe(false)
    expect(dialog.hasAttribute("open")).toBe(true)
    code = 200
    get("#clear-btn").click()
    await vi.waitFor(() => expect(dialog.hasAttribute("open")).toBe(false))
    expect(get("#action-error").hidden).toBe(true)
    expect(get("#empty").hidden).toBe(false)
    expect(get("#clear-btn").textContent).toBe("Rensa minne")
  })

  it("never renders a late vault response after hiding, switching views or clearing", async () => {
    for (const mode of ["hide", "tab", "clear", "disconnect"]) {
      const delayed = Promise.withResolvers<ReturnType<typeof json>>()
      let reads = 0
      const { get, emit, doc } = setup((url) => {
        if (!url.endsWith("/vault")) return json(stats)
        reads++
        return reads === 1 ? json({}, 500) : delayed.promise
      })
      emit("init", { items: [item] })
      get("#tab-vault-btn").click()
      expect(reads).toBe(0)
      get("#reveal-btn").click()
      await vi.waitFor(() => expect(get("#retry-vault-btn")).toBeTruthy())
      get("#retry-vault-btn").click()
      if (mode === "hide") get("#reveal-btn").click()
      if (mode === "tab") get("#tab-feed-btn").click()
      if (mode === "clear") emit("cleared")
      if (mode === "disconnect") emit("error")
      delayed.resolve(
        json({ entries: [{ token: "[NAMN_1]", value: "DO_NOT_SHOW", sessionId: "test" }] }),
      )
      await new Promise((resolve) => setImmediate(resolve))
      expect(reads).toBe(2)
      expect(doc.body.textContent).not.toContain("DO_NOT_SHOW")
      expect(get("#vault-root").childElementCount).toBe(0)
      expect(get("#reveal-btn").getAttribute("aria-expanded")).toBe("false")
    }
  })

  it("keeps a pinned request through a burst, then resumes at the newest matching row", async () => {
    const { get, doc, emit, fetch } = setup()
    emit("init", { items: [item] })
    get(".item").click()
    for (let i = 2; i <= 100; i++) emit("request", { ...item, id: `req_${i}`, path: `/test/${i}` })
    expect(doc.querySelectorAll(".item")).toHaveLength(100)
    expect(get('[aria-current="true"]').dataset.id).toBe("req_1")
    expect(get("#detail h2").textContent).toBe("POST /v1/messages")
    get("#follow").click()
    expect(get("#detail h2").textContent).toBe("POST /test/100")
    get(".item").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }))
    expect(get('[aria-current="true"]').dataset.id).toBe("req_99")
    emit("request", { ...item, id: "req_101" })
    expect(doc.querySelectorAll(".item")).toHaveLength(100)
    expect(doc.querySelector('[data-id="req_1"]')).toBeNull()
    await new Promise((resolve) => setImmediate(resolve))
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it("renders escaped snippets and assigns colors only to complete placeholders", () => {
    const { emit, get, doc } = setup()
    emit("init", {
      items: [
        {
          ...item,
          redactedPreview: ["<b>Hej</b> [NAMN_1] [IP_ADRESS_2] [NAMN_3"],
          counts: { "<b>label</b>": 1 },
          path: "<img src=x>",
          warnings: ["<em>warning</em>"],
        },
      ],
    })
    expect(get(".preview").textContent).toContain("<b>Hej</b>")
    expect(doc.querySelector("#detail b,#detail img,#detail em")).toBeNull()
    expect(
      [...doc.querySelectorAll<HTMLElement>(".tok")].map((node) => node.dataset.label),
    ).toEqual(["NAMN", "IP_ADRESS"])
  })
  it("recovers from a lost status read without showing 100% for partial restores", async () => {
    let attempts = 0
    const { emit, get } = setup(() =>
      ++attempts === 1
        ? json({}, 503)
        : json({ ...stats, restore: { restored: 255, unmatched: 1 } }),
    )
    emit("init", { items: [] })
    await vi.waitFor(() => expect(get("#retry-status").hidden).toBe(false))
    get("#retry-status").click()
    await vi.waitFor(() => expect(get("#st-restore").textContent).toBe("<100 %"))
    expect(get("#retry-status").hidden).toBe(true)
    expect(get("#restore-ratio").textContent).toBe("255/256")
    expect(attempts).toBe(2)
  })
})

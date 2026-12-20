// Run after the MCP build. The proxy, upstream and browser are isolated from user sessions.
import assert from "node:assert/strict"
import { mkdirSync } from "node:fs"
import { createServer } from "node:http"
import { createRequire } from "node:module"
import { join } from "node:path"
import { chromiumLaunchOptions, VIEWPORTS } from "../../../apps/demo/scripts/capture-pages.mjs"
import { createMaskeraEngine, startMaskeraProxy } from "../dist/index.js"

const { chromium, webkit } = createRequire(
  new URL("../../../apps/demo/package.json", import.meta.url),
)("playwright")
const out = process.argv[2] || "tmp/inspector"
mkdirSync(out, { recursive: true })
const browser = process.env.WEBKIT_PATH
  ? await webkit.launch({ executablePath: process.env.WEBKIT_PATH })
  : await chromium.launch(chromiumLaunchOptions())
const upstream = createServer((req, res) => {
  req.resume()
  res.writeHead(200, { "content-type": "application/json" })
  res.end(JSON.stringify({ type: "message", content: [{ type: "text", text: "Tack [EPOST_1]." }] }))
})
await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve))
const proxy = await startMaskeraProxy({
  port: 0,
  upstream: `http://127.0.0.1:${upstream.address().port}`,
  engine: createMaskeraEngine({ defaultMode: "rules" }),
})
const sample = "Välkommen [NAMN_1]! Vill du att vi skickar fakturan till [EPOST_1]?"
const samples = [
  "Skicka fakturan till [NAMN_1] på [EPOST_1].",
  "Sammanfatta anteckningarna från mötet.",
  sample,
  "Ring [NAMN_2] på [TELEFON_1] inför leveransen till [ADRESS_1].",
  "Skriv ett kort svar till [NAMN_1] om faktura 1042.\n\nKunden har flyttat till [ADRESS_1] i [PLATS_1] och vill få nästa faktura via mejl till [EPOST_1]. Bekräfta ändringen och be [NAMN_1] ringa [TELEFON_1] vid frågor.",
]
function request(n, text = samples[n === 24 ? 4 : (n * 17 + Math.floor(n / 3)) % samples.length]) {
  const counts = {}
  for (const [, label] of text.matchAll(/\[([A-Z]+)_\d+\]/g))
    counts[label] = (counts[label] || 0) + 1
  const redactions = Object.values(counts).reduce((a, b) => a + b, 0)
  return proxy.inspector.record({
    timestamp: new Date(Date.now() - (24 - n) * 27000).toISOString(),
    method: "POST",
    path: n % 4 === 2 ? "/v1/chat/completions" : n % 4 === 1 ? "/v1/responses" : "/v1/messages",
    upstream: n % 4 === 2 || n % 4 === 1 ? "api.openai.com" : "api.anthropic.com",
    sessionId: "test",
    status: 200,
    streamed: n % 3 !== 1,
    durationMs: 240 + ((n * 43) % 400),
    maskingMs: 12 + (n % 19),
    modeUsed: "hybrid",
    redactions,
    counts,
    restore: { restored: Math.min(redactions, 3), unmatched: 0 },
    redactedPreview: [text],
  })
}
async function inspect(viewport, colorScheme) {
  const page = await browser.newPage({
    viewport,
    colorScheme,
    locale: "sv-SE",
    hasTouch: viewport.isMobile,
    isMobile: viewport.isMobile,
  })
  page.setDefaultTimeout(4000)
  const errors = []
  page.on("pageerror", (err) => errors.push(err.message))
  const shot = async (name) => {
    await page.screenshot({ animations: "disabled", path: join(out, `${name}.png`) })
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
      0,
      name,
    )
    assert.deepEqual(errors, [])
  }
  await page.route("**/_maskera/status", async (route) => {
    const items = proxy.inspector.list()
    const counts = {}
    for (const it of items)
      for (const [k, v] of Object.entries(it.counts)) counts[k] = (counts[k] || 0) + v
    await route.fulfill({
      json: {
        requests_proxied: items.length,
        total_redactions: items.reduce((sum, r) => sum + r.redactions, 0),
        counts,
        restore: {
          restored: items.reduce((sum, r) => sum + (r.restore?.restored || 0), 0),
          unmatched: 0,
        },
        warnings_count: 0,
        receipts_count: items.length,
        sessions: [{ entityCount: Object.keys(counts).length }],
        engine: { nerLoaded: true, defaultMode: "hybrid" },
      },
    })
  })
  await page.goto(proxy.inspectorUrl)
  await page.locator(".is-live").waitFor()
  if (!proxy.inspector.list().length) {
    await page.locator("#copy-sample-btn").waitFor()
    await shot("empty")
    for (let i = 0; i < 25; i++) request(i)
  }
  await page.waitForFunction(() => document.querySelector("#st-req").textContent === "25")
  await shot(`${viewport.id}-${colorScheme}`)
  const selected = page.locator('.item[aria-current="true"]')
  const second = page.locator(".item").nth(1)
  if (viewport.isMobile) {
    await page.locator("#jump").tap()
    await second.tap()
  } else await second.click()
  await page.locator("#follow").waitFor()
  assert.equal(await selected.getAttribute("data-id"), "req_24")
  await page.locator("#query").fill("responses")
  assert.ok((await page.locator(".item").count()) > 0)
  assert.ok(
    (await page.locator(".path").allTextContents()).every((path) => path.includes("responses")),
  )
  await page.locator("#filter").selectOption("error")
  await page.getByText("Inga träffar").waitFor()
  await page.locator("#filter").selectOption("all")
  await page.locator("#query").clear()
  await page.locator("#tab-feed-btn").press("ArrowRight")
  await page.locator("#category-root .breakdown").waitFor()
  await shot(`categories-${viewport.id}`)
  await page.locator("#tab-vault-btn").click()
  await shot(`locked-${viewport.id}`)
  await page.locator("#options-btn").click()
  await shot(`options-${viewport.id}`)
  await page.keyboard.press("Escape")
  await page.close()
}

async function exerciseProxy() {
  // Start with an empty ring and send real traffic through an isolated loopback upstream.
  proxy.inspector.clear()
  const page = await browser.newPage()
  const errors = []
  const calls = []
  page.setDefaultTimeout(5000)
  page.on("pageerror", (err) => errors.push(err.message))
  page.on("request", (r) => calls.push(r.url()))
  await page.goto(proxy.inspectorUrl)
  await page.locator("#empty").waitFor()
  await page.locator("#selftest-btn").click()
  await page.getByText("Självtestet lyckades").waitFor()
  await page.locator("#close-receipt-btn").click()
  const mail = "inspector@example.com"
  const res = await fetch(`${proxy.url}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "test",
      messages: [{ role: "user", content: `Mejla ${mail}.` }],
    }),
  })
  assert.equal(res.status, 200)
  await page.locator("#detail .tok").waitFor()
  assert.ok(!(await page.locator("body").innerText()).includes(mail))
  await page.locator("#tab-receipts-btn").click()
  for (const ext of ["json", "csv"]) {
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.locator(`#export-c413-${ext}-btn`).click(),
    ])
    assert.equal(download.suggestedFilename(), `maskera-c413-receipts.${ext}`)
  }
  await page.locator("#tab-vault-btn").click()
  assert.equal(calls.filter((url) => url.endsWith("/vault")).length, 0)
  await page.locator("#reveal-btn").click()
  await page.getByText(mail, { exact: true }).waitFor()
  await page.locator("#tab-feed-btn").click()
  assert.equal(await page.locator("#vault-root").textContent(), "")
  await page.locator("#options-btn").click()
  await page.locator("#clear-open").click()
  await page.locator("#cancel-clear").click()
  assert.equal(proxy.inspector.list().length, 1)
  await page.locator("#clear-open").click()
  await page.locator("#clear-btn").click()
  await page.locator("#empty").waitFor()
  assert.equal(proxy.inspector.list().length, 0)
  assert.deepEqual(errors, [])
  assert.deepEqual(
    calls.filter((url) => !url.startsWith(`${proxy.url}/`) && !url.startsWith("blob:")),
    [],
  )
  await page.close()
}
try {
  for (const viewport of VIEWPORTS)
    for (const theme of ["light", "dark"]) await inspect(viewport, theme)
  await exerciseProxy()
  console.log(
    "Inspector UI passed: light/dark, desktop/mobile, SSE, search, tabs, self-test, exports, vault and clear.",
  )
} finally {
  await browser.close()
  await proxy.close()
  upstream.close()
}

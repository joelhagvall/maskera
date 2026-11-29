#!/usr/bin/env node
/**
 * Real-browser interactive E2E & network-level privacy verification for maskera.dev.
 *
 * Serves the built static dist/ on loopback with production COOP/COEP headers,
 * exercises real text masking (rules + 43 MB local ONNX NER), restoration key,
 * file upload & redacted download, route navigation, and proves at the browser
 * network layer that:
 *   1. ZERO non-loopback network requests are made.
 *   2. ZERO POST/PUT/PATCH requests leave the browser.
 *   3. ZERO raw synthetic PII appears in any request URL, header, or body.
 *   4. ZERO console errors, page errors, broken images, or horizontal overflow.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { dirname, extname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { chromium } from "playwright"
import sv from "../src/i18n/sv.json" with { type: "json" }

const DEMO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const DIST_DIR = join(DEMO_ROOT, "dist")
const TIMEOUT_MS = Number(process.env.DEMO_E2E_TIMEOUT_MS ?? 120_000)

// Official Skatteverket / PTS / RFC 2606 / synthetic street values (fixture-safe)
const SYNTHETIC_NAME = "Anna Testsson"
const SYNTHETIC_PNR = "19900101-2385"
const SYNTHETIC_PHONE = "070-174 06 58"
const SYNTHETIC_EMAIL = "anna.testsson@example.com"
const SYNTHETIC_STREET = "Provgatan 12"

const PII_CANARIES = [
  SYNTHETIC_NAME,
  SYNTHETIC_PNR,
  SYNTHETIC_PHONE,
  SYNTHETIC_EMAIL,
  SYNTHETIC_STREET,
]

const MIME_BY_EXT = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".wasm": "application/wasm",
  ".onnx": "application/octet-stream",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".woff2": "font/woff2",
  ".pdf": "application/pdf",
}

function startStaticServer(rootDir) {
  const server = createServer((req, res) => {
    const rawPath = (req.url ?? "/").split("?")[0] ?? "/"
    const cleanPath = decodeURIComponent(rawPath).replace(/^\/+/, "")
    const candidates = [
      join(rootDir, cleanPath),
      join(rootDir, cleanPath, "index.html"),
      join(rootDir, "index.html"),
    ]
    let filePath = null
    for (const candidate of candidates) {
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        filePath = candidate
        break
      }
    }
    if (!filePath) {
      res.writeHead(404)
      res.end("Not found")
      return
    }
    const ext = extname(filePath)
    res.writeHead(200, {
      "content-type": MIME_BY_EXT[ext] ?? "application/octet-stream",
      "cross-origin-opener-policy": "same-origin",
      "cross-origin-embedder-policy": "require-corp",
    })
    res.end(readFileSync(filePath))
  })
  return new Promise((resolvePromise) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address()
      resolvePromise({
        server,
        origin: `http://127.0.0.1:${addr.port}`,
      })
    })
  })
}

async function main() {
  if (!existsSync(join(DIST_DIR, "index.html"))) {
    throw new Error(
      `Missing built demo at ${DIST_DIR}. Run pnpm --filter @maskera/demo build first.`,
    )
  }

  const { server, origin } = await startStaticServer(DIST_DIR)
  const tmpDir = mkdtempSync(join(tmpdir(), "maskera-demo-e2e-"))
  const browser = await chromium.launch({ headless: true })

  const networkLog = []
  const errors = []

  try {
    const context = await browser.newContext({
      acceptDownloads: true,
      serviceWorkers: "block",
    })
    const page = await context.newPage()

    page.on("pageerror", (err) => errors.push(`pageerror: ${err.message}`))
    page.on("console", (msg) => {
      if (msg.type() === "error") errors.push(`console.error: ${msg.text()}`)
    })
    page.on("request", (req) => {
      networkLog.push({
        url: req.url(),
        method: req.method(),
        postData: req.postData() ?? "",
        headers: JSON.stringify(req.headers()),
      })
    })

    // 1. Load home page, scroll to demo, wait for local 43 MB ONNX model to reach ready
    await page.goto(`${origin}/`, { waitUntil: "load", timeout: 30_000 })
    const demoHeading = page.locator("#testa")
    await demoHeading.scrollIntoViewIfNeeded()
    await page
      .getByText(sv.controls.modelReady, { exact: true })
      .waitFor({ state: "visible", timeout: TIMEOUT_MS })

    // 2. Type synthetic Swedish PII and assert real hybrid (rules + ONNX NER) masking
    const sampleText = `Patient ${SYNTHETIC_NAME}, personnummer ${SYNTHETIC_PNR}, bor på ${SYNTHETIC_STREET}. Telefon ${SYNTHETIC_PHONE}, mejl ${SYNTHETIC_EMAIL}.`
    const editor = page.locator("textarea").first()
    await editor.fill(sampleText)

    const outputBox = page.locator(".output").first()
    await page.waitForFunction(
      ({ pnr, email, name }) => {
        const el = document.querySelector(".output")
        const txt = el?.textContent ?? ""
        return (
          txt.includes("[PERSONNUMMER_1]") &&
          txt.includes("[EPOST_1]") &&
          !txt.includes(pnr) &&
          !txt.includes(email) &&
          !txt.includes(name)
        )
      },
      { pnr: SYNTHETIC_PNR, email: SYNTHETIC_EMAIL, name: SYNTHETIC_NAME },
      { timeout: 30_000 },
    )
    const maskedOutput = (await outputBox.textContent()) ?? ""
    for (const canary of [SYNTHETIC_NAME, SYNTHETIC_PNR, SYNTHETIC_PHONE, SYNTHETIC_EMAIL]) {
      if (maskedOutput.includes(canary)) {
        throw new Error(`Demo masked output leaked raw PII: ${canary}`)
      }
    }

    // 3. Open local restoration key and verify it stays strictly client-side
    const showKeyBtn = page.getByRole("button", { name: sv.outputCard.showKey })
    await showKeyBtn.click()
    await page.locator("#restore-map").waitFor({ state: "visible", timeout: 5_000 })
    const mapText = (await page.locator("#restore-map").textContent()) ?? ""
    if (!mapText.includes(SYNTHETIC_PNR) || !mapText.includes(SYNTHETIC_EMAIL)) {
      throw new Error("Local restore map did not display masked entries")
    }

    // 4. Upload a real synthetic PII file, download masked artifact, verify 0 raw PII in output
    const uploadPath = join(tmpDir, "provfil.txt")
    writeFileSync(uploadPath, `${sampleText}\n`, "utf8")
    const fileInput = page.locator('input[type="file"]').first()
    await fileInput.setInputFiles(uploadPath)

    const downloadBtn = page.locator("button.file-download-btn")
    await downloadBtn.waitFor({ state: "visible", timeout: 10_000 })
    await page.waitForFunction(
      () => {
        const btn = document.querySelector("button.file-download-btn")
        return btn instanceof HTMLButtonElement && !btn.disabled
      },
      null,
      { timeout: 30_000 },
    )

    const [download] = await Promise.all([page.waitForEvent("download"), downloadBtn.click()])
    const downloadedPath = join(tmpDir, download.suggestedFilename())
    await download.saveAs(downloadedPath)
    const downloadedText = readFileSync(downloadedPath, "utf8")
    for (const canary of [SYNTHETIC_NAME, SYNTHETIC_PNR, SYNTHETIC_PHONE, SYNTHETIC_EMAIL]) {
      if (downloadedText.includes(canary)) {
        throw new Error(`Downloaded masked file leaked raw PII: ${canary}`)
      }
    }
    if (!downloadedText.includes("[PERSONNUMMER_1]")) {
      throw new Error("Downloaded masked file missing expected [PERSONNUMMER_1] placeholder")
    }

    // 5. Navigate core sv + en routes and verify 0 overflow, 0 broken images, 0 errors
    for (const route of ["/tjanster/", "/docs/", "/en/", "/en/services/"]) {
      await page.goto(`${origin}${route}`, { waitUntil: "load", timeout: 20_000 })
      const metrics = await page.evaluate(() => {
        const overflow = Math.max(
          0,
          Math.ceil(document.documentElement.scrollWidth - window.innerWidth),
        )
        const brokenImages = Array.from(document.images).filter(
          (img) => img.complete && img.naturalWidth === 0,
        ).length
        return { overflow, brokenImages }
      })
      if (metrics.overflow > 0) {
        throw new Error(`Horizontal overflow (${metrics.overflow}px) on ${route}`)
      }
      if (metrics.brokenImages > 0) {
        throw new Error(`Broken images (${metrics.brokenImages}) on ${route}`)
      }
    }

    // 6. Strict network-level privacy assertions across the entire session
    const externalRequests = networkLog.filter((r) => {
      if (r.url.startsWith("data:") || r.url.startsWith("blob:")) return false
      return !r.url.startsWith(origin)
    })
    if (externalRequests.length > 0) {
      throw new Error(
        `Unexpected external network requests: ${externalRequests.map((r) => r.url).join(", ")}`,
      )
    }

    const mutatingRequests = networkLog.filter(
      (r) => !["GET", "HEAD", "OPTIONS"].includes(r.method.toUpperCase()),
    )
    if (mutatingRequests.length > 0) {
      throw new Error(
        `Unexpected non-GET network requests: ${mutatingRequests.map((r) => `${r.method} ${r.url}`).join(", ")}`,
      )
    }

    for (const req of networkLog) {
      const hay = `${req.url}\n${req.headers}\n${req.postData}`
      for (const canary of PII_CANARIES) {
        if (hay.includes(canary) || hay.includes(encodeURIComponent(canary))) {
          throw new Error(`Raw PII canary leaked in browser network request to ${req.url}`)
        }
      }
    }

    if (errors.length > 0) {
      throw new Error(`Browser console/page errors:\n${errors.join("\n")}`)
    }

    console.log(
      `demo e2e-privacy: PASS (local ONNX masked text + file download verified, ${networkLog.length} same-origin GETs, 0 external requests, 0 PII leaks, 0 console errors)`,
    )
  } finally {
    await browser.close()
    await new Promise((r) => server.close(r))
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})

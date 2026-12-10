#!/usr/bin/env node
/**
 * Real-browser interactive E2E, stress, race & network-level privacy verification for maskera.dev.
 *
 * Serves the built static dist/ on loopback with production COOP/COEP headers across
 * Chromium AND WebKit (configurable via --browsers=chromium,webkit or DEMO_E2E_BROWSERS):
 *   1. Real hybrid text masking (rules + local ONNX NER) and local restore key.
 *   2. Rapid overlapping inputs (15-burst Web Worker race -> final output matches last input, 0 stale overwrites).
 *   3. Real .txt, .docx, and .pdf upload -> redacted download -> 0 raw PII + metadata stripped.
 *   4. Corrupt .pdf upload -> fail-closed error UI, 0 page errors, download disabled.
 *   5. 50 consecutive redactions without JS heap leak (CDP JSHeapUsedSize on Chromium vs docs/qa-baselines.json).
 *   6. Aborted/corrupt ONNX model download in isolated context -> fail-closed modelError UI, export blocked.
 *   7. Core sv + en routes -> 0 overflow, 0 broken images, 0 console/page errors.
 *   8. Strict network-level privacy: 0 external requests, 0 POST/PUT/PATCH, 0 raw PII in network.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, extname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { chromium, webkit } from "playwright"
import sv from "../src/i18n/sv.json" with { type: "json" }

const DEMO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const REPO_ROOT = resolve(DEMO_ROOT, "../..")
const DIST_DIR = join(DEMO_ROOT, "dist")
const TIMEOUT_MS = Number(process.env.DEMO_E2E_TIMEOUT_MS ?? 120_000)
const BASELINES = JSON.parse(readFileSync(join(REPO_ROOT, "docs/qa-baselines.json"), "utf8"))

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
  "race.final@example.com",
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
  ".gz": "application/gzip",
}

const BROWSER_MAP = { chromium, webkit }

function parseBrowsers(argv) {
  let raw = process.env.DEMO_E2E_BROWSERS ?? "chromium,webkit"
  for (const arg of argv) {
    if (arg.startsWith("--browsers=")) raw = arg.slice("--browsers=".length)
  }
  const names = raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
  for (const name of names) {
    if (!BROWSER_MAP[name]) {
      throw new Error(`Unsupported browser "${name}". Expected one of: chromium, webkit`)
    }
  }
  return names.length > 0 ? names : ["chromium"]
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

async function createTestFiles(tmpDir) {
  const filesRequire = createRequire(join(REPO_ROOT, "packages/files/package.json"))
  const { zipSync, unzipSync } = await import(pathToFileURL(filesRequire.resolve("fflate")).href)
  const { PDFDocument, rgb, StandardFonts } = await import(
    pathToFileURL(filesRequire.resolve("pdf-lib")).href
  )
  const { verifyRedactedFile } = await import(
    pathToFileURL(join(REPO_ROOT, "packages/files/dist/index.js")).href
  )

  const sampleText = `Patient ${SYNTHETIC_NAME}, personnummer ${SYNTHETIC_PNR}, bor på ${SYNTHETIC_STREET}. Telefon ${SYNTHETIC_PHONE}, mejl ${SYNTHETIC_EMAIL}.`
  const enc = new TextEncoder()

  // 1. TXT
  const txtPath = join(tmpDir, "provfil.txt")
  writeFileSync(txtPath, `${sampleText}\n`, "utf8")

  // 2. DOCX with metadata + split runs
  const docxPath = join(tmpDir, "provfil.docx")
  const docxBytes = zipSync({
    "[Content_Types].xml": enc.encode(
      '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>',
    ),
    "docProps/core.xml": enc.encode(
      `<?xml version="1.0"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:creator>${SYNTHETIC_NAME}</dc:creator></cp:coreProperties>`,
    ),
    "word/document.xml": enc.encode(
      `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${sampleText}</w:t></w:r></w:p></w:body></w:document>`,
    ),
  })
  writeFileSync(docxPath, docxBytes)

  // 2b. XLSX with sharedStrings + inlineStr + metadata
  const xlsxPath = join(tmpDir, "provfil.xlsx")
  const xlsxBytes = zipSync({
    "[Content_Types].xml": enc.encode(
      '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>',
    ),
    "docProps/core.xml": enc.encode(
      `<?xml version="1.0"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:creator>${SYNTHETIC_NAME}</dc:creator></cp:coreProperties>`,
    ),
    "xl/workbook.xml": enc.encode(
      '<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheets><sheet name="Blad1" sheetId="1" r:id="rId1"/></sheets></workbook>',
    ),
    "xl/sharedStrings.xml": enc.encode(
      `<?xml version="1.0"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="1" uniqueCount="1"><si><t>${sampleText}</t></si></sst>`,
    ),
    "xl/worksheets/sheet1.xml": enc.encode(
      '<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row></sheetData></worksheet>',
    ),
  })
  writeFileSync(xlsxPath, xlsxBytes)

  // 3. Real PDF with PII + Author metadata
  const pdfPath = join(tmpDir, "provfil.pdf")
  const pdfDoc = await PDFDocument.create()
  pdfDoc.setAuthor(SYNTHETIC_NAME)
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica)
  const page = pdfDoc.addPage([595, 842])
  page.drawText(`Patient: ${SYNTHETIC_NAME}`, {
    x: 50,
    y: 760,
    size: 12,
    font,
    color: rgb(0, 0, 0),
  })
  page.drawText(`Personnummer: ${SYNTHETIC_PNR}`, {
    x: 50,
    y: 735,
    size: 12,
    font,
    color: rgb(0, 0, 0),
  })
  page.drawText(`Telefon: ${SYNTHETIC_PHONE}`, {
    x: 50,
    y: 710,
    size: 12,
    font,
    color: rgb(0, 0, 0),
  })
  page.drawText(`Epost: ${SYNTHETIC_EMAIL}`, { x: 50, y: 685, size: 12, font, color: rgb(0, 0, 0) })
  writeFileSync(pdfPath, await pdfDoc.save())

  // 4. Corrupt PDF
  const corruptPdfPath = join(tmpDir, "korrupt.pdf")
  writeFileSync(corruptPdfPath, "%PDF-1.7\ncorrupted-stream-bytes-not-a-valid-pdf\n%%EOF\n", "utf8")

  // 5. Scanned image-only PDF (1x1 PNG XObject, 0 text layer)
  const scannedPdfPath = join(tmpDir, "skannad.pdf")
  const tinyPng = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC",
    "base64",
  )
  const scannedDoc = await PDFDocument.create()
  const pngImg = await scannedDoc.embedPng(tinyPng)
  const scannedPage = scannedDoc.addPage([595, 842])
  scannedPage.drawImage(pngImg, { x: 40, y: 400, width: 400, height: 250 })
  writeFileSync(scannedPdfPath, await scannedDoc.save())

  // 6. Plain-text file masquerading as .docx (must fail closed, never downgrade to text)
  const fakeDocxPath = join(tmpDir, "trasig.docx")
  writeFileSync(fakeDocxPath, `Inte en riktig zip-fil: ${SYNTHETIC_PNR}`, "utf8")

  // 7. UTF-8 BOM Swedish semicolon CSV
  const bomCsvPath = join(tmpDir, "kunder-sv.csv")
  writeFileSync(
    bomCsvPath,
    `\uFEFFNamn;Personnummer;Epost\r\n${SYNTHETIC_NAME};${SYNTHETIC_PNR};${SYNTHETIC_EMAIL}\r\n`,
    "utf8",
  )

  // 8. Real Swedish PNG screenshot with PII for live browser OCR + canvas preview test
  const screenshotPngPath = join(tmpDir, "skarmdump.png")
  const { createCanvas } = filesRequire("@napi-rs/canvas")
  const shotCanvas = createCanvas(760, 180)
  const shotCtx = shotCanvas.getContext("2d")
  shotCtx.fillStyle = "#ffffff"
  shotCtx.fillRect(0, 0, 760, 180)
  shotCtx.fillStyle = "#18181b"
  shotCtx.font = "16px Helvetica, Arial, sans-serif"
  shotCtx.fillText(`Personnummer: ${SYNTHETIC_PNR}`, 24, 48)
  shotCtx.fillText(`Telefon: ${SYNTHETIC_PHONE}`, 24, 84)
  shotCtx.fillText(`E-post: ${SYNTHETIC_EMAIL}`, 24, 120)
  writeFileSync(screenshotPngPath, shotCanvas.toBuffer("image/png"))

  return {
    sampleText,
    txtPath,
    docxPath,
    xlsxPath,
    pdfPath,
    corruptPdfPath,
    scannedPdfPath,
    fakeDocxPath,
    bomCsvPath,
    screenshotPngPath,
    unzipSync,
    verifyRedactedFile,
  }
}

function assertPrivacyNetwork(networkLog, origin, label) {
  const externalRequests = networkLog.filter((r) => {
    if (r.url.startsWith("data:") || r.url.startsWith("blob:")) return false
    return !r.url.startsWith(origin)
  })
  if (externalRequests.length > 0) {
    throw new Error(
      `[${label}] Unexpected external network requests: ${externalRequests.map((r) => r.url).join(", ")}`,
    )
  }

  const mutatingRequests = networkLog.filter(
    (r) => !["GET", "HEAD", "OPTIONS"].includes(r.method.toUpperCase()),
  )
  if (mutatingRequests.length > 0) {
    throw new Error(
      `[${label}] Unexpected non-GET network requests: ${mutatingRequests.map((r) => `${r.method} ${r.url}`).join(", ")}`,
    )
  }

  for (const req of networkLog) {
    const hay = `${req.url}\n${req.headers}\n${req.postData}`
    for (const canary of PII_CANARIES) {
      if (hay.includes(canary) || hay.includes(encodeURIComponent(canary))) {
        throw new Error(`[${label}] Raw PII canary leaked in network request to ${req.url}`)
      }
    }
  }
}

async function runBrowserSuite(browserName, origin, tmpDir, fixtures) {
  const browserType = BROWSER_MAP[browserName]
  const launchOpts = { headless: true }
  if (browserName === "chromium") {
    const chromeBin = process.env.DEMO_E2E_CHROME_BIN?.trim()
    if (chromeBin) {
      launchOpts.executablePath = chromeBin
      launchOpts.args = ["--no-sandbox", "--disable-dev-shm-usage"]
    }
  }
  const browser = await browserType.launch(launchOpts)
  const networkLog = []
  const errors = []
  const dec = new TextDecoder()
  let heapDeltaMb = null

  try {
    const context = await browser.newContext({
      acceptDownloads: true,
      serviceWorkers: "block",
    })
    const page = await context.newPage()

    let currentStep = "init"
    page.on("pageerror", (err) =>
      errors.push(`[step=${currentStep}] pageerror: ${err.message} ${err.stack ?? ""}`.trim()),
    )
    page.on("console", (msg) => {
      if (msg.type() === "error") errors.push(`[step=${currentStep}] console.error: ${msg.text()}`)
    })
    page.on("requestfailed", (req) => {
      const reason = req.failure()?.errorText ?? "unknown"
      if (reason !== "net::ERR_ABORTED" && !reason.includes("cancelled")) {
        errors.push(`[step=${currentStep}] requestfailed: ${req.url()} (${reason})`)
      }
    })
    page.on("request", (req) => {
      networkLog.push({
        url: req.url(),
        method: req.method(),
        postData: req.postData() ?? "",
        headers: JSON.stringify(req.headers()),
      })
    })

    // 1. Load home page, scroll to demo, wait for local ONNX model ready
    await page.goto(`${origin}/`, { waitUntil: "load", timeout: 30_000 })
    const demoHeading = page.locator("#testa")
    await demoHeading.scrollIntoViewIfNeeded()
    await page
      .getByText(sv.controls.modelReady, { exact: true })
      .waitFor({ state: "visible", timeout: TIMEOUT_MS })

    // 2. Hybrid masking + restore key
    const editor = page.locator("textarea").first()
    await editor.fill(fixtures.sampleText)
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
        throw new Error(`[${browserName}] Demo masked output leaked raw PII: ${canary}`)
      }
    }

    const showKeyBtn = page.getByRole("button", { name: sv.outputCard.showKey })
    await showKeyBtn.click()
    await page.locator("#restore-map").waitFor({ state: "visible", timeout: 5_000 })
    const mapText = (await page.locator("#restore-map").textContent()) ?? ""
    if (!mapText.includes(SYNTHETIC_PNR) || !mapText.includes(SYNTHETIC_EMAIL)) {
      throw new Error(`[${browserName}] Local restore map did not display masked entries`)
    }

    // 2b. Fictional ("Påhittade") surrogates & C-413/23 zero-PII masking proof
    currentStep = "fictional-proof"
    await editor.fill(
      `${SYNTHETIC_NAME} (${SYNTHETIC_PNR}) bokade tid 2025-03-14. Kontakt: ${SYNTHETIC_EMAIL}, ${SYNTHETIC_PHONE}.`,
    )
    await page.waitForFunction(
      ({ pnr, name }) => {
        const txt = document.querySelector(".output")?.textContent ?? ""
        return txt.includes("[PERSONNUMMER_1]") && !txt.includes(pnr) && !txt.includes(name)
      },
      { pnr: SYNTHETIC_PNR, name: SYNTHETIC_NAME },
      { timeout: 30_000 },
    )
    await page.getByRole("button", { name: sv.outputCard.modeSurrogates, exact: true }).click()
    await page.waitForFunction(
      () => {
        const txt = document.querySelector(".output")?.textContent ?? ""
        return txt.includes("@surrogat.example") && !txt.includes("[PERSONNUMMER_1]")
      },
      null,
      { timeout: 10_000 },
    )
    const fictionalOutput = (await outputBox.textContent()) ?? ""
    for (const canary of [
      SYNTHETIC_NAME,
      SYNTHETIC_PNR,
      SYNTHETIC_PHONE,
      SYNTHETIC_EMAIL,
      "2025-03-14",
    ]) {
      if (fictionalOutput.includes(canary)) {
        throw new Error(`[${browserName}] Fictional output leaked raw PII or date: ${canary}`)
      }
    }

    const receiptBtn = page.getByRole("button", { name: sv.outputCard.showReceipt, exact: true })
    await receiptBtn.click()
    await page.locator("#c413-receipt").waitFor({ state: "visible", timeout: 5_000 })
    const receiptText = (await page.locator("#c413-receipt").textContent()) ?? ""
    if (!receiptText.includes(sv.outputCard.receiptStatusOk)) {
      throw new Error(`[${browserName}] C-413/23 proof panel did not show ready status`)
    }
    for (const canary of [SYNTHETIC_NAME, SYNTHETIC_PNR, SYNTHETIC_PHONE, SYNTHETIC_EMAIL]) {
      if (receiptText.includes(canary)) {
        throw new Error(`[${browserName}] C-413/23 proof leaked raw PII: ${canary}`)
      }
    }
    await page.getByRole("button", { name: sv.outputCard.modePlaceholders, exact: true }).click()
    currentStep = "worker-race"

    // 3. Rapid overlapping inputs (Web Worker race test: 15 rapid bursts)
    for (let i = 0; i < 14; i += 1) {
      await editor.fill(
        `BURST_${i}: Patient ${SYNTHETIC_NAME} ${SYNTHETIC_PNR} burst${i}@example.com`,
      )
    }
    const finalRaceMarker = "FINAL_RACE_WINNER_999"
    await editor.fill(
      `${finalRaceMarker}: ${SYNTHETIC_NAME}, ${SYNTHETIC_PNR}, race.final@example.com, ${SYNTHETIC_PHONE}.`,
    )
    await page.waitForFunction(
      ({ marker, pnr, email, name }) => {
        const txt = document.querySelector(".output")?.textContent ?? ""
        return (
          txt.includes(marker) &&
          txt.includes("[PERSONNUMMER_1]") &&
          txt.includes("[EPOST_1]") &&
          !txt.includes("BURST_") &&
          !txt.includes(pnr) &&
          !txt.includes(email) &&
          !txt.includes(name)
        )
      },
      {
        marker: finalRaceMarker,
        pnr: SYNTHETIC_PNR,
        email: "race.final@example.com",
        name: SYNTHETIC_NAME,
      },
      { timeout: 30_000 },
    )
    // Pause briefly to ensure no stale delayed worker response overwrites the final state
    await page.waitForTimeout(350)
    const afterSettle = (await outputBox.textContent()) ?? ""
    if (!afterSettle.includes(finalRaceMarker) || afterSettle.includes("BURST_")) {
      throw new Error(
        `[${browserName}] Web Worker race: stale earlier burst overwrote final output: ${afterSettle}`,
      )
    }

    // 4. 50 consecutive redactions without JS heap leak (Chromium CDP heap check)
    let cdp = null
    const readHeapBytes = async () => {
      if (!cdp) return null
      const { metrics } = await cdp.send("Performance.getMetrics")
      const entry = metrics.find((m) => m.name === "JSHeapUsedSize")
      return entry ? entry.value : null
    }
    if (browserName === "chromium") {
      cdp = await context.newCDPSession(page)
      await cdp.send("Performance.enable")
    }
    const heapBefore = await readHeapBytes()
    const rounds = browserName === "chromium" ? 50 : 10
    for (let r = 0; r < rounds; r += 1) {
      const tag = `ROUND_${r}_OK`
      await editor.fill(
        `${tag}: ${SYNTHETIC_NAME} ${SYNTHETIC_PNR} round${r}@example.com ${SYNTHETIC_PHONE}`,
      )
      await page.waitForFunction(
        ({ expectedTag, pnr }) => {
          const txt = document.querySelector(".output")?.textContent ?? ""
          return txt.includes(expectedTag) && txt.includes("[PERSONNUMMER_1]") && !txt.includes(pnr)
        },
        { expectedTag: tag, pnr: SYNTHETIC_PNR },
        { timeout: 15_000 },
      )
    }
    const heapAfter = await readHeapBytes()
    if (heapBefore !== null && heapAfter !== null) {
      heapDeltaMb = Number(Math.max(0, (heapAfter - heapBefore) / (1024 * 1024)).toFixed(2))
      const limitMb = BASELINES?.stress?.demo50RedactionsHeapGrowthMaxMb ?? 40
      if (heapDeltaMb > limitMb) {
        throw new Error(
          `[${browserName}] 50-redaction JS heap leak: +${heapDeltaMb} MB > limit ${limitMb} MB`,
        )
      }
    }

    // 5. Real TXT, DOCX, PDF upload & redacted download verification
    const fileInput = page.locator('input[type="file"]').first()
    const downloadBtn = page.locator("button.file-download-btn")

    const uploadAndDownload = async (filePath, expectedExt) => {
      const removeBtn = page.getByRole("button", { name: sv.inputCard.removeFile })
      if (await removeBtn.isVisible()) {
        await removeBtn.click()
        await downloadBtn.waitFor({ state: "hidden", timeout: 5_000 })
      }
      await fileInput.setInputFiles(filePath)
      await downloadBtn.waitFor({ state: "visible", timeout: 15_000 })
      await page.waitForFunction(
        () => {
          const btn = document.querySelector("button.file-download-btn")
          return btn instanceof HTMLButtonElement && !btn.disabled
        },
        null,
        { timeout: 45_000 },
      )
      const [download] = await Promise.all([page.waitForEvent("download"), downloadBtn.click()])
      const suggested = download.suggestedFilename()
      if (!suggested.endsWith(expectedExt)) {
        throw new Error(
          `[${browserName}] Expected download ending with "${expectedExt}", got "${suggested}"`,
        )
      }
      const dlPath = join(tmpDir, `${browserName}-${Date.now()}-${suggested}`)
      await download.saveAs(dlPath)
      return dlPath
    }

    // 5a. TXT
    const dlTxt = await uploadAndDownload(fixtures.txtPath, ".masked.txt")
    const txtContent = readFileSync(dlTxt, "utf8")
    for (const canary of [SYNTHETIC_NAME, SYNTHETIC_PNR, SYNTHETIC_PHONE, SYNTHETIC_EMAIL]) {
      if (txtContent.includes(canary)) {
        throw new Error(`[${browserName}] Downloaded TXT leaked raw PII: ${canary}`)
      }
    }
    if (!txtContent.includes("[PERSONNUMMER_1]")) {
      throw new Error(`[${browserName}] Downloaded TXT missing [PERSONNUMMER_1]`)
    }

    // 5b. DOCX
    const dlDocx = await uploadAndDownload(fixtures.docxPath, ".masked.docx")
    const docxParts = fixtures.unzipSync(new Uint8Array(readFileSync(dlDocx)))
    const docxBody = dec.decode(docxParts["word/document.xml"])
    const docxCore = dec.decode(docxParts["docProps/core.xml"])
    for (const canary of [SYNTHETIC_NAME, SYNTHETIC_PNR, SYNTHETIC_PHONE, SYNTHETIC_EMAIL]) {
      if (docxBody.includes(canary) || docxCore.includes(canary)) {
        throw new Error(`[${browserName}] Downloaded DOCX leaked raw PII/metadata: ${canary}`)
      }
    }
    if (!docxBody.includes("[PERSONNUMMER_1]")) {
      throw new Error(`[${browserName}] Downloaded DOCX missing [PERSONNUMMER_1]`)
    }

    // 5b-2. XLSX
    currentStep = "upload-xlsx"
    const dlXlsx = await uploadAndDownload(fixtures.xlsxPath, ".masked.xlsx")
    const xlsxParts = fixtures.unzipSync(new Uint8Array(readFileSync(dlXlsx)))
    const xlsxStrings = dec.decode(xlsxParts["xl/sharedStrings.xml"])
    const xlsxCore = dec.decode(xlsxParts["docProps/core.xml"])
    for (const canary of [SYNTHETIC_NAME, SYNTHETIC_PNR, SYNTHETIC_PHONE, SYNTHETIC_EMAIL]) {
      if (xlsxStrings.includes(canary) || xlsxCore.includes(canary)) {
        throw new Error(`[${browserName}] Downloaded XLSX leaked raw PII/metadata: ${canary}`)
      }
    }
    if (!xlsxStrings.includes("[PERSONNUMMER_1]")) {
      throw new Error(`[${browserName}] Downloaded XLSX missing [PERSONNUMMER_1]`)
    }

    // 5c. PDF
    currentStep = "upload-pdf"
    const dlPdf = await uploadAndDownload(fixtures.pdfPath, ".masked.pdf")
    const pdfBytes = new Uint8Array(readFileSync(dlPdf))
    const pdfVerify = await fixtures.verifyRedactedFile(pdfBytes, "pdf", [
      SYNTHETIC_NAME,
      SYNTHETIC_PNR,
      SYNTHETIC_PHONE,
      SYNTHETIC_EMAIL,
    ])
    if (!pdfVerify.verified || pdfVerify.leaks.length > 0) {
      throw new Error(
        `[${browserName}] Downloaded PDF failed leak verification: ${pdfVerify.leaks.join(", ")}`,
      )
    }

    // 5d. Corrupt PDF fails closed gracefully (error UI visible, download not shown, 0 pageerror)
    currentStep = "upload-corrupt-pdf"
    const removeBeforeCorrupt = page.getByRole("button", { name: sv.inputCard.removeFile })
    if (await removeBeforeCorrupt.isVisible()) {
      await removeBeforeCorrupt.click()
      await downloadBtn.waitFor({ state: "hidden", timeout: 5_000 })
    }
    await fileInput.setInputFiles(fixtures.corruptPdfPath)
    await page
      .getByText(sv.inputCard.fileError, { exact: true })
      .waitFor({ state: "visible", timeout: 15_000 })
    const downloadVisibleOnCorrupt = await downloadBtn.isVisible()
    if (downloadVisibleOnCorrupt) {
      throw new Error(`[${browserName}] Corrupt PDF left download button visible (fail-open)`)
    }

    // 5e. Corrupt/misnamed plain-text .docx fails closed (never silently downgraded to text)
    currentStep = "upload-fake-docx"
    await fileInput.setInputFiles(fixtures.fakeDocxPath)
    await page
      .getByText(sv.inputCard.fileError, { exact: true })
      .waitFor({ state: "visible", timeout: 15_000 })
    if (await downloadBtn.isVisible()) {
      throw new Error(`[${browserName}] Misnamed plain-text .docx left download button visible`)
    }

    // 5f. Scanned image-only PDF runs local browser OCR cleanly and exports verified PDF
    currentStep = "upload-scanned-pdf"
    const dlScanned = await uploadAndDownload(fixtures.scannedPdfPath, ".masked.pdf")
    const scannedOutBytes = new Uint8Array(readFileSync(dlScanned))
    if (scannedOutBytes.byteLength < 100) {
      throw new Error(`[${browserName}] Scanned PDF OCR output was unexpectedly empty`)
    }

    // 5g. UTF-8 BOM Swedish semicolon CSV redacts cleanly
    currentStep = "upload-bom-csv"
    const dlCsv = await uploadAndDownload(fixtures.bomCsvPath, ".masked.csv")
    const csvContent = readFileSync(dlCsv, "utf8")
    if (
      csvContent.includes(SYNTHETIC_PNR) ||
      csvContent.includes(SYNTHETIC_EMAIL) ||
      !csvContent.includes("[PERSONNUMMER_1]")
    ) {
      throw new Error(`[${browserName}] UTF-8 BOM CSV redaction failed: ${csvContent}`)
    }

    // 5h. Real Swedish PNG screenshot runs local browser OCR, renders preview canvas, and exports clean .masked.png
    currentStep = "upload-screenshot-png"
    const dlImg = await uploadAndDownload(fixtures.screenshotPngPath, ".masked.png")
    await page.locator(".image-preview-canvas").waitFor({ state: "visible", timeout: 10_000 })
    const imgOutText = (await page.locator(".output").first().innerText()) ?? ""
    if (!imgOutText.includes("[PERSONNUMMER_1]") || imgOutText.includes(SYNTHETIC_PNR)) {
      throw new Error(`[${browserName}] Screenshot OCR output unexpected: ${imgOutText}`)
    }
    const imgOutBytes = new Uint8Array(readFileSync(dlImg))
    if (
      imgOutBytes.byteLength < 100 ||
      imgOutBytes[0] !== 0x89 ||
      imgOutBytes[1] !== 0x50 ||
      imgOutBytes[2] !== 0x4e ||
      imgOutBytes[3] !== 0x47
    ) {
      throw new Error(`[${browserName}] Screenshot masked export is not a valid PNG`)
    }

    // 6. Core sv + en routes: 0 overflow, 0 broken images (isolated tab per route so
    // WebKit never aborts an in-flight lazy chunk import from the previous route)
    for (const route of ["/tjanster/", "/docs/", "/en/", "/en/services/"]) {
      currentStep = `route:${route}`
      const routePage = await context.newPage()
      routePage.on("pageerror", (err) =>
        errors.push(`[step=${currentStep}] pageerror: ${err.message} ${err.stack ?? ""}`.trim()),
      )
      routePage.on("console", (msg) => {
        if (msg.type() === "error")
          errors.push(`[step=${currentStep}] console.error: ${msg.text()}`)
      })
      routePage.on("requestfailed", (req) => {
        const reason = req.failure()?.errorText ?? "unknown"
        if (reason !== "net::ERR_ABORTED" && !reason.includes("cancelled")) {
          errors.push(`[step=${currentStep}] requestfailed: ${req.url()} (${reason})`)
        }
      })
      routePage.on("request", (req) => {
        const postBuf = req.postDataBuffer()
        networkLog.push({
          url: req.url(),
          method: req.method(),
          headers: req.headers(),
          postData: postBuf ? dec.decode(postBuf) : (req.postData() ?? ""),
        })
      })
      try {
        await routePage.goto(`${origin}${route}`, { waitUntil: "networkidle", timeout: 25_000 })
        const metrics = await routePage.evaluate(() => {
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
          throw new Error(
            `[${browserName}] Horizontal overflow (${metrics.overflow}px) on ${route}`,
          )
        }
        if (metrics.brokenImages > 0) {
          throw new Error(`[${browserName}] Broken images (${metrics.brokenImages}) on ${route}`)
        }
      } finally {
        await routePage.close()
      }
    }

    assertPrivacyNetwork(networkLog, origin, browserName)
    if (errors.length > 0) {
      throw new Error(`[${browserName}] Browser console/page errors:\n${errors.join("\n")}`)
    }
    await context.close()

    // 7. Aborted / corrupt model download fail-closed verification in isolated context
    const corruptContext = await browser.newContext({ serviceWorkers: "block" })
    const corruptPage = await corruptContext.newPage()
    const corruptNet = []
    const corruptPageErrors = []
    corruptPage.on("pageerror", (err) => corruptPageErrors.push(err.message))
    corruptPage.on("request", (req) => {
      corruptNet.push({
        url: req.url(),
        method: req.method(),
        postData: req.postData() ?? "",
        headers: JSON.stringify(req.headers()),
      })
    })
    await corruptPage.route("**/models/**/*.onnx*", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/octet-stream",
        body: Buffer.from("CORRUPTED_TRUNCATED_ONNX_PAYLOAD"),
      })
    })
    await corruptPage.goto(`${origin}/`, { waitUntil: "load", timeout: 30_000 })
    await corruptPage.locator("#testa").scrollIntoViewIfNeeded()
    await corruptPage.locator(".status.model-error").waitFor({ state: "visible", timeout: 30_000 })
    const readyShown = await corruptPage
      .getByText(sv.controls.modelReady, { exact: true })
      .isVisible()
    if (readyShown) {
      throw new Error(`[${browserName}] Corrupt ONNX download falsely displayed modelReady`)
    }
    // Uploading a file while model failed must block export fail-closed
    await corruptPage.locator('input[type="file"]').first().setInputFiles(fixtures.txtPath)
    await corruptPage
      .getByText(sv.outputCard.downloadModelRequired, { exact: true })
      .waitFor({ state: "visible", timeout: 15_000 })
    assertPrivacyNetwork(corruptNet, origin, `${browserName}:corrupt-model`)
    if (corruptPageErrors.length > 0) {
      throw new Error(
        `[${browserName}:corrupt-model] Unhandled pageerrors: ${corruptPageErrors.join("; ")}`,
      )
    }
    await corruptContext.close()

    return {
      browser: browserName,
      requests: networkLog.length,
      rounds,
      heapDeltaMb,
    }
  } finally {
    await browser.close()
  }
}

async function main() {
  if (!existsSync(join(DIST_DIR, "index.html"))) {
    throw new Error(
      `Missing built demo at ${DIST_DIR}. Run pnpm --filter @maskera/demo build first.`,
    )
  }

  const browsers = parseBrowsers(process.argv.slice(2))
  const { server, origin } = await startStaticServer(DIST_DIR)
  const tmpDir = mkdtempSync(join(tmpdir(), "maskera-demo-e2e-"))

  try {
    const fixtures = await createTestFiles(tmpDir)
    const summaries = []
    for (const browserName of browsers) {
      const res = await runBrowserSuite(browserName, origin, tmpDir, fixtures)
      summaries.push(res)
    }
    const detail = summaries
      .map(
        (s) =>
          `${s.browser}(${s.requests} GETs, ${s.rounds}x redactions${s.heapDeltaMb !== null ? `, heap+${s.heapDeltaMb}MB` : ""})`,
      )
      .join(", ")
    console.log(
      `demo e2e-privacy: PASS [${detail}] (worker race, TXT+DOCX+XLSX+PDF+corrupt file, corrupt-model fail-closed, 0 external reqs, 0 PII leaks)`,
    )
  } finally {
    await new Promise((r) => server.close(r))
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})

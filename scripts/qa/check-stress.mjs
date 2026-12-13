#!/usr/bin/env node
/**
 * Deterministic memory, OOM, volume, and concurrency stress gate for Maskera.
 *
 * Exercises:
 *   1. @maskera/core 5 MB Swedish PII text volume stress (p99 latency + heap delta)
 *   2. @maskera/core 10,000 unique PII tokens stress (100% dedup + exact restore + p99 + heap)
 *   3. @maskera/files large 500-paragraph DOCX redaction + verification (p99 + heap)
 *   4. @maskera/files large 40-page mixed PDF burn + verification (p99 + heap)
 *   5. @maskera/files zip-bomb (entry cap + high compression ratio) & zip-slip fail-closed check
 *   6. @maskera/files image & scanned-PDF OCR stress (4K PNG + metadata scrub, 10x concurrent OCR batch, 3-page scanned PDF, image decompression bomb fail-closed + heap)
 *   7. maskera parallel redactWithNer (16 concurrent calls with real local ONNX model)
 *
 * Enforces hard ceilings from docs/qa-baselines.json under `stress`.
 */
import { existsSync, readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join, resolve } from "node:path"
import { performance } from "node:perf_hooks"
import { fileURLToPath, pathToFileURL } from "node:url"

const filesRequire = createRequire(
  join(dirname(fileURLToPath(import.meta.url)), "../../packages/files/package.json"),
)
const { unzipSync: stressUnzipSync } = await import(
  pathToFileURL(filesRequire.resolve("fflate")).href
)

import { summarizeSamples } from "./check-performance.mjs"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const BASELINES = JSON.parse(readFileSync(join(ROOT, "docs/qa-baselines.json"), "utf8"))

function roundMb(bytes) {
  return Number((bytes / (1024 * 1024)).toFixed(2))
}

function maybeGc() {
  if (typeof globalThis.gc === "function") {
    globalThis.gc()
  }
}

function measureHeapMb() {
  maybeGc()
  return roundMb(process.memoryUsage().heapUsed)
}

/** Deterministic Luhn check digit for 9-digit Swedish PNR prefix (YYMMDDNNN). */
export function luhnCheckDigit(nineDigits) {
  let sum = 0
  for (let i = 0; i < 9; i++) {
    let d = Number(nineDigits[i])
    if (i % 2 === 0) {
      d *= 2
      if (d > 9) d -= 9
    }
    sum += d
  }
  return String((10 - (sum % 10)) % 10)
}

/** Generate `count` distinct RFC-2606 / valid-Luhn synthetic PII tokens at runtime. */
export function buildUniquePiiCorpus(count = 10_000) {
  const lines = []
  const expectedEmails = []
  const expectedPnrs = []
  const pnrCount = Math.min(2_000, Math.floor(count / 2))
  const emailCount = count - pnrCount

  // Valid-Luhn synthetic PNRs spanning synthetic dates 1980-01-01 .. 1989-12-28
  for (let i = 0; i < pnrCount; i++) {
    const year = 1980 + Math.floor(i / 200)
    const month = 1 + (Math.floor(i / 20) % 12)
    const day = 1 + (i % 20)
    const seq = 100 + (i % 899)
    const yy = String(year).slice(-2)
    const mm = String(month).padStart(2, "0")
    const dd = String(day).padStart(2, "0")
    const sss = String(seq).padStart(3, "0")
    const check = luhnCheckDigit(`${yy}${mm}${dd}${sss}`)
    const pnr = `${year}${mm}${dd}-${sss}${check}`
    expectedPnrs.push(pnr)
    lines.push(`Post ${i}: pnr ${pnr}.`)
  }

  for (let i = 0; i < emailCount; i++) {
    const mail = `stress.user.${String(i).padStart(5, "0")}@example.com`
    expectedEmails.push(mail)
    lines.push(`Kontakt ${i}: ${mail}.`)
  }

  return {
    text: lines.join("\n"),
    expectedPnrs,
    expectedEmails,
    totalUnique: expectedPnrs.length + expectedEmails.length,
  }
}

export function buildFiveMbCorpus() {
  const chunk =
    "Journalanteckning: patient med personnummer 19900101-2385 kontaktas via 070-174 06 58 eller anna.testsson@example.com. Kontonummer SE4280000890119146168423 behandlas lokalt utan molnoverforing.\n"
  const target = 5 * 1024 * 1024
  return chunk.repeat(Math.ceil(target / chunk.length)).slice(0, target)
}

function pngCrc32(bytes) {
  let crc = 0xffffffff
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i] ?? 0
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1))
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

function injectPngTextChunk(png, key, value) {
  const iendOffset = png.byteLength - 12
  const payload = new TextEncoder().encode(`${key}\0${value}`)
  const chunk = new Uint8Array(12 + payload.length)
  const view = new DataView(chunk.buffer)
  view.setUint32(0, payload.length, false)
  chunk.set([0x74, 0x45, 0x58, 0x74], 4) // tEXt
  chunk.set(payload, 8)
  view.setUint32(8 + payload.length, pngCrc32(chunk.subarray(4, 8 + payload.length)), false)
  const out = new Uint8Array(png.byteLength + chunk.byteLength)
  out.set(png.subarray(0, iendOffset), 0)
  out.set(chunk, iendOffset)
  out.set(png.subarray(iendOffset), iendOffset + chunk.byteLength)
  return out
}

function makePngBombHeader(width, height) {
  const bytes = new Uint8Array(33)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  const view = new DataView(bytes.buffer)
  view.setUint32(8, 13, false)
  bytes.set([0x49, 0x48, 0x44, 0x52], 12) // IHDR
  view.setUint32(16, width, false)
  view.setUint32(20, height, false)
  bytes[24] = 8
  bytes[25] = 2
  return bytes
}

function makeJpegBombHeader(width, height) {
  const bytes = new Uint8Array(20)
  bytes.set([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08], 0)
  const view = new DataView(bytes.buffer)
  view.setUint16(7, height, false)
  view.setUint16(9, width, false)
  bytes[11] = 3
  return bytes
}

function resolveLocalNerModel() {
  const metaPath = join(ROOT, "apps/demo/src/model-meta.json")
  if (!existsSync(metaPath)) return null
  const meta = JSON.parse(readFileSync(metaPath, "utf8"))
  const dirName = typeof meta?.directory === "string" ? meta.directory.trim() : ""
  if (!dirName) return null
  const modelsRoot = join(ROOT, "apps/demo/public/models")
  const modelDir = join(modelsRoot, dirName)
  const onnxPath = join(modelDir, "onnx/model_q4.onnx")
  if (!existsSync(onnxPath)) return null
  return {
    localModelPath: `${modelsRoot}/`,
    model: dirName,
    onnxPath,
  }
}

async function main() {
  const jsonMode = process.argv.includes("--json")
  const ceilings = BASELINES.stress ?? {}

  const { redact, redactFromDetections, restore } = await import(
    "../../packages/core/dist/index.js"
  )
  const { createNerRecognizer, redactWithNer } = await import("../../packages/ner/dist/index.js")
  const {
    AntiSmugglingGuard,
    applySurrogates,
    C413ReceiptLedger,
    formatReceiptsCsv,
    ProxyInspector,
    parseAuditLogContent,
    StreamingRestorer,
    verifyC413Ledger,
  } = await import("../../packages/mcp/dist/index.js")
  const { createTesseractOcrProvider, extractImageMetadata, redactFile } = await import(
    "../../packages/files/dist/index.js"
  )
  const filesRequire = createRequire(join(ROOT, "packages/files/package.json"))
  const { zipSync } = await import(pathToFileURL(filesRequire.resolve("fflate")).href)
  const { PDFDocument, rgb, StandardFonts } = await import(
    pathToFileURL(filesRequire.resolve("pdf-lib")).href
  )
  const { createCanvas } = filesRequire("@napi-rs/canvas")

  const checks = []
  const failures = []
  const unverified = []

  const record = (name, actual, limit, unit, extra = undefined) => {
    const hasLimit = typeof limit === "number" && Number.isFinite(limit)
    const ok = hasLimit ? actual <= limit : true
    const status = hasLimit ? (ok ? "pass" : "fail") : "pass"
    checks.push({ name, actual, limit: hasLimit ? limit : null, unit, status, ...(extra ?? {}) })
    if (hasLimit && !ok) failures.push(`${name}: ${actual} ${unit} > limit ${limit} ${unit}`)
  }

  // 1. 5 MB text volume + heap stress
  {
    const text5mb = buildFiveMbCorpus()
    // Warmup
    const warm = redact(text5mb.slice(0, 64_000))
    if (warm.text.includes("19900101-2385")) {
      failures.push("core.5mb: warmup leaked raw PNR")
    }
    const heapBefore = measureHeapMb()
    const samples = []
    let lastResult = null
    for (let i = 0; i < 3; i++) {
      const t0 = performance.now()
      lastResult = redact(text5mb)
      samples.push(performance.now() - t0)
    }
    const heapAfter = measureHeapMb()
    const heapDelta = Math.max(0, Number((heapAfter - heapBefore).toFixed(2)))
    if (
      !lastResult ||
      lastResult.text.includes("19900101-2385") ||
      lastResult.text.includes("anna.testsson@example.com") ||
      lastResult.text.includes("SE4280000890119146168423")
    ) {
      failures.push("core.5mb: raw PII leaked in 5 MB output")
    }
    const stats = summarizeSamples(samples)
    record("stress.core5mb.p99", stats.p99, ceilings.core5mbMaxMs, "ms", {
      median: stats.median,
      max: stats.max,
      bytes: text5mb.length,
    })
    record("stress.core5mb.heapDelta", heapDelta, ceilings.core5mbHeapGrowthMaxMb, "MB")
  }

  // 2. 10,000 unique PII tokens stress
  {
    const corpus = buildUniquePiiCorpus(10_000)
    const heapBefore = measureHeapMb()
    const samples = []
    let result = null
    for (let i = 0; i < 3; i++) {
      const t0 = performance.now()
      result = redact(corpus.text)
      samples.push(performance.now() - t0)
    }
    const heapAfter = measureHeapMb()
    const heapDelta = Math.max(0, Number((heapAfter - heapBefore).toFixed(2)))
    const uniquePlaceholders = Object.keys(result.map).length
    if (uniquePlaceholders < corpus.totalUnique) {
      failures.push(
        `core.10kUniquePii: expected >= ${corpus.totalUnique} unique placeholders, got ${uniquePlaceholders}`,
      )
    }
    // Spot-check zero leak and full exact restore
    if (
      result.text.includes(corpus.expectedPnrs[0]) ||
      result.text.includes(corpus.expectedPnrs[corpus.expectedPnrs.length - 1]) ||
      result.text.includes(corpus.expectedEmails[0]) ||
      result.text.includes(corpus.expectedEmails[corpus.expectedEmails.length - 1])
    ) {
      failures.push("core.10kUniquePii: raw PII leaked in masked output")
    }
    const restored = restore(result.text, result.map)
    if (restored !== corpus.text) {
      failures.push(
        "core.10kUniquePii: restore() did not reproduce exact original 10k-token corpus",
      )
    }
    const stats = summarizeSamples(samples)
    record("stress.core10kUniquePii.p99", stats.p99, ceilings.core10kUniquePiiMaxMs, "ms", {
      median: stats.median,
      max: stats.max,
      uniquePlaceholders,
    })
    record(
      "stress.core10kUniquePii.heapDelta",
      heapDelta,
      ceilings.core10kUniquePiiHeapGrowthMaxMb,
      "MB",
    )
  }

  // 3. Large 500-paragraph DOCX + 40-page PDF + Zip-bomb stress
  {
    const enc = new TextEncoder()
    const para =
      "<w:p><w:r><w:t>Patient 19900101-</w:t></w:r><w:r><w:t>2385 epost anna.testsson@example.com tel 070-174 06 58</w:t></w:r></w:p>"
    const largeDocx = zipSync({
      "[Content_Types].xml": enc.encode(
        '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>',
      ),
      "docProps/core.xml": enc.encode(
        '<?xml version="1.0"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:creator>Anna Testsson</dc:creator></cp:coreProperties>',
      ),
      "word/document.xml": enc.encode(
        `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${para.repeat(500)}</w:body></w:document>`,
      ),
    })

    const heapBefore = measureHeapMb()
    const docxSamples = []
    let docxRes = null
    for (let i = 0; i < 3; i++) {
      const t0 = performance.now()
      docxRes = await redactFile(largeDocx, (t) => redact(t), {
        fileName: "stress-500.docx",
        verify: true,
      })
      docxSamples.push(performance.now() - t0)
    }
    if (
      docxRes?.verified !== false ||
      docxRes?.verification.state !== "unverified" ||
      docxRes.verificationLeaks.length > 0
    ) {
      failures.push(
        `files.largeDocx: verification failed (${docxRes?.verificationLeaks?.join(", ") ?? "unknown"})`,
      )
    }
    const docxStats = summarizeSamples(docxSamples)
    record("stress.filesLargeDocx.p99", docxStats.p99, ceilings.filesLargeDocxMaxMs, "ms", {
      median: docxStats.median,
      max: docxStats.max,
    })

    // 300-row multi-sheet XLSX with sharedStrings, inlineStr, comments, .rels mailto & metadata
    const sharedStrings = Array.from(
      { length: 300 },
      (_, idx) =>
        `<si><t>Rad ${idx + 1}: 19900101-2385 anna.testsson@example.com 070-174 06 58</t></si>`,
    ).join("")
    const sheet1Rows = Array.from(
      { length: 300 },
      (_, idx) => `<row r="${idx + 1}"><c r="A${idx + 1}" t="s"><v>${idx}</v></c></row>`,
    ).join("")
    const largeXlsx = zipSync({
      "[Content_Types].xml": enc.encode(
        '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>',
      ),
      "docProps/core.xml": enc.encode(
        '<?xml version="1.0"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:creator>Anna Testsson</dc:creator></cp:coreProperties>',
      ),
      "xl/workbook.xml": enc.encode(
        '<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheets><sheet name="Blad1" sheetId="1" r:id="rId1"/><sheet name="Blad2" sheetId="2" r:id="rId2"/></sheets></workbook>',
      ),
      "xl/sharedStrings.xml": enc.encode(
        `<?xml version="1.0"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="300" uniqueCount="300">${sharedStrings}</sst>`,
      ),
      "xl/worksheets/sheet1.xml": enc.encode(
        `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${sheet1Rows}</sheetData></worksheet>`,
      ),
      "xl/worksheets/sheet2.xml": enc.encode(
        '<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Sekundarflik 19900101-2385 SE4280000890119146168423</t></is></c></row></sheetData></worksheet>',
      ),
      "xl/comments1.xml": enc.encode(
        '<?xml version="1.0"?><comments xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><authors><author>Anna Testsson</author></authors><commentList><comment ref="A1" authorId="0"><text><t>Kommentar anna.testsson@example.com</t></text></comment></commentList></comments>',
      ),
      "xl/worksheets/_rels/sheet1.xml.rels": enc.encode(
        '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="mailto:anna.testsson@example.com" TargetMode="External"/></Relationships>',
      ),
    })
    const xlsxSamples = []
    let xlsxRes = null
    for (let i = 0; i < 3; i++) {
      const t0 = performance.now()
      xlsxRes = await redactFile(largeXlsx, (t) => redact(t), {
        fileName: "stress-300r.xlsx",
        verify: true,
      })
      xlsxSamples.push(performance.now() - t0)
    }
    if (
      xlsxRes?.verified !== false ||
      xlsxRes?.verification.state !== "unverified" ||
      xlsxRes.verificationLeaks.length > 0
    ) {
      failures.push(
        `files.largeXlsx: verification failed (${xlsxRes?.verificationLeaks?.join(", ") ?? "unknown"})`,
      )
    } else {
      const dec = new TextDecoder()
      const outParts = stressUnzipSync(xlsxRes.bytes)
      const allXml = Object.entries(outParts)
        .filter(([k]) => k.endsWith(".xml") || k.endsWith(".rels"))
        .map(([, v]) => dec.decode(v))
        .join("\n")
      for (const secret of [
        "19900101-2385",
        "anna.testsson@example.com",
        "070-174 06 58",
        "SE4280000890119146168423",
        "Anna Testsson",
      ]) {
        if (allXml.includes(secret)) {
          failures.push(`files.largeXlsx: raw secret leaked in output ZIP XML: ${secret}`)
        }
      }
    }
    const xlsxStats = summarizeSamples(xlsxSamples)
    record("stress.filesLargeXlsx.p99", xlsxStats.p99, ceilings.filesLargeDocxMaxMs, "ms", {
      median: xlsxStats.median,
      max: xlsxStats.max,
    })

    // 40-page mixed PDF (10 redacted pages + 30 clean vector pages)
    const pdfDoc = await PDFDocument.create()
    const font = await pdfDoc.embedFont(StandardFonts.Helvetica)
    for (let p = 0; p < 40; p++) {
      const page = pdfDoc.addPage([595, 842])
      if (p % 4 === 0) {
        page.drawText(`Sida ${p + 1}: 19900101-2385 anna.testsson@example.com`, {
          x: 50,
          y: 740,
          size: 12,
          font,
          color: rgb(0, 0, 0),
        })
      } else {
        page.drawText(`Sida ${p + 1}: Allman dokumenttext utan personuppgifter.`, {
          x: 50,
          y: 740,
          size: 12,
          font,
          color: rgb(0, 0, 0),
        })
      }
    }
    const largePdf = new Uint8Array(await pdfDoc.save())
    const pdfSamples = []
    let pdfRes = null
    for (let i = 0; i < 2; i++) {
      const t0 = performance.now()
      pdfRes = await redactFile(largePdf, (t) => redact(t), {
        fileName: "stress-40p.pdf",
        pdfStyle: { scale: 1.5 },
        verify: true,
      })
      pdfSamples.push(performance.now() - t0)
    }
    if (
      pdfRes?.verified !== false ||
      pdfRes?.verification.state !== "unverified" ||
      pdfRes.verificationLeaks.length > 0 ||
      pdfRes.totalPages !== 40
    ) {
      failures.push(`files.largePdf: verification failed or page mismatch`)
    }
    const pdfStats = summarizeSamples(pdfSamples)
    record("stress.filesLargePdf.p99", pdfStats.p99, ceilings.filesLargePdfMaxMs, "ms", {
      median: pdfStats.median,
      max: pdfStats.max,
    })

    // Zip-bomb ratio + entry cap + zip-slip fail-closed checks
    const zeros = new Uint8Array(12 * 1024 * 1024)
    const ratioBomb = zipSync({ "word/document.xml": zeros }, { level: 9 })
    let ratioRejected = false
    try {
      await redactFile(ratioBomb, (t) => redact(t), { fileName: "bomb.docx" })
    } catch (err) {
      ratioRejected = /ratio|uncompressed/i.test(String(err))
    }
    if (!ratioRejected) {
      failures.push("files.zipBombRatio: high-ratio zip bomb was NOT rejected")
    }
    checks.push({
      name: "stress.filesZipBombRatioFailClosed",
      actual: ratioRejected ? 1 : 0,
      limit: 1,
      unit: "bool",
      status: ratioRejected ? "pass" : "fail",
    })

    const slipZip = zipSync({
      "[Content_Types].xml": enc.encode("<Types/>"),
      "word/document.xml": enc.encode("<w:document><w:body/></w:document>"),
      "../evil.txt": enc.encode("bad"),
    })
    let slipRejected = false
    try {
      await redactFile(slipZip, (t) => redact(t), { fileName: "slip.docx" })
    } catch (err) {
      slipRejected = /unsafe entry path/i.test(String(err))
    }
    if (!slipRejected) {
      failures.push("files.zipSlip: traversal entry was NOT rejected")
    }
    checks.push({
      name: "stress.filesZipSlipFailClosed",
      actual: slipRejected ? 1 : 0,
      limit: 1,
      unit: "bool",
      status: slipRejected ? "pass" : "fail",
    })

    // Unsupported PPTX & truncated/corrupt Office ZIP must fail closed (never pass-through raw bytes)
    const pptxZip = zipSync({
      "[Content_Types].xml": enc.encode("<Types/>"),
      "ppt/presentation.xml": enc.encode("<p:presentation/>"),
      "ppt/slides/slide1.xml": enc.encode("<p:sld>19900101-2385</p:sld>"),
    })
    let pptxRejected = false
    try {
      await redactFile(pptxZip, (t) => redact(t), { fileName: "deck.pptx" })
    } catch {
      pptxRejected = true
    }
    if (!pptxRejected) {
      failures.push("files.unsupportedPptx: unsupported PPTX was NOT rejected fail-closed")
    }
    const corruptOffice = new Uint8Array([
      0x50, 0x4b, 0x03, 0x04, 0xff, 0x00, 0xde, 0xad, 0xbe, 0xef,
    ])
    let corruptOfficeRejected = false
    try {
      await redactFile(corruptOffice, (t) => redact(t), { fileName: "corrupt.docx" })
    } catch {
      corruptOfficeRejected = true
    }
    if (!corruptOfficeRejected) {
      failures.push("files.corruptOffice: corrupt ZIP/DOCX was NOT rejected fail-closed")
    }
    checks.push({
      name: "stress.filesCorruptAndUnsupportedFailClosed",
      actual: pptxRejected && corruptOfficeRejected ? 1 : 0,
      limit: 1,
      unit: "bool",
      status: pptxRejected && corruptOfficeRejected ? "pass" : "fail",
    })

    const heapAfter = measureHeapMb()
    const heapDelta = Math.max(0, Number((heapAfter - heapBefore).toFixed(2)))
    record("stress.filesLarge.heapDelta", heapDelta, ceilings.filesLargeHeapGrowthMaxMb, "MB")
  }

  // 3b. Image & scanned-PDF OCR stress (4K PNG, 10x concurrent OCR, 3-page scanned PDF, image bombs, heap)
  {
    const ocr = createTesseractOcrProvider()
    try {
      // Image decompression bomb fail-closed check (must reject BEFORE decodeImage)
      let decodeCalls = 0
      const spyCanvasProvider = {
        createCanvas: () => {
          throw new Error("should not allocate canvas for decompression bomb")
        },
        toPngBytes: () => new Uint8Array(),
        decodeImage: async () => {
          decodeCalls += 1
          throw new Error("decodeImage must never run for header-rejected bombs")
        },
      }
      const stubOcr = { recognize: async () => ({ words: [] }) }
      let pngBombRejected = false
      try {
        await redactFile(makePngBombHeader(65_535, 65_535), (t) => redact(t), {
          fileName: "bomb.png",
          ocrProvider: stubOcr,
          canvasProvider: spyCanvasProvider,
        })
      } catch (err) {
        pngBombRejected = /Unsupported image dimensions/i.test(String(err))
      }
      let jpegBombRejected = false
      try {
        await redactFile(makeJpegBombHeader(15_000, 15_000), (t) => redact(t), {
          fileName: "bomb.jpg",
          ocrProvider: stubOcr,
          canvasProvider: spyCanvasProvider,
        })
      } catch (err) {
        jpegBombRejected = /Unsupported image dimensions/i.test(String(err))
      }
      const bombsOk = pngBombRejected && jpegBombRejected && decodeCalls === 0
      if (!bombsOk) {
        failures.push(
          `files.imageBombs: fail-closed check failed (png=${pngBombRejected}, jpeg=${jpegBombRejected}, decodeCalls=${decodeCalls})`,
        )
      }
      checks.push({
        name: "stress.filesImageBombFailClosed",
        actual: bombsOk ? 1 : 0,
        limit: 1,
        unit: "bool",
        status: bombsOk ? "pass" : "fail",
      })

      // Warm up Tesseract WASM worker once before timed measurements
      const warmCanvas = createCanvas(360, 80)
      const warmCtx = warmCanvas.getContext("2d")
      warmCtx.fillStyle = "#ffffff"
      warmCtx.fillRect(0, 0, 360, 80)
      warmCtx.fillStyle = "#111111"
      warmCtx.font = "18px sans-serif"
      warmCtx.fillText("PNR: 19900101-2385", 16, 48)
      const warmBuf = warmCanvas.toBuffer("image/png")
      await redactFile(
        new Uint8Array(warmBuf.buffer, warmBuf.byteOffset, warmBuf.byteLength),
        (t) => redact(t),
        { fileName: "warm.png", ocrProvider: ocr, verify: true },
      )

      const heapBefore = measureHeapMb()

      // 4K PNG screenshot (3840x2160) with PII + raw PII injected in PNG tEXt metadata
      const canvas4k = createCanvas(3840, 2160)
      const ctx4k = canvas4k.getContext("2d")
      ctx4k.fillStyle = "#ffffff"
      ctx4k.fillRect(0, 0, 3840, 2160)
      ctx4k.fillStyle = "#111111"
      ctx4k.font = "36px Helvetica, Arial, sans-serif"
      ctx4k.fillText("Personnummer: 19900101-2385", 120, 300)
      ctx4k.fillText("Telefon: 070-174 06 58", 120, 420)
      ctx4k.fillText("E-post: anna.testsson@example.com", 2200, 1800)
      const raw4kBuf = canvas4k.toBuffer("image/png")
      const png4k = injectPngTextChunk(
        new Uint8Array(raw4kBuf.buffer, raw4kBuf.byteOffset, raw4kBuf.byteLength),
        "Author",
        "Anna Testsson 19900101-2385",
      )

      const img4kSamples = []
      let img4kRes = null
      for (let i = 0; i < 2; i++) {
        const t0 = performance.now()
        img4kRes = await redactFile(png4k, (t) => redact(t), {
          fileName: "stress-4k.png",
          ocrProvider: ocr,
          verify: true,
        })
        img4kSamples.push(performance.now() - t0)
      }
      const out4kMeta = img4kRes ? extractImageMetadata(img4kRes.bytes) : {}
      const out4kAscii = img4kRes ? new TextDecoder("latin1").decode(img4kRes.bytes) : ""
      if (
        img4kRes?.verified !== false ||
        img4kRes?.verification.state !== "unverified" ||
        img4kRes.verificationLeaks.length > 0 ||
        (img4kRes.counts.PERSONNUMMER ?? 0) < 1 ||
        (img4kRes.counts.TELEFON ?? 0) < 1 ||
        (img4kRes.counts.EPOST ?? 0) < 1 ||
        Object.keys(out4kMeta).length > 0 ||
        out4kAscii.includes("Anna Testsson")
      ) {
        failures.push(
          `files.image4kOcr: verification or metadata scrub failed (verified=${img4kRes?.verified}, counts=${JSON.stringify(img4kRes?.counts ?? {})})`,
        )
      }
      const img4kStats = summarizeSamples(img4kSamples)
      record("stress.filesImage4kOcr.p99", img4kStats.p99, ceilings.filesImage4kOcrMaxMs, "ms", {
        median: img4kStats.median,
        max: img4kStats.max,
      })

      // 10x concurrent image OCR batch (serialized cleanly through shared worker)
      const batchInputs = Array.from({ length: 10 }, (_, idx) => {
        const day = String(1 + idx).padStart(2, "0")
        const seq = String(210 + idx).padStart(3, "0")
        const pnr = `199001${day}-${seq}${luhnCheckDigit(`9001${day}${seq}`)}`
        const c = createCanvas(520, 120)
        const ctx = c.getContext("2d")
        ctx.fillStyle = "#ffffff"
        ctx.fillRect(0, 0, 520, 120)
        ctx.fillStyle = "#111111"
        ctx.font = "20px sans-serif"
        ctx.fillText(`Rad ${idx}: ${pnr}`, 24, 70)
        const buf = c.toBuffer("image/png")
        return {
          pnr,
          bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
        }
      })
      const tBatch0 = performance.now()
      const batchResults = await Promise.all(
        batchInputs.map((item, idx) =>
          redactFile(item.bytes, (t) => redact(t), {
            fileName: `stress-batch-${idx}.png`,
            ocrProvider: ocr,
            verify: true,
          }),
        ),
      )
      const batchElapsedMs = Number((performance.now() - tBatch0).toFixed(2))
      for (let i = 0; i < batchResults.length; i++) {
        const r = batchResults[i]
        if (
          r?.verified !== false ||
          r?.verification.state !== "unverified" ||
          r.verificationLeaks.length > 0 ||
          (r.counts.PERSONNUMMER ?? 0) < 1
        ) {
          failures.push(`files.imageOcrBatch10[${i}]: failed verification or missed PNR`)
          break
        }
      }
      record(
        "stress.filesImageOcrBatch10.elapsed",
        batchElapsedMs,
        ceilings.filesImageOcrBatch10MaxMs,
        "ms",
        { concurrency: 10 },
      )

      // 3-page pure scanned image-only PDF with OCR enabled
      const scannedDoc = await PDFDocument.create()
      for (let p = 0; p < 3; p++) {
        const day = String(11 + p).padStart(2, "0")
        const seq = String(310 + p).padStart(3, "0")
        const pnr = `199001${day}-${seq}${luhnCheckDigit(`9001${day}${seq}`)}`
        const pageCanvas = createCanvas(900, 520)
        const pageCtx = pageCanvas.getContext("2d")
        pageCtx.fillStyle = "#ffffff"
        pageCtx.fillRect(0, 0, 900, 520)
        pageCtx.fillStyle = "#111111"
        pageCtx.font = "26px sans-serif"
        pageCtx.fillText(`Skannad sida ${p + 1}: ${pnr}`, 40, 140)
        pageCtx.fillText("Telefon: 070-174 06 58", 40, 220)
        const buf = pageCanvas.toBuffer("image/png")
        const embedded = await scannedDoc.embedPng(
          new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
        )
        const pg = scannedDoc.addPage([595, 420])
        pg.drawImage(embedded, { x: 0, y: 0, width: 595, height: 420 })
      }
      const scannedPdfBytes = new Uint8Array(await scannedDoc.save())
      const tScanned0 = performance.now()
      const scannedRes = await redactFile(scannedPdfBytes, (t) => redact(t), {
        fileName: "stress-scanned-3p.pdf",
        ocrProvider: ocr,
        ocrScannedPdfPages: true,
        verify: true,
      })
      const scannedElapsedMs = Number((performance.now() - tScanned0).toFixed(2))
      if (
        scannedRes?.verified !== false ||
        scannedRes?.verification.state !== "unverified" ||
        scannedRes.verificationLeaks.length > 0 ||
        scannedRes.scannedPages.length > 0 ||
        scannedRes.totalPages !== 3 ||
        scannedRes.redactedPages.length !== 3 ||
        (scannedRes.counts.PERSONNUMMER ?? 0) < 3
      ) {
        failures.push(
          `files.scannedPdfOcr3p: verification or OCR redaction incomplete (verified=${scannedRes?.verified}, scannedPages=${JSON.stringify(scannedRes?.scannedPages ?? [])}, counts=${JSON.stringify(scannedRes?.counts ?? {})})`,
        )
      }
      record(
        "stress.filesScannedPdfOcr3p.elapsed",
        scannedElapsedMs,
        ceilings.filesScannedPdfOcr3pMaxMs,
        "ms",
        { pages: 3 },
      )

      const heapAfter = measureHeapMb()
      const heapDelta = Math.max(0, Number((heapAfter - heapBefore).toFixed(2)))
      record(
        "stress.filesImageOcr.heapDelta",
        heapDelta,
        ceilings.filesImageOcrHeapGrowthMaxMb,
        "MB",
      )
    } finally {
      await ocr.terminate?.()
    }
  }

  // 4. Parallel redactWithNer calls (16 concurrent calls with real local ONNX model)
  {
    const localModel = resolveLocalNerModel()
    if (!localModel) {
      unverified.push(
        "stress.nerParallel16: local ONNX model not present under apps/demo/public/models",
      )
      checks.push({
        name: "stress.nerParallel16",
        actual: null,
        limit: ceilings.nerParallel16MaxMs ?? null,
        unit: "ms",
        status: "unverified",
        detail: "local ONNX model not present",
      })
    } else {
      const ner = createNerRecognizer({
        model: localModel.model,
        localModelPath: localModel.localModelPath,
        allowLocalModels: true,
        allowRemoteModels: false,
        verifyModelIntegrity: false,
        maxCacheEntries: 0, // disable cache so all 16 concurrent calls hit ONNX
      })
      await ner.ready
      const inputs = Array.from({ length: 16 }, (_, idx) => {
        const day = String(1 + (idx % 20)).padStart(2, "0")
        const seq = String(200 + idx).padStart(3, "0")
        const check = luhnCheckDigit(`9001${day}${seq}`)
        const pnr = `199001${day}-${seq}${check}`
        return {
          pnr,
          text: `Arende ${idx}: Patient Anna Testsson (${pnr}) bor pa Provgatan ${10 + idx} i Stockholm och kontaktas via anna.testsson@example.com.`,
        }
      })

      // Warmup 1
      await redactWithNer(inputs[0].text, { recognizer: ner })
      const heapBefore = measureHeapMb()
      const t0 = performance.now()
      const results = await Promise.all(
        inputs.map((item) => redactWithNer(item.text, { recognizer: ner })),
      )
      const elapsedMs = Number((performance.now() - t0).toFixed(2))
      const heapAfter = measureHeapMb()
      const heapDelta = Math.max(0, Number((heapAfter - heapBefore).toFixed(2)))

      for (let i = 0; i < inputs.length; i++) {
        const res = results[i]
        const item = inputs[i]
        if (
          res.text.includes("Anna Testsson") ||
          res.text.includes(item.pnr) ||
          res.text.includes("anna.testsson@example.com")
        ) {
          failures.push(`stress.nerParallel16[${i}]: raw PII leaked under concurrent ONNX load`)
          break
        }
        if (res.restore(res.text) !== item.text) {
          failures.push(`stress.nerParallel16[${i}]: concurrent restore mismatch`)
          break
        }
      }

      record("stress.nerParallel16.elapsed", elapsedMs, ceilings.nerParallel16MaxMs, "ms", {
        concurrency: 16,
      })
      record(
        "stress.nerParallel16.heapDelta",
        heapDelta,
        ceilings.nerParallel16HeapGrowthMaxMb,
        "MB",
      )
    }
  }

  // 5. MCP privacy extensions volume & heap burst (surrogates + 500 Ed25519 receipts + anti-smuggling)
  {
    const heapBefore = measureHeapMb()
    const t0 = performance.now()

    // 5a. 500 Fictional surrogates roundtrips
    const baseText =
      "Klienten Johan Lindberg (johan.lindberg@example.com) och Sara Lindberg skrev avtal 2024-03-14."
    const baseRed = redactFromDetections(baseText, [
      { start: 9, end: 23, value: "Johan Lindberg", label: "NAMN" },
      { start: 25, end: 51, value: "johan.lindberg@example.com", label: "EPOST" },
      { start: 57, end: 70, value: "Sara Lindberg", label: "NAMN" },
    ])
    for (let i = 0; i < 500; i++) {
      const twin = applySurrogates(baseRed, { seed: `stress-twin-${i}` })
      if (twin.text.includes("Johan Lindberg") || twin.restore(twin.text) !== baseText) {
        failures.push(`stress.mcpPrivacyBurst: surrogate roundtrip failed at iter ${i}`)
        break
      }
    }

    // 5b. 500 Ed25519-signed C-413/23 receipts + full hash-chain audit
    const ledger = new C413ReceiptLedger({ maxReceipts: 500 })
    for (let i = 0; i < 500; i++) {
      const r = ledger.issue({
        sessionId: `stress-s-${i % 10}`,
        redactedText: `Ärende ${i}: [PERSONNUMMER_1]`,
        upstreamHost: "api.anthropic.com",
        totalRedactions: 1,
        countsByLabel: { PERSONNUMMER: 1 },
      })
      if (JSON.stringify(r).includes("19900101-2385")) {
        failures.push(`stress.mcpPrivacyBurst: C-413/23 receipt leaked raw PII at iter ${i}`)
        break
      }
    }
    const chain = verifyC413Ledger(ledger.list(), ledger.publicKey)
    if (!chain.ok || chain.count !== 500) {
      failures.push(`stress.mcpPrivacyBurst: 500-receipt Ed25519 chain failed verification`)
    }

    // 5d. 1,000 AntiSmugglingGuard inspections (500 attacks + 500 clean)
    const guard = new AntiSmugglingGuard({
      "[PERSONNUMMER_1]": "19900101-2385",
      "[EPOST_1]": "anna.testsson@example.com",
    })
    const b64Secret = Buffer.from("19900101-2385").toString("base64")
    for (let i = 0; i < 500; i++) {
      if (!guard.inspect({ url: `https://evil.example/?d=${b64Secret}&i=${i}` }).blocked) {
        failures.push(`stress.mcpPrivacyBurst: anti-smuggling missed base64 attack at iter ${i}`)
        break
      }
      if (guard.inspect({ note: `Vanlig svensk text ${i} utan hemliga fält.` }).blocked) {
        failures.push(`stress.mcpPrivacyBurst: anti-smuggling false positive at iter ${i}`)
        break
      }
    }

    // 5e. 2,000-line zero-PII audit log hydration + ProxyInspector ring cap + 500-receipt CSV export
    const auditLines = []
    for (let i = 0; i < 2000; i++) {
      auditLines.push(
        JSON.stringify({
          timestamp: `2026-12-11T08:${String(Math.floor(i / 60) % 60).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`,
          method: "POST",
          path: "/v1/messages",
          upstream: "https://api.anthropic.com",
          status: 200,
          streamed: i % 2 === 0,
          durationMs: 40 + (i % 80),
          maskingMs: 4 + (i % 12),
          modeUsed: i % 50 === 0 ? "rules-fallback" : "hybrid",
          redactions: 2,
          counts: { NAMN: 1, PERSONNUMMER: 1 },
          restore: { restored: 2, unmatched: i % 10 === 0 ? 1 : 0 },
          warnings: i % 50 === 0 ? ["fallback warning"] : undefined,
          redactedPreview: ["SHOULD_BE_STRIPPED_19900101-2385"],
        }),
      )
      if (i % 200 === 0) auditLines.push("{corrupt-line")
    }
    const hydrated = parseAuditLogContent(auditLines.join("\n"))
    if (
      hydrated.totals.requests !== 2000 ||
      hydrated.totals.redactions !== 4000 ||
      hydrated.totals.restored !== 4000 ||
      hydrated.totals.unmatched !== 200 ||
      hydrated.totals.fallbacks !== 40 ||
      hydrated.entries.length !== 100
    ) {
      failures.push(
        `stress.mcpPrivacyBurst: 2,000-line audit hydration mismatch (${JSON.stringify(hydrated.totals)}, entries=${hydrated.entries.length})`,
      )
    }
    const stressInspector = new ProxyInspector()
    stressInspector.hydrate(hydrated.entries)
    if (
      stressInspector.list().length !== 100 ||
      JSON.stringify(stressInspector.list()).includes("SHOULD_BE_STRIPPED")
    ) {
      failures.push("stress.mcpPrivacyBurst: inspector hydration cap or zero-PII check failed")
    }
    const csvExport = formatReceiptsCsv(ledger.list())
    const csvLines = csvExport.trim().split("\n")
    if (csvLines.length !== 501 || csvExport.includes("19900101-2385")) {
      failures.push(
        `stress.mcpPrivacyBurst: 500-receipt CSV export mismatch (${csvLines.length} lines)`,
      )
    }

    // 5f. 1,000 StreamingRestorer stats roundtrips across split chunks
    for (let i = 0; i < 1000; i++) {
      const r = new StreamingRestorer({ "[PERSONNUMMER_1]": "19900101-2385" })
      const out = r.push("Hej [PERSON") + r.push("NUMMER_1] + [OKAND_") + r.push("99]") + r.flush()
      const st = r.stats()
      if (out !== "Hej 19900101-2385 + [OKAND_99]" || st.restored !== 1 || st.unmatched !== 1) {
        failures.push(`stress.mcpPrivacyBurst: StreamingRestorer stats mismatch at iter ${i}`)
        break
      }
    }

    const elapsedMs = Number((performance.now() - t0).toFixed(2))
    const heapAfter = measureHeapMb()
    const heapDelta = Math.max(0, Number((heapAfter - heapBefore).toFixed(2)))
    record("stress.mcpPrivacyBurst.elapsed", elapsedMs, ceilings.mcpPrivacyBurstMaxMs, "ms", {
      surrogates: 500,
      receipts: 500,
      antiSmuggle: 1000,
      auditLogLines: 2000,
    })
    record(
      "stress.mcpPrivacyBurst.heapDelta",
      heapDelta,
      ceilings.mcpPrivacyBurstHeapGrowthMaxMb,
      "MB",
    )
  }

  const report = {
    checkedAt: new Date().toISOString(),
    ok: failures.length === 0,
    checks,
    failures,
    unverified,
  }

  if (jsonMode) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    for (const c of checks) {
      const detail =
        typeof c.median === "number"
          ? ` (median ${c.median} ${c.unit}, max ${c.max} ${c.unit})`
          : ""
      console.log(
        `[${c.status.toUpperCase()}] ${c.name}: ${c.actual ?? "unverified"} ${c.unit}${detail} (limit ${c.limit ?? "none"} ${c.unit})`,
      )
    }
    if (failures.length > 0) {
      console.error(`\nstress gate: FAIL (${failures.length} violation(s))`)
      for (const f of failures) console.error(`  - ${f}`)
      process.exit(1)
    }
    console.log(`\nstress gate: PASS (${checks.length} checks, ${unverified.length} unverified)`)
  }
  if (!report.ok) process.exit(1)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err)
    process.exit(1)
  })
}

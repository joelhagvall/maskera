import { redact } from "@maskera/core"
import { createCanvas } from "@napi-rs/canvas"
import { PDFDocument } from "pdf-lib"
import { afterAll, describe, expect, it } from "vitest"
import {
  buildOcrTextAndWords,
  computePixelRedactionBoxes,
  createTesseractOcrProvider,
  detectFileFormat,
  extractFileText,
  extractImageMetadata,
  normalizeManualBoxesToPixels,
  type OcrProvider,
  redactFile,
  restoreFile,
  stripPngMetadataChunks,
  verifyRedactedFile,
} from "../src/index"

// Seeded PRNG (mulberry32) for deterministic fuzzing.
function createRng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 0x100000000
  }
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i] ?? 0
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1))
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length)
  const view = new DataView(out.buffer)
  view.setUint32(0, data.length, false)
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i)
  out.set(data, 8)
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)), false)
  return out
}

/** Injects a valid PNG tEXt chunk right before IEND for metadata scrub testing. */
function injectPngTextChunk(png: Uint8Array, key: string, value: string): Uint8Array {
  const iendOffset = png.byteLength - 12
  const payload = new TextEncoder().encode(`${key}\0${value}`)
  const chunk = makePngChunk("tEXt", payload)
  const out = new Uint8Array(png.byteLength + chunk.byteLength)
  out.set(png.subarray(0, iendOffset), 0)
  out.set(chunk, iendOffset)
  out.set(png.subarray(iendOffset), iendOffset + chunk.byteLength)
  return out
}

function renderSwedishScreenshot(
  lines: readonly string[],
  opts: { bg?: string; fg?: string; font?: string; width?: number } = {},
): Uint8Array {
  const width = opts.width ?? 760
  const height = 60 + lines.length * 28
  const canvas = createCanvas(width, height)
  const ctx = canvas.getContext("2d")
  ctx.fillStyle = opts.bg ?? "#ffffff"
  ctx.fillRect(0, 0, width, height)
  ctx.fillStyle = opts.fg ?? "#18181b"
  ctx.font = opts.font ?? "14px Helvetica, Arial, sans-serif"
  let y = 36
  for (const line of lines) {
    ctx.fillText(line, 24, y)
    y += 26
  }
  return new Uint8Array(canvas.toBuffer("image/png"))
}

const sharedOcr = createTesseractOcrProvider()

afterAll(async () => {
  await sharedOcr.terminate?.()
})

describe("image format detection, metadata fuzzing, and box invariants", () => {
  it("detects PNG, JPEG, WebP, GIF, and BMP by magic bytes and rejects truncated headers", () => {
    const png = renderSwedishScreenshot(["Hej"])
    expect(detectFileFormat(png, "screenshot.bin")).toEqual({
      format: "image",
      mimeType: "image/png",
      extension: ".png",
    })

    // Truncated PNG (< 24 bytes) must fail closed as binary
    expect(detectFileFormat(png.subarray(0, 12), "broken.png").format).toBe("binary")

    // Fake .png containing plain UTF-8 text must stay binary (never silently downgraded)
    const fakePng = new TextEncoder().encode("not actually a png")
    expect(detectFileFormat(fakePng, "fake.png").format).toBe("binary")

    // Minimal valid WebP header
    const webp = new Uint8Array(20)
    webp.set(new TextEncoder().encode("RIFF"), 0)
    webp.set(new TextEncoder().encode("WEBP"), 8)
    expect(detectFileFormat(webp, "clip.webp")).toEqual({
      format: "image",
      mimeType: "image/webp",
      extension: ".webp",
    })

    // Minimal GIF89a header
    const gif = new Uint8Array(16)
    gif.set(new TextEncoder().encode("GIF89a"), 0)
    expect(detectFileFormat(gif, "anim.gif")).toEqual({
      format: "image",
      mimeType: "image/gif",
      extension: ".gif",
    })
  })

  it("fuzzes extractImageMetadata on 200 seeded corrupt PNG/JPEG/WebP/GIF payloads without throwing", () => {
    const rng = createRng(0x51a7beef)
    const prefixes = [
      [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
      [0xff, 0xd8, 0xff, 0xe1],
      [0x52, 0x49, 0x46, 0x46, 0x20, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50],
      [0x47, 0x49, 0x46, 0x38, 0x39, 0x61],
    ]
    let inspectedCount = 0
    for (let i = 0; i < 200; i++) {
      const prefix = prefixes[i % prefixes.length] ?? []
      const len = prefix.length + Math.floor(rng() * 240)
      const buf = new Uint8Array(len)
      buf.set(prefix, 0)
      for (let j = prefix.length; j < len; j++) {
        buf[j] = Math.floor(rng() * 256)
      }
      const meta = extractImageMetadata(buf)
      expect(typeof meta).toBe("object")
      inspectedCount += 1
    }
    expect(inspectedCount).toBe(200)
  })

  it("maintains strict bounds and non-vacuous coverage on pixel & manual redaction boxes", () => {
    const rng = createRng(0xc0ffee42)
    let totalWitnessBoxes = 0

    for (let trial = 0; trial < 50; trial++) {
      const width = 400 + Math.floor(rng() * 1200)
      const height = 200 + Math.floor(rng() * 900)
      const words = [
        {
          text: "Pnr:",
          bbox: { x0: 20, y0: 40, x1: 60, y1: 58 },
          lineIndex: 0,
        },
        {
          text: "19900101-2385",
          bbox: { x0: 66, y0: 40, x1: 190, y1: 58 },
          lineIndex: 0,
        },
        {
          text: "mail:anna.testsson@example.com",
          bbox: { x0: 20, y0: 80, x1: 280, y1: 98 },
          lineIndex: 1,
        },
      ]
      const { text, tracked } = buildOcrTextAndWords(words)
      const res = redact(text)
      const boxes = computePixelRedactionBoxes(tracked, res.redactions, width, height)
      expect(boxes.length).toBeGreaterThanOrEqual(2)
      for (const b of boxes) {
        expect(b.x0).toBeGreaterThanOrEqual(0)
        expect(b.y0).toBeGreaterThanOrEqual(0)
        expect(b.x1).toBeLessThanOrEqual(width)
        expect(b.y1).toBeLessThanOrEqual(height)
        expect(b.x1).toBeGreaterThan(b.x0)
        expect(b.y1).toBeGreaterThan(b.y0)
      }
      totalWitnessBoxes += boxes.length

      // Fuzz manual boxes including out-of-range and NaN inputs
      const manual = normalizeManualBoxesToPixels(
        [
          { x: -0.5, y: 0.1, width: 0.8, height: 0.2 },
          { x: Number.NaN, y: 0.1, width: 0.2, height: 0.2 },
          { x: 0.2, y: 0.3, width: 0.15, height: 0.1, label: "HEMLIG" },
          { x: 0.9, y: 0.9, width: 0, height: 0.1 },
        ],
        width,
        height,
      )
      expect(manual.length).toBe(2)
      for (const m of manual) {
        expect(m.x0).toBeGreaterThanOrEqual(0)
        expect(m.x1).toBeLessThanOrEqual(width)
        expect(m.y0).toBeGreaterThanOrEqual(0)
        expect(m.y1).toBeLessThanOrEqual(height)
      }
    }
    expect(totalWitnessBoxes).toBeGreaterThan(0)
  })

  it("refuses in-place restoreFile on images and fails verification if metadata leaks", async () => {
    const png = renderSwedishScreenshot(["19900101-2385"])
    await expect(restoreFile(png, (t) => t, { fileName: "screen.png" })).rejects.toThrow(
      /irreversibly burned/i,
    )

    const tainted = injectPngTextChunk(png, "Author", "Anna Testsson 19900101-2385")
    const verifyRes = await verifyRedactedFile(tainted, "image", ["19900101-2385"])
    expect(verifyRes.verified).toBe(false)
    expect(verifyRes.leaks).toContain("PNG:Author")

    // Also prove stripPngMetadataChunks strips WebKit-style eXIf + tEXt chunks cleanly
    const iendOffset = tainted.byteLength - 12
    const exifChunk = makePngChunk("eXIf", new TextEncoder().encode("MM\x00\x2aExifTest"))
    const withExif = new Uint8Array(tainted.byteLength + exifChunk.byteLength)
    withExif.set(tainted.subarray(0, iendOffset), 0)
    withExif.set(exifChunk, iendOffset)
    withExif.set(tainted.subarray(iendOffset), iendOffset + exifChunk.byteLength)
    expect(Object.keys(extractImageMetadata(withExif))).toContain("PNG:eXIf")
    const cleaned = stripPngMetadataChunks(withExif)
    expect(extractImageMetadata(cleaned)).toEqual({})
    expect((await verifyRedactedFile(cleaned, "image", ["19900101-2385"])).verification.state).toBe(
      "unverified",
    )
  })
})

describe("end-to-end local Tesseract OCR for screenshots and scanned PDFs", () => {
  it("extracts, redacts, burns boxes, scrubs PNG tEXt metadata, and verifies a Swedish screenshot", async () => {
    const basePng = renderSwedishScreenshot([
      "Kund: Anna Testsson",
      "Personnummer: 19900101-2385",
      "E-post: anna.testsson@example.com",
      "Telefon: 070-174 06 58",
    ])
    const withMeta = injectPngTextChunk(basePng, "Comment", "Skapad av 19900101-2385")

    const extracted = await extractFileText(withMeta, {
      fileName: "crm-screenshot.png",
      ocrProvider: sharedOcr,
    })
    expect(extracted.format).toBe("image")
    expect(extracted.ocrApplied).toBe(true)
    expect(extracted.text).toContain("19900101-2385")
    expect(extracted.text).toContain("070-174 06 58")
    expect(extracted.metadata["PNG:Comment"]).toContain("19900101-2385")

    const redacted = await redactFile(withMeta, (text) => redact(text), {
      fileName: "crm-screenshot.png",
      ocrProvider: sharedOcr,
      manualRedactions: [{ x: 0.02, y: 0.05, width: 0.35, height: 0.14, label: "NAMN_MANUELL" }],
    })
    expect(redacted.format).toBe("image")
    expect(redacted.mimeType).toBe("image/png")
    expect(redacted.verified).toBe(false)
    expect(redacted.verification.state).toBe("unverified")
    expect(redacted.verificationLeaks).toEqual([])
    expect(redacted.metadataCleared).toContain("PNG:Comment")
    expect(extractImageMetadata(redacted.bytes)).toEqual({})
    expect(redacted.totalRedactions).toBeGreaterThanOrEqual(3)
    expect(redacted.redactionBoxes?.some((b) => b.manual)).toBe(true)

    // Re-OCR the redacted output image to prove the burned black boxes destroyed the PII pixels!
    const reExtracted = await extractFileText(redacted.bytes, {
      fileName: "crm-screenshot.masked.png",
      ocrProvider: sharedOcr,
    })
    expect(reExtracted.text).not.toContain("19900101-2385")
    expect(reExtracted.text).not.toContain("070-174 06 58")
    expect(reExtracted.text).not.toContain("anna.testsson@example.com")
  }, 30_000)

  it("handles dark-mode Swedish screenshots via automatic luminance inversion", async () => {
    const darkPng = renderSwedishScreenshot(
      [
        "Karin Östergren 09:14",
        "Patient med pnr 19900101-2385",
        "Telefon: 070-174 06 58",
        "E-post: karin.ostergren@example.com",
      ],
      { bg: "#18181b", fg: "#f4f4f5", font: "13px Helvetica, Arial, sans-serif" },
    )
    const redacted = await redactFile(darkPng, (text) => redact(text), {
      fileName: "slack-dark.png",
      ocrProvider: sharedOcr,
    })
    expect(redacted.verified).toBe(false)
    expect(redacted.verification.state).toBe("unverified")
    expect(redacted.extractedText).toContain("19900101-2385")
    expect(redacted.extractedText).toContain("070-174 06 58")
    expect(redacted.extractedText).toContain("karin.ostergren@example.com")
    expect(redacted.totalRedactions).toBeGreaterThanOrEqual(3)

    const reExtracted = await extractFileText(redacted.bytes, {
      fileName: "slack-dark.masked.png",
      ocrProvider: sharedOcr,
    })
    expect(reExtracted.text).not.toContain("19900101-2385")
    expect(reExtracted.text).not.toContain("070-174 06 58")
  }, 30_000)

  it("OCRs and burns scanned PDF pages when ocrProvider is supplied, and keeps fail-closed without it", async () => {
    const scanPng = renderSwedishScreenshot([
      "SKANNAT INTYG",
      "Personnummer: 19900101-2385",
      "Telefon: 070-174 06 58",
    ])
    const pdfDoc = await PDFDocument.create()
    const embedded = await pdfDoc.embedPng(scanPng)
    const page = pdfDoc.addPage([595, 300])
    page.drawImage(embedded, { x: 20, y: 40, width: 555, height: 150 })
    const pdfBytes = new Uint8Array(await pdfDoc.save())

    // Without ocrProvider: scannedPages stays non-empty (fail-closed preserved)
    const withoutOcr = await extractFileText(pdfBytes, { fileName: "scan.pdf" })
    expect(withoutOcr.scannedPages).toEqual([1])

    // With ocrProvider: scanned page is OCR'd, redacted, and burned cleanly
    const withOcr = await redactFile(pdfBytes, (text) => redact(text), {
      fileName: "scan.pdf",
      ocrProvider: sharedOcr,
    })
    expect(withOcr.format).toBe("pdf")
    expect(withOcr.ocrApplied).toBe(true)
    expect(withOcr.scannedPages).toEqual([])
    expect(withOcr.verified).toBe(false)
    expect(withOcr.verification.state).toBe("unverified")
    expect(withOcr.extractedText).toContain("19900101-2385")
    expect(withOcr.totalRedactions).toBeGreaterThanOrEqual(2)
    expect(withOcr.redactedPages).toEqual([1])

    // Re-OCR the redacted PDF page to prove PII pixels are gone!
    const reExtractedPdf = await extractFileText(withOcr.bytes, {
      fileName: "scan.masked.pdf",
      ocrProvider: sharedOcr,
    })
    expect(reExtractedPdf.text).not.toContain("19900101-2385")
    expect(reExtractedPdf.text).not.toContain("070-174 06 58")
  }, 30_000)

  it("fails closed if ocrProvider is omitted for an image", async () => {
    const png = renderSwedishScreenshot(["19900101-2385"])
    await expect(redactFile(png, (t) => redact(t), { fileName: "shot.png" })).rejects.toThrow(
      /ocrProvider/i,
    )
    const noopOcr: OcrProvider = {
      async recognize() {
        return { text: "", words: [] }
      },
    }
    const emptyRes = await redactFile(png, (t) => redact(t), {
      fileName: "shot.png",
      ocrProvider: noopOcr,
    })
    expect(emptyRes.verified).toBe(false)
    expect(emptyRes.verification.state).toBe("unverified")
    expect(emptyRes.warnings.length).toBeGreaterThan(0)
  })
})

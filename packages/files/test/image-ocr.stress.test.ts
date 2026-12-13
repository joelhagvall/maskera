import { redact } from "@maskera/core"
import { createCanvas } from "@napi-rs/canvas"
import { degrees, PDFDocument, rgb, StandardFonts } from "pdf-lib"
import { afterAll, describe, expect, it } from "vitest"
import {
  buildOcrTextAndWords,
  computePixelRedactionBoxes,
  createTesseractOcrProvider,
  detectFileFormat,
  extractFileText,
  extractImageMetadata,
  inspectImageHeaderDimensions,
  type OcrProvider,
  redactFile,
} from "../src/index"

const sharedOcr = createTesseractOcrProvider()

afterAll(async () => {
  await sharedOcr.terminate?.()
})

function makeCanvasBytes(
  width: number,
  height: number,
  draw: (
    ctx: ReturnType<ReturnType<typeof createCanvas>["getContext"]>,
    w: number,
    h: number,
  ) => void,
  format: "png" | "jpeg" = "png",
): Uint8Array {
  const canvas = createCanvas(width, height)
  draw(canvas.getContext("2d"), width, height)
  const buf = format === "jpeg" ? canvas.toBuffer("image/jpeg", 40) : canvas.toBuffer("image/png")
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
}

function makePngWithDimensions(width: number, height: number): Uint8Array {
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

function makeJpegWithDimensions(width: number, height: number): Uint8Array {
  // SOI + SOF0 segment declaring (width, height)
  const bytes = new Uint8Array(20)
  bytes.set([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08], 0)
  const view = new DataView(bytes.buffer)
  view.setUint16(7, height, false)
  view.setUint16(9, width, false)
  bytes[11] = 3
  return bytes
}

function makeGifWithDimensions(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(14)
  bytes.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61], 0)
  const view = new DataView(bytes.buffer)
  view.setUint16(6, width, true)
  view.setUint16(8, height, true)
  return bytes
}

function makeBmpWithDimensions(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(64)
  bytes.set([0x42, 0x4d], 0)
  const view = new DataView(bytes.buffer)
  view.setUint32(2, bytes.byteLength, true)
  view.setUint32(10, 54, true)
  view.setUint32(14, 40, true)
  view.setInt32(18, width, true)
  view.setInt32(22, -height, true) // negative top-down DIB height
  return bytes
}

function makeWebpVp8xWithDimensions(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(30)
  bytes.set([0x52, 0x49, 0x46, 0x46], 0) // RIFF
  bytes.set([0x57, 0x45, 0x42, 0x50], 8) // WEBP
  bytes.set([0x56, 0x50, 0x38, 0x58], 12) // VP8X
  const wMinus1 = width - 1
  const hMinus1 = height - 1
  bytes[24] = wMinus1 & 0xff
  bytes[25] = (wMinus1 >>> 8) & 0xff
  bytes[26] = (wMinus1 >>> 16) & 0xff
  bytes[27] = hMinus1 & 0xff
  bytes[28] = (hMinus1 >>> 8) & 0xff
  bytes[29] = (hMinus1 >>> 16) & 0xff
  return bytes
}

describe("image & scanned-PDF OCR adversarial stress suite", () => {
  it("rejects PNG/JPEG/GIF/BMP/WebP decompression bombs BEFORE decodeImage is invoked", async () => {
    const bombs: Array<{ name: string; bytes: Uint8Array; w: number; h: number }> = [
      { name: "bomb.png", bytes: makePngWithDimensions(65_535, 65_535), w: 65_535, h: 65_535 },
      { name: "bomb.jpg", bytes: makeJpegWithDimensions(15_000, 15_000), w: 15_000, h: 15_000 },
      { name: "bomb.gif", bytes: makeGifWithDimensions(20_000, 20_000), w: 20_000, h: 20_000 },
      { name: "bomb.bmp", bytes: makeBmpWithDimensions(30_000, 30_000), w: 30_000, h: 30_000 },
      {
        name: "bomb.webp",
        bytes: makeWebpVp8xWithDimensions(20_000, 20_000),
        w: 20_000,
        h: 20_000,
      },
    ]

    let decodeCalls = 0
    const spyCanvasProvider = {
      createCanvas: () => {
        throw new Error("should not allocate canvas for bomb")
      },
      toPngBytes: () => new Uint8Array(),
      decodeImage: async () => {
        decodeCalls += 1
        throw new Error("decodeImage MUST NOT be called for header-rejected bombs")
      },
    }
    const stubOcr: OcrProvider = {
      recognize: async () => ({ words: [] }),
    }

    for (const bomb of bombs) {
      expect(inspectImageHeaderDimensions(bomb.bytes)).toEqual({ width: bomb.w, height: bomb.h })
      await expect(
        redactFile(bomb.bytes, (t) => redact(t), {
          fileName: bomb.name,
          ocrProvider: stubOcr,
          canvasProvider: spyCanvasProvider,
        }),
      ).rejects.toThrow(/Unsupported image dimensions/i)
      await expect(
        extractFileText(bomb.bytes, {
          fileName: bomb.name,
          ocrProvider: stubOcr,
          canvasProvider: spyCanvasProvider,
        }),
      ).rejects.toThrow(/Unsupported image dimensions/i)
    }

    expect(decodeCalls).toBe(0)
  })

  it("folds digit-flanked OCR em-dashes and repairs @ -> Q/copyright email glitches", async () => {
    const png = makeCanvasBytes(400, 120, (ctx, w, h) => {
      ctx.fillStyle = "#ffffff"
      ctx.fillRect(0, 0, w, h)
    })
    const syntheticOcr: OcrProvider = {
      recognize: async () => ({
        words: [
          {
            text: "19900101\u20142385",
            bbox: { x0: 20, y0: 20, x1: 180, y1: 42 },
            lineIndex: 0,
          },
          {
            text: "070\u2015174",
            bbox: { x0: 20, y0: 50, x1: 90, y1: 70 },
            lineIndex: 1,
          },
          {
            text: "06",
            bbox: { x0: 95, y0: 50, x1: 120, y1: 70 },
            lineIndex: 1,
          },
          {
            text: "58",
            bbox: { x0: 125, y0: 50, x1: 150, y1: 70 },
            lineIndex: 1,
          },
          {
            text: "anna.testssonQexample.com",
            bbox: { x0: 20, y0: 80, x1: 240, y1: 100 },
            lineIndex: 2,
          },
          {
            text: "Notering \u2014 vanlig text",
            bbox: { x0: 250, y0: 80, x1: 390, y1: 100 },
            lineIndex: 2,
          },
        ],
      }),
    }

    const res = await redactFile(png, (t) => redact(t), {
      fileName: "ocr-glitches.png",
      ocrProvider: syntheticOcr,
      verify: true,
    })

    expect(res.verified).toBe(false)
    expect(res.verification.state).toBe("unverified")
    expect(res.counts.PERSONNUMMER).toBe(1)
    expect(res.counts.TELEFON).toBe(1)
    expect(res.counts.EPOST).toBe(1)
    expect(res.redactedText).toContain("Notering \u2014 vanlig text")
    expect(res.redactedText).not.toContain("19900101")
    expect(res.redactedText).not.toContain("anna.testsson")
  })

  it("achieves 100% redaction and 0 post-burn leaks across 12 adversarial visual layouts", async () => {
    const cases: Array<{
      name: string
      fileName: string
      bytes: Uint8Array
      expected: string[]
    }> = [
      {
        name: "small-10px-light",
        fileName: "small-10px.png",
        bytes: makeCanvasBytes(900, 180, (ctx, w, h) => {
          ctx.fillStyle = "#ffffff"
          ctx.fillRect(0, 0, w, h)
          ctx.fillStyle = "#111111"
          ctx.font = "10px sans-serif"
          ctx.fillText(
            "PNR: 19900101-2385   Tel: 070-174 06 58   Mail: anna.testsson@example.com",
            20,
            60,
          )
        }),
        expected: ["19900101-2385", "070-174 06 58", "anna.testsson@example.com"],
      },
      {
        name: "low-contrast-gray",
        fileName: "low-contrast.png",
        bytes: makeCanvasBytes(900, 200, (ctx, w, h) => {
          ctx.fillStyle = "#ffffff"
          ctx.fillRect(0, 0, w, h)
          ctx.fillStyle = "#71717a"
          ctx.font = "15px sans-serif"
          ctx.fillText("PNR: 19900101-2385  E-post: anna.testsson@example.com", 24, 90)
        }),
        expected: ["19900101-2385", "anna.testsson@example.com"],
      },
      {
        name: "dark-muted-gray",
        fileName: "dark-muted.png",
        bytes: makeCanvasBytes(900, 200, (ctx, w, h) => {
          ctx.fillStyle = "#09090b"
          ctx.fillRect(0, 0, w, h)
          ctx.fillStyle = "#a1a1aa"
          ctx.font = "16px sans-serif"
          ctx.fillText(
            "PNR: 19900101-2385  Telefon: 070-174 06 58  anna.testsson@example.com",
            24,
            90,
          )
        }),
        expected: ["19900101-2385", "070-174 06 58", "anna.testsson@example.com"],
      },
      {
        name: "mixed-dark-header-light-body",
        fileName: "mixed-header.png",
        bytes: makeCanvasBytes(900, 320, (ctx, w, h) => {
          ctx.fillStyle = "#ffffff"
          ctx.fillRect(0, 0, w, h)
          ctx.fillStyle = "#18181b"
          ctx.fillRect(0, 0, w, 72)
          ctx.fillStyle = "#fafafa"
          ctx.font = "18px sans-serif"
          ctx.fillText("Header: anna.testsson@example.com", 24, 44)
          ctx.fillStyle = "#111111"
          ctx.fillText("Personnummer: 19900101-2385", 24, 150)
          ctx.fillText("Telefon: 070-174 06 58", 24, 210)
        }),
        expected: ["anna.testsson@example.com", "19900101-2385", "070-174 06 58"],
      },
      {
        name: "mixed-dark-sidebar-light-main",
        fileName: "mixed-sidebar.png",
        bytes: makeCanvasBytes(900, 320, (ctx, w, h) => {
          ctx.fillStyle = "#ffffff"
          ctx.fillRect(0, 0, w, h)
          ctx.fillStyle = "#18181b"
          ctx.fillRect(0, 0, 260, h)
          ctx.fillStyle = "#fafafa"
          ctx.font = "16px sans-serif"
          ctx.fillText("070-174 06 58", 20, 80)
          ctx.fillStyle = "#111111"
          ctx.font = "18px sans-serif"
          ctx.fillText("PNR: 19900101-2385", 300, 100)
          ctx.fillText("Mail: anna.testsson@example.com", 300, 160)
        }),
        expected: ["070-174 06 58", "19900101-2385", "anna.testsson@example.com"],
      },
      {
        name: "transparent-white-text",
        fileName: "transparent-white.png",
        bytes: makeCanvasBytes(900, 220, (ctx) => {
          ctx.fillStyle = "#ffffff"
          ctx.font = "20px sans-serif"
          ctx.fillText("Personnummer: 19900101-2385", 30, 80)
          ctx.fillText("Mobil: 070-174 06 58", 30, 140)
        }),
        expected: ["19900101-2385", "070-174 06 58"],
      },
      {
        name: "colored-badge-bg",
        fileName: "colored-badges.png",
        bytes: makeCanvasBytes(900, 240, (ctx, w, h) => {
          ctx.fillStyle = "#ffffff"
          ctx.fillRect(0, 0, w, h)
          ctx.fillStyle = "#fef08a"
          ctx.fillRect(20, 40, 500, 44)
          ctx.fillStyle = "#713f12"
          ctx.font = "16px sans-serif"
          ctx.fillText("E-post: anna.testsson@example.com", 32, 68)
          ctx.fillStyle = "#dbeafe"
          ctx.fillRect(20, 110, 380, 44)
          ctx.fillStyle = "#1e3a8a"
          ctx.fillText("PNR: 19900101-2385", 32, 138)
        }),
        expected: ["anna.testsson@example.com", "19900101-2385"],
      },
      {
        name: "skewed-3deg-photo",
        fileName: "skewed-photo.png",
        bytes: makeCanvasBytes(900, 260, (ctx, w, h) => {
          ctx.fillStyle = "#f4f4f5"
          ctx.fillRect(0, 0, w, h)
          ctx.save()
          ctx.translate(60, 40)
          ctx.rotate((3 * Math.PI) / 180)
          ctx.fillStyle = "#18181b"
          ctx.font = "20px sans-serif"
          ctx.fillText("Patient: 19900101-2385", 0, 50)
          ctx.fillText("Telefon: 070-174 06 58", 0, 110)
          ctx.restore()
        }),
        expected: ["19900101-2385", "070-174 06 58"],
      },
      {
        name: "jpeg-q40-artifacts",
        fileName: "compressed.jpg",
        bytes: makeCanvasBytes(
          900,
          220,
          (ctx, w, h) => {
            ctx.fillStyle = "#ffffff"
            ctx.fillRect(0, 0, w, h)
            ctx.fillStyle = "#111111"
            ctx.font = "18px sans-serif"
            ctx.fillText("PNR: 19900101-2385   Tel: 070-174 06 58", 24, 90)
          },
          "jpeg",
        ),
        expected: ["19900101-2385", "070-174 06 58"],
      },
      {
        name: "multi-column-table",
        fileName: "table.png",
        bytes: makeCanvasBytes(960, 280, (ctx, w, h) => {
          ctx.fillStyle = "#ffffff"
          ctx.fillRect(0, 0, w, h)
          ctx.fillStyle = "#111111"
          ctx.font = "16px sans-serif"
          ctx.fillText("Personnummer", 24, 50)
          ctx.fillText("Telefon", 340, 50)
          ctx.fillText("E-post", 600, 50)
          ctx.fillText("19900101-2385", 24, 110)
          ctx.fillText("070-174 06 58", 340, 110)
          ctx.fillText("anna.testsson@example.com", 600, 110)
        }),
        expected: ["19900101-2385", "070-174 06 58", "anna.testsson@example.com"],
      },
      {
        name: "centenarian-plus-pnr-and-mono",
        fileName: "centenarian.png",
        bytes: makeCanvasBytes(900, 200, (ctx, w, h) => {
          ctx.fillStyle = "#ffffff"
          ctx.fillRect(0, 0, w, h)
          ctx.fillStyle = "#111111"
          ctx.font = "18px monospace"
          ctx.fillText("19000101+9801   202100-4748", 24, 90)
        }),
        expected: ["19000101+9801", "202100-4748"],
      },
      {
        name: "dense-40-line-scroll-capture",
        fileName: "dense-40.png",
        bytes: makeCanvasBytes(900, 1100, (ctx, w, h) => {
          ctx.fillStyle = "#ffffff"
          ctx.fillRect(0, 0, w, h)
          ctx.fillStyle = "#111111"
          ctx.font = "15px sans-serif"
          for (let i = 0; i < 38; i++) {
            ctx.fillText(`Rad ${i + 1}: vanlig anteckning utan personuppgifter`, 24, 30 + i * 26)
          }
          ctx.fillText("Rad 39: PNR 19900101-2385 och tel 070-174 06 58", 24, 30 + 38 * 26)
          ctx.fillText("Rad 40: kontakt anna.testsson@example.com", 24, 30 + 39 * 26)
        }),
        expected: ["19900101-2385", "070-174 06 58", "anna.testsson@example.com"],
      },
    ]

    for (const tc of cases) {
      const res = await redactFile(tc.bytes, (t) => redact(t), {
        fileName: tc.fileName,
        ocrProvider: sharedOcr,
        verify: true,
      })
      expect(res.verified).toBe(false)
      expect(res.verification.state, `${tc.name} failed post-redaction verification`).toBe(
        "unverified",
      )
      const post = await extractFileText(res.bytes, {
        fileName: "out.png",
        ocrProvider: sharedOcr,
      })
      for (const expected of tc.expected) {
        const compactExpected = expected.replace(/\s+/g, "")
        expect(
          res.redactions.some((r) => r.value.replace(/\s+/g, "") === compactExpected),
          `${tc.name} missed expected PII: ${expected} (extracted: ${res.extractedText})`,
        ).toBe(true)
        expect(
          post.text.replace(/\s+/g, ""),
          `${tc.name} leaked PII after pixel burn: ${expected}`,
        ).not.toContain(compactExpected)
      }
    }
  }, 60_000)

  it("serializes 10 concurrent OCR redactions cleanly and auto-heals after corrupt input", async () => {
    const inputs = Array.from({ length: 10 }, (_, idx) => {
      const phone = idx % 2 === 0 ? "070-174 06 58" : "070-174 06 59"
      return {
        phone,
        bytes: makeCanvasBytes(520, 120, (ctx, w, h) => {
          ctx.fillStyle = "#ffffff"
          ctx.fillRect(0, 0, w, h)
          ctx.fillStyle = "#111111"
          ctx.font = "20px sans-serif"
          ctx.fillText(`Rad ${idx}: ${phone}`, 24, 70)
        }),
      }
    })

    const results = await Promise.all(
      inputs.map((inp, idx) =>
        redactFile(inp.bytes, (t) => redact(t), {
          fileName: `batch-${idx}.png`,
          ocrProvider: sharedOcr,
          verify: true,
        }),
      ),
    )

    for (let i = 0; i < results.length; i++) {
      const r = results[i]
      expect(r?.verified).toBe(false)
      expect(r?.verification.state).toBe("unverified")
      expect(r?.counts.TELEFON).toBe(1)
      expect(r?.redactions[0]?.value.replace(/\s+/g, "")).toBe(inputs[i]?.phone.replace(/\s+/g, ""))
    }

    // Trigger a real Tesseract failure on corrupt bytes, then prove the worker auto-heals.
    await expect(sharedOcr.recognize(new Uint8Array([0x01, 0x02, 0x03]))).rejects.toThrow()
    const firstInput = inputs[0]
    expect(firstInput).toBeDefined()
    const recovered = await redactFile(firstInput?.bytes ?? new Uint8Array(), (t) => redact(t), {
      fileName: "recovered.png",
      ocrProvider: sharedOcr,
      verify: true,
    })
    expect(recovered.verified).toBe(false)
    expect(recovered.verification.state).toBe("unverified")
    expect(recovered.counts.TELEFON).toBe(1)
  }, 45_000)

  it("redacts multi-page mixed vector, scanned, and hybrid PDFs with consistent numbering and zero leaks", async () => {
    const doc = await PDFDocument.create()
    const font = await doc.embedFont(StandardFonts.Helvetica)

    // Page 1: native vector text
    const p1 = doc.addPage([595, 420])
    p1.drawText("Sida 1 vektor: PNR 19900101-2385", { x: 40, y: 360, size: 16, font })

    // Page 2: pure scanned raster image repeating the same PNR + phone
    const scanPng = makeCanvasBytes(900, 600, (ctx, w, h) => {
      ctx.fillStyle = "#ffffff"
      ctx.fillRect(0, 0, w, h)
      ctx.fillStyle = "#111111"
      ctx.font = "28px sans-serif"
      ctx.fillText("Skannad bilaga: 19900101-2385", 40, 140)
      ctx.fillText("Telefon: 070-174 06 58", 40, 220)
    })
    const p2Img = await doc.embedPng(scanPng)
    const p2 = doc.addPage([595, 420])
    p2.drawImage(p2Img, { x: 0, y: 0, width: 595, height: 420 })

    // Page 3: hybrid page (tiny faint vector header + large raster scan)
    const hybridScan = makeCanvasBytes(900, 500, (ctx, w, h) => {
      ctx.fillStyle = "#ffffff"
      ctx.fillRect(0, 0, w, h)
      ctx.fillStyle = "#111111"
      ctx.font = "26px sans-serif"
      ctx.fillText("Kontakt: anna.testsson@example.com", 40, 160)
    })
    const p3Img = await doc.embedPng(hybridScan)
    const p3 = doc.addPage([595, 420])
    p3.drawImage(p3Img, { x: 0, y: 0, width: 595, height: 360 })
    p3.drawText("Header: 202100-4748", {
      x: 40,
      y: 392,
      size: 8,
      font,
      color: rgb(0.55, 0.55, 0.55),
    })

    const pdfBytes = new Uint8Array(await doc.save())
    const res = await redactFile(pdfBytes, (t) => redact(t), {
      fileName: "mixed-3page.pdf",
      ocrProvider: sharedOcr,
      ocrScannedPdfPages: true,
      verify: true,
    })

    expect(res.verified).toBe(false)
    expect(res.verification.state).toBe("unverified")
    expect(res.scannedPages).toEqual([])
    expect(res.totalPages).toBe(3)
    expect(res.redactedPages).toEqual([1, 2, 3])
    expect(res.counts.PERSONNUMMER).toBeGreaterThanOrEqual(2)
    expect(res.counts.TELEFON).toBeGreaterThanOrEqual(1)
    expect(res.counts.EPOST).toBeGreaterThanOrEqual(1)
    expect(res.counts.ORGANISATIONSNUMMER).toBeGreaterThanOrEqual(1)

    // Consistent placeholder numbering across vector page 1 and scanned page 2
    const pnrReplacements = new Set(
      res.redactions.filter((r) => r.label === "PERSONNUMMER").map((r) => r.replacement),
    )
    expect(pnrReplacements.size).toBe(1)

    const after = await extractFileText(res.bytes, {
      fileName: "out.pdf",
      ocrProvider: sharedOcr,
      ocrScannedPdfPages: true,
    })
    expect(after.text).not.toContain("19900101-2385")
    expect(after.text).not.toContain("070-174 06 58")
    expect(after.text).not.toContain("anna.testsson@example.com")
    expect(after.text).not.toContain("202100-4748")
  }, 45_000)

  it("merges horizontally overlapping boxes with different labels to avoid label collisions", () => {
    const { tracked } = buildOcrTextAndWords([
      { text: "anna", bbox: { x0: 40, y0: 100, x1: 90, y1: 120 }, lineIndex: 0 },
      { text: "testsson@example.com", bbox: { x0: 91, y0: 100, x1: 280, y1: 120 }, lineIndex: 0 },
      { text: "070-174", bbox: { x0: 360, y0: 100, x1: 430, y1: 120 }, lineIndex: 0 },
    ])
    const boxes = computePixelRedactionBoxes(
      tracked,
      [
        { start: 0, end: 4, label: "NAMN", replacement: "[NAMN_1]" },
        { start: 5, end: 25, label: "EPOST", replacement: "[EPOST_1]" },
        { start: 26, end: 33, label: "TELEFON", replacement: "[TELEFON_1]" },
      ],
      600,
      200,
    )
    // Overlapping [NAMN_1] + [EPOST_1] merge into one clean [EPOST_1] box; distant [TELEFON_1] stays separate
    expect(boxes).toHaveLength(2)
    expect(boxes[0]?.replacement).toBe("[EPOST_1]")
    expect(boxes[1]?.replacement).toBe("[TELEFON_1]")
  })

  it("handles 10 additional real-world torture layouts (tight crops, dark pills, VS Code JSON, Excel gridlines, 4K, tall mobile scroll, finance)", async () => {
    const extraCases: Array<{
      name: string
      bytes: Uint8Array
      expected: string[]
    }> = [
      {
        name: "tight-crop-0px-margin",
        bytes: makeCanvasBytes(172, 24, (ctx, w, h) => {
          ctx.fillStyle = "#ffffff"
          ctx.fillRect(0, 0, w, h)
          ctx.fillStyle = "#111111"
          ctx.font = "18px Helvetica, Arial, sans-serif"
          ctx.fillText("19900101-2385", 1, 19)
        }),
        expected: ["19900101-2385"],
      },
      {
        name: "tight-crop-dark-1px",
        bytes: makeCanvasBytes(230, 26, (ctx, w, h) => {
          ctx.fillStyle = "#18181b"
          ctx.fillRect(0, 0, w, h)
          ctx.fillStyle = "#fafafa"
          ctx.font = "16px Helvetica, Arial, sans-serif"
          ctx.fillText("anna.testsson@example.com", 2, 19)
        }),
        expected: ["anna.testsson@example.com"],
      },
      {
        name: "dark-blue-pill-on-white",
        bytes: makeCanvasBytes(800, 220, (ctx, w, h) => {
          ctx.fillStyle = "#ffffff"
          ctx.fillRect(0, 0, w, h)
          ctx.fillStyle = "#1d4ed8"
          ctx.fillRect(24, 40, 400, 44)
          ctx.fillStyle = "#ffffff"
          ctx.font = "600 16px Helvetica, Arial, sans-serif"
          ctx.fillText("E-post: anna.testsson@example.com", 36, 68)
          ctx.fillStyle = "#991b1b"
          ctx.fillRect(24, 110, 280, 44)
          ctx.fillStyle = "#ffffff"
          ctx.fillText("PNR: 19900101-2385", 36, 138)
        }),
        expected: ["anna.testsson@example.com", "19900101-2385"],
      },
      {
        name: "vscode-dark-syntax-json",
        bytes: makeCanvasBytes(920, 260, (ctx, w, h) => {
          ctx.fillStyle = "#1e1e1e"
          ctx.fillRect(0, 0, w, h)
          ctx.font = "15px Menlo, monospace"
          ctx.fillStyle = "#9cdcfe"
          ctx.fillText('  "pnr":', 24, 56)
          ctx.fillStyle = "#ce9178"
          ctx.fillText('"19900101-2385",', 120, 56)
          ctx.fillStyle = "#9cdcfe"
          ctx.fillText('  "phone":', 24, 92)
          ctx.fillStyle = "#ce9178"
          ctx.fillText('"070-174 06 58",', 136, 92)
          ctx.fillStyle = "#9cdcfe"
          ctx.fillText('  "email":', 24, 128)
          ctx.fillStyle = "#86efac"
          ctx.fillText('"anna.testsson@example.com",', 136, 128)
          ctx.fillStyle = "#9cdcfe"
          ctx.fillText('  "orgnr":', 24, 164)
          ctx.fillStyle = "#fdba74"
          ctx.fillText('"202100-4748"', 136, 164)
        }),
        expected: ["19900101-2385", "070-174 06 58", "anna.testsson@example.com", "202100-4748"],
      },
      {
        name: "excel-tight-gridlines",
        bytes: makeCanvasBytes(960, 220, (ctx, w, h) => {
          ctx.fillStyle = "#ffffff"
          ctx.fillRect(0, 0, w, h)
          ctx.strokeStyle = "#cbd5e1"
          ctx.lineWidth = 1
          for (let x = 20; x <= 900; x += 220) {
            ctx.beginPath()
            ctx.moveTo(x, 30)
            ctx.lineTo(x, 150)
            ctx.stroke()
          }
          for (let y = 30; y <= 150; y += 30) {
            ctx.beginPath()
            ctx.moveTo(20, y)
            ctx.lineTo(900, y)
            ctx.stroke()
          }
          ctx.fillStyle = "#0f172a"
          ctx.font = "14px Helvetica, Arial, sans-serif"
          ctx.fillText("Personnummer", 26, 50)
          ctx.fillText("Telefon", 246, 50)
          ctx.fillText("E-post", 466, 50)
          ctx.fillText("Orgnr", 686, 50)
          ctx.fillText("19900101-2385", 26, 80)
          ctx.fillText("070-174 06 58", 246, 80)
          ctx.fillText("anna.testsson@example.com", 466, 80)
          ctx.fillText("202100-4748", 686, 80)
        }),
        expected: ["19900101-2385", "070-174 06 58", "anna.testsson@example.com", "202100-4748"],
      },
      {
        name: "macos-window-dark-transparent-border",
        bytes: makeCanvasBytes(900, 380, (ctx, w, h) => {
          ctx.fillStyle = "#18181b"
          ctx.fillRect(80, 60, w - 160, h - 120)
          ctx.fillStyle = "#f4f4f5"
          ctx.font = "18px Helvetica, Arial, sans-serif"
          ctx.fillText("Personnummer: 19900101-2385", 110, 140)
          ctx.fillText("Telefon: 070-174 06 58", 110, 190)
          ctx.fillText("E-post: anna.testsson@example.com", 110, 240)
        }),
        expected: ["19900101-2385", "070-174 06 58", "anna.testsson@example.com"],
      },
      {
        name: "4k-3840x2160-downscale",
        bytes: makeCanvasBytes(3840, 2160, (ctx, w, h) => {
          ctx.fillStyle = "#ffffff"
          ctx.fillRect(0, 0, w, h)
          ctx.fillStyle = "#111111"
          ctx.font = "36px Helvetica, Arial, sans-serif"
          ctx.fillText("Personnummer: 19900101-2385", 120, 300)
          ctx.fillText("Telefon: 070-174 06 58", 120, 420)
          ctx.fillText("E-post: anna.testsson@example.com", 2200, 1800)
        }),
        expected: ["19900101-2385", "070-174 06 58", "anna.testsson@example.com"],
      },
      {
        name: "mobile-tall-390x4200",
        bytes: makeCanvasBytes(390, 4200, (ctx, w, h) => {
          ctx.fillStyle = "#ffffff"
          ctx.fillRect(0, 0, w, h)
          ctx.fillStyle = "#111111"
          ctx.font = "16px Helvetica, Arial, sans-serif"
          ctx.fillText("Topp PNR: 19900101-2385", 16, 80)
          ctx.fillText("Mitt tel: 070-174 06 58", 16, 2100)
          ctx.fillText("Botten: anna.testsson@example.com", 16, 4080)
        }),
        expected: ["19900101-2385", "070-174 06 58", "anna.testsson@example.com"],
      },
      {
        name: "swedish-finance-and-italic",
        bytes: makeCanvasBytes(960, 340, (ctx, w, h) => {
          ctx.fillStyle = "#ffffff"
          ctx.fillRect(0, 0, w, h)
          ctx.fillStyle = "#111111"
          ctx.font = "italic 18px Helvetica, Arial, sans-serif"
          ctx.fillText("Samordningsnr: 19640372-2397", 24, 56)
          ctx.font = "bold 18px Helvetica, Arial, sans-serif"
          ctx.fillText("Bankgiro: 991-2346   Plusgiro: 920100-5", 24, 110)
          ctx.font = "18px Helvetica, Arial, sans-serif"
          ctx.fillText("IBAN: SE42 8000 0890 1191 4616 8423", 24, 166)
          ctx.fillText("Kort: 4242 4242 4242 4242", 24, 222)
        }),
        expected: [
          "19640372-2397",
          "991-2346",
          "920100-5",
          "SE42 8000 0890 1191 4616 8423",
          "4242 4242 4242 4242",
        ],
      },
      {
        name: "multi-pastel-badges",
        bytes: makeCanvasBytes(920, 300, (ctx, w, h) => {
          ctx.fillStyle = "#ffffff"
          ctx.fillRect(0, 0, w, h)
          ctx.font = "16px Helvetica, Arial, sans-serif"
          ctx.fillStyle = "#dcfce7"
          ctx.fillRect(20, 30, 440, 44)
          ctx.fillStyle = "#14532d"
          ctx.fillText("E-post: anna.testsson@example.com", 32, 58)
          ctx.fillStyle = "#fce7f3"
          ctx.fillRect(20, 96, 360, 44)
          ctx.fillStyle = "#831843"
          ctx.fillText("PNR: 19900101-2385", 32, 124)
          ctx.fillStyle = "#ffedd5"
          ctx.fillRect(20, 162, 340, 44)
          ctx.fillStyle = "#7c2d12"
          ctx.fillText("Tel: 070-174 06 58", 32, 190)
        }),
        expected: ["anna.testsson@example.com", "19900101-2385", "070-174 06 58"],
      },
      {
        name: "muted-gray-small-phone-with-black-body",
        bytes: makeCanvasBytes(1860, 1210, (ctx, w, h) => {
          ctx.fillStyle = "#ffffff"
          ctx.fillRect(0, 0, w, h)
          ctx.fillStyle = "#111111"
          ctx.font = "22px Helvetica, Arial, sans-serif"
          ctx.fillText(
            "Hej, jag har testat att skicka in en intresseanmälan från hemsidan.",
            40,
            80,
          )
          ctx.fillText("Kontaktperson: anna.testsson@example.com", 40, 140)
          // High-contrast dark box nearby so Otsu binarization skews dark.
          ctx.fillStyle = "#111111"
          ctx.fillRect(40, 980, 260, 26)
          // Small muted-gray secondary UI phone number (Tailwind slate-400, 12px)
          // right under the dark box, matching nested CRM/email screenshots where
          // raw Otsu drops faint gray metadata unless midtones are darkened first.
          ctx.fillStyle = "#94a3b8"
          ctx.font = "12px Helvetica, Arial, sans-serif"
          ctx.fillText("+46 701 74 06 58", 44, 1026)
          ctx.fillStyle = "#111111"
          ctx.font = "20px Helvetica, Arial, sans-serif"
          ctx.fillText("mailet i intresseformuläret", 320, 1030)
        }),
        expected: ["anna.testsson@example.com", "+46 701 74 06 58"],
      },
    ]

    for (const tc of extraCases) {
      const res = await redactFile(tc.bytes, (t) => redact(t), {
        fileName: `${tc.name}.png`,
        ocrProvider: sharedOcr,
        verify: true,
      })
      expect(res.verified).toBe(false)
      expect(res.verification.state, `${tc.name} failed verification`).toBe("unverified")
      const post = await extractFileText(res.bytes, {
        fileName: "out.png",
        ocrProvider: sharedOcr,
      })
      for (const expected of tc.expected) {
        const compactExpected = expected.replace(/\s+/g, "")
        expect(
          res.redactions.some((r) => r.value.replace(/\s+/g, "") === compactExpected),
          `${tc.name} missed ${expected} (OCR: ${res.extractedText})`,
        ).toBe(true)
        expect(post.text.replace(/\s+/g, ""), `${tc.name} leaked ${expected}`).not.toContain(
          compactExpected,
        )
      }
    }
  }, 90_000)

  it("handles WebP, EXIF-rotated JPEG with 50KB XMP PII, polyglot rejection, animated GIF flattening, and rotated scanned PDFs", async () => {
    const c = createCanvas(640, 140)
    const ctx = c.getContext("2d")
    ctx.fillStyle = "#ffffff"
    ctx.fillRect(0, 0, 640, 140)
    ctx.fillStyle = "#111111"
    ctx.font = "22px Helvetica, Arial, sans-serif"
    ctx.fillText("PNR: 19900101-2385", 24, 80)

    // WebP
    const webpRes = await redactFile(new Uint8Array(c.toBuffer("image/webp")), (t) => redact(t), {
      fileName: "shot.webp",
      ocrProvider: sharedOcr,
      verify: true,
    })
    expect(webpRes.verified).toBe(false)
    expect(webpRes.verification.state).toBe("unverified")
    expect(webpRes.totalRedactions).toBe(1)
    expect(webpRes.mimeType).toBe("image/png")

    // JPEG Orientation=3 (180 deg) + 50KB XMP containing raw PII
    const c180 = createCanvas(640, 140)
    const ctx180 = c180.getContext("2d")
    ctx180.fillStyle = "#ffffff"
    ctx180.fillRect(0, 0, 640, 140)
    ctx180.save()
    ctx180.translate(640, 140)
    ctx180.rotate(Math.PI)
    ctx180.fillStyle = "#111111"
    ctx180.font = "22px Helvetica, Arial, sans-serif"
    ctx180.fillText("PNR: 19900101-2385", 24, 80)
    ctx180.restore()
    const rawJpeg180 = c180.toBuffer("image/jpeg", 85)
    const exif3 = Buffer.from([
      0xff, 0xe1, 0x00, 0x22, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00, 0x4d, 0x4d, 0x00, 0x2a, 0x00,
      0x00, 0x00, 0x08, 0x00, 0x01, 0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, 0x03,
      0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    ])
    const xmpPayload = Buffer.from(
      `http://ns.adobe.com/xap/1.0/\0<x:xmpmeta>Owner: 19900101-2385 ${"x".repeat(50_000)}</x:xmpmeta>`,
    )
    const xmpSeg = Buffer.alloc(4 + xmpPayload.length)
    xmpSeg[0] = 0xff
    xmpSeg[1] = 0xe1
    xmpSeg.writeUInt16BE(2 + xmpPayload.length, 2)
    xmpPayload.copy(xmpSeg, 4)
    const jpeg180 = new Uint8Array(
      Buffer.concat([rawJpeg180.subarray(0, 2), exif3, xmpSeg, rawJpeg180.subarray(2)]),
    )
    const j180Res = await redactFile(jpeg180, (t) => redact(t), {
      fileName: "phone180.jpg",
      ocrProvider: sharedOcr,
      verify: true,
    })
    expect(j180Res.verified).toBe(false)
    expect(j180Res.verification.state).toBe("unverified")
    expect(j180Res.totalRedactions).toBe(1)
    expect(j180Res.metadataCleared).toContain("JPEG:EXIF")
    expect(j180Res.metadataCleared).toContain("JPEG:XMP")
    expect(extractImageMetadata(j180Res.bytes)).toEqual({})

    // Disguised SVG / HTML must fail closed as binary
    const svgXss = new TextEncoder().encode(
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><text>19900101-2385</text></svg>',
    )
    expect(detectFileFormat(svgXss, "evil.png", "image/png").format).toBe("binary")

    // Rotated scanned PDFs (/Rotate 90, 180, 270)
    for (const rot of [90, 180, 270] as const) {
      const doc = await PDFDocument.create()
      const rc = createCanvas(800, 600)
      const rctx = rc.getContext("2d")
      rctx.fillStyle = "#ffffff"
      rctx.fillRect(0, 0, 800, 600)
      rctx.save()
      if (rot === 90) {
        rctx.translate(0, 600)
        rctx.rotate(-Math.PI / 2)
      } else if (rot === 180) {
        rctx.translate(800, 600)
        rctx.rotate(Math.PI)
      } else {
        rctx.translate(800, 0)
        rctx.rotate(Math.PI / 2)
      }
      rctx.fillStyle = "#111111"
      rctx.font = "28px Helvetica, Arial, sans-serif"
      rctx.fillText("PNR: 19900101-2385", 40, 120)
      rctx.fillText("Tel: 070-174 06 58", 40, 180)
      rctx.restore()
      const img = await doc.embedPng(rc.toBuffer("image/png"))
      const page = doc.addPage([595, 446])
      page.drawImage(img, { x: 0, y: 0, width: 595, height: 446 })
      page.setRotation(degrees(rot))
      const pdfBytes = new Uint8Array(await doc.save())
      const res = await redactFile(pdfBytes, (t) => redact(t), {
        fileName: `rot-${rot}.pdf`,
        ocrProvider: sharedOcr,
        ocrScannedPdfPages: true,
        verify: true,
      })
      expect(res.verified).toBe(false)
      expect(res.verification.state, `/Rotate ${rot} failed verify`).toBe("unverified")
      expect(res.totalRedactions, `/Rotate ${rot} missed PII`).toBe(2)
      const after = await extractFileText(res.bytes, {
        fileName: "out.pdf",
        ocrProvider: sharedOcr,
        ocrScannedPdfPages: true,
      })
      expect(after.text).not.toContain("19900101-2385")
      expect(after.text).not.toContain("070-174 06 58")
    }
  }, 60_000)

  it("handles tiled multi-strip scanned PDFs, hybrid vector+screenshot PDFs, scanned-PDF glitch offset remapping, and MIME-only disguised SVG", async () => {
    const card = createCanvas(700, 260)
    const cctx = card.getContext("2d")
    cctx.fillStyle = "#ffffff"
    cctx.fillRect(0, 0, 700, 260)
    cctx.fillStyle = "#111111"
    cctx.font = "22px Helvetica, Arial, sans-serif"
    cctx.fillText("Personnummer: 19900101-2385", 32, 65)
    cctx.fillText("E-post: anna.testsson@example.com", 32, 120)
    cctx.fillText("Telefon: 070-174 06 58", 32, 175)
    const cardPng = new Uint8Array(card.toBuffer("image/png"))

    // 1. Tiled 6-strip scanned PDF (macOS Preview / HP scanner style) + small vector footer
    const fullScan = createCanvas(800, 600)
    const fsCtx = fullScan.getContext("2d")
    fsCtx.fillStyle = "#ffffff"
    fsCtx.fillRect(0, 0, 800, 600)
    fsCtx.fillStyle = "#111111"
    fsCtx.font = "22px Helvetica, Arial, sans-serif"
    fsCtx.fillText("Personnummer: 19900101-2385", 32, 140)
    fsCtx.fillText("E-post: anna.testsson@example.com", 32, 260)
    fsCtx.fillText("Telefon: 070-174 06 58", 32, 380)
    const tiledDoc = await PDFDocument.create()
    const tiledPage = tiledDoc.addPage([595, 842])
    const helv = await tiledDoc.embedFont(StandardFonts.Helvetica)
    tiledPage.drawText("Sida 1 av 1 - Arkivkopia", { x: 40, y: 20, size: 10, font: helv })
    for (let i = 0; i < 6; i++) {
      const strip = createCanvas(800, 100)
      strip.getContext("2d").drawImage(fullScan, 0, i * 100, 800, 100, 0, 0, 800, 100)
      const emb = await tiledDoc.embedPng(strip.toBuffer("image/png"))
      tiledPage.drawImage(emb, { x: 30, y: 720 - i * 110, width: 535, height: 110 })
    }
    const tiledRes = await redactFile(new Uint8Array(await tiledDoc.save()), (t) => redact(t), {
      fileName: "tiled-scan.pdf",
      ocrProvider: sharedOcr,
      ocrScannedPdfPages: true,
      verify: true,
    })
    expect(tiledRes.verified).toBe(false)
    expect(tiledRes.verification.state).toBe("unverified")
    expect(tiledRes.ocrApplied).toBe(true)
    expect(tiledRes.totalRedactions).toBe(3)

    // 2. Hybrid PDF with >= 120 chars of vector text PLUS an embedded screenshot
    const hybridDoc = await PDFDocument.create()
    const hybridPage = hybridDoc.addPage([595, 842])
    const helv2 = await hybridDoc.embedFont(StandardFonts.Helvetica)
    hybridPage.drawText("Detta dokument innehaller en sammanfattning av arendet samt en bifogad", {
      x: 40,
      y: 800,
      size: 11,
      font: helv2,
    })
    hybridPage.drawText("skarmdump fran kundportalen som visar inkomna betalningsuppgifter 2026.", {
      x: 40,
      y: 782,
      size: 11,
      font: helv2,
    })
    hybridPage.drawText(
      "Granska underlaget nedan och aterkom med synpunkter senast fredag kl 15.",
      { x: 40, y: 764, size: 11, font: helv2 },
    )
    const embCard = await hybridDoc.embedPng(cardPng)
    hybridPage.drawImage(embCard, { x: 40, y: 420, width: 515, height: 192 })
    const hybridRes = await redactFile(new Uint8Array(await hybridDoc.save()), (t) => redact(t), {
      fileName: "hybrid-embedded-screenshot.pdf",
      ocrProvider: sharedOcr,
      ocrScannedPdfPages: true,
      verify: true,
    })
    expect(hybridRes.verified).toBe(false)
    expect(hybridRes.verification.state).toBe("unverified")
    expect(hybridRes.ocrApplied).toBe(true)
    expect(hybridRes.totalRedactions).toBe(3)

    // 3. Scanned PDF space-dropping email glitch before PNR must preserve exact PNR box alignment
    const glitchOcr: OcrProvider = {
      async recognize() {
        return {
          text: "anna.testsson & example.com 19900101-2385",
          words: [
            { text: "anna.testsson", bbox: { x0: 40, y0: 100, x1: 200, y1: 130 }, lineIndex: 0 },
            { text: "&", bbox: { x0: 205, y0: 100, x1: 225, y1: 130 }, lineIndex: 0 },
            { text: "example.com", bbox: { x0: 230, y0: 100, x1: 380, y1: 130 }, lineIndex: 0 },
            { text: "19900101-2385", bbox: { x0: 420, y0: 100, x1: 600, y1: 130 }, lineIndex: 0 },
          ],
        }
      },
    }
    const extImg = await extractFileText(cardPng, {
      fileName: "glitch.png",
      ocrProvider: glitchOcr,
    })
    expect(extImg.text).toBe("anna.testsson@example.com 19900101-2385")

    const glitchDoc = await PDFDocument.create()
    const gp = glitchDoc.addPage([595, 842])
    const gpImg = await glitchDoc.embedPng(cardPng)
    gp.drawImage(gpImg, { x: 20, y: 400, width: 550, height: 220 })
    const drawnBoxes: Array<{ x: number; w: number }> = []
    const spyCanvasProvider = {
      createCanvas(w: number, h: number) {
        const cv = createCanvas(w, h)
        const origGet = cv.getContext.bind(cv)
        cv.getContext = ((type: string) => {
          const ctx2 = origGet(type as "2d")
          const origFill = ctx2.fillRect.bind(ctx2)
          ctx2.fillRect = (x: number, y: number, rw: number, rh: number) => {
            if (ctx2.fillStyle === "#111111" || ctx2.fillStyle === "rgb(17, 17, 17)") {
              drawnBoxes.push({ x: Math.round(x), w: Math.round(rw) })
            }
            return origFill(x, y, rw, rh)
          }
          return ctx2
        }) as typeof cv.getContext
        return cv
      },
      toPngBytes(cv: unknown) {
        return new Uint8Array((cv as ReturnType<typeof createCanvas>).toBuffer("image/png"))
      },
    }
    await redactFile(new Uint8Array(await glitchDoc.save()), (t) => redact(t), {
      fileName: "glitch.pdf",
      ocrProvider: glitchOcr,
      canvasProvider: spyCanvasProvider,
      ocrScannedPdfPages: true,
      verify: false,
    })
    // PNR word (x0=420..600 in prepared space -> scaled x~262..375) must not shift left onto example.com
    const pnrBox = drawnBoxes.find((b) => b.x >= 255)
    expect(pnrBox).toBeDefined()
    expect((pnrBox?.x ?? 0) + (pnrBox?.w ?? 0)).toBeGreaterThanOrEqual(375)

    // 4. Disguised SVG with NO filename and image/png MIME must stay binary (never text)
    expect(
      detectFileFormat(
        new TextEncoder().encode("<svg><text>19900101-2385</text></svg>"),
        undefined,
        "image/png",
      ).format,
    ).toBe("binary")
  }, 60_000)

  it("reuses rendered scanned-PDF canvases once without double-upscaling or PNG re-encoding", async () => {
    const scanDoc = await PDFDocument.create()
    for (let p = 0; p < 2; p++) {
      const scanPng = makeCanvasBytes(640, 260, (ctx, w, h) => {
        ctx.fillStyle = "#ffffff"
        ctx.fillRect(0, 0, w, h)
        ctx.fillStyle = "#111111"
        ctx.font = "24px sans-serif"
        ctx.fillText(`Sida ${p + 1}: 19900101-2385`, 28, 120)
      })
      const img = await scanDoc.embedPng(scanPng)
      const pg = scanDoc.addPage([460, 200])
      pg.drawImage(img, { x: 0, y: 0, width: 460, height: 200 })
    }
    const pdfBytes = new Uint8Array(await scanDoc.save())

    let canvasAllocations = 0
    let pngEncodes = 0
    let jpegEncodes = 0
    const spyCanvasProvider = {
      createCanvas(w: number, h: number) {
        canvasAllocations += 1
        return createCanvas(w, h)
      },
      toPngBytes(cv: unknown) {
        pngEncodes += 1
        return new Uint8Array((cv as ReturnType<typeof createCanvas>).toBuffer("image/png"))
      },
      toJpegBytes(cv: unknown, q = 0.92) {
        jpegEncodes += 1
        return new Uint8Array(
          (cv as ReturnType<typeof createCanvas>).toBuffer("image/jpeg", Math.round(q * 100)),
        )
      },
    }

    const res = await redactFile(pdfBytes, (t) => redact(t), {
      fileName: "reuse-2p.pdf",
      ocrProvider: sharedOcr,
      canvasProvider: spyCanvasProvider,
      ocrScannedPdfPages: true,
      verify: true,
    })

    expect(res.verified).toBe(false)
    expect(res.verification.state).toBe("unverified")
    expect(res.totalPages).toBe(2)
    expect(res.redactedPages).toEqual([1, 2])
    expect(res.counts.PERSONNUMMER).toBeGreaterThanOrEqual(2)
    // Exactly 1 canvas per scanned page (no second render canvas, no extra upscale canvas) and 0 PNG encodes
    expect(canvasAllocations).toBe(2)
    expect(pngEncodes).toBe(0)
    expect(jpegEncodes).toBe(2)
  }, 30_000)
})

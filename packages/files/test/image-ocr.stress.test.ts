import { redact } from "@maskera/core"
import { createCanvas } from "@napi-rs/canvas"
import { PDFDocument, rgb, StandardFonts } from "pdf-lib"
import { afterAll, describe, expect, it } from "vitest"
import {
  buildOcrTextAndWords,
  computePixelRedactionBoxes,
  createTesseractOcrProvider,
  extractFileText,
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

    expect(res.verified).toBe(true)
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
      expect(res.verified, `${tc.name} failed post-redaction verification`).toBe(true)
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
      expect(r?.verified).toBe(true)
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
    expect(recovered.verified).toBe(true)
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

    expect(res.verified).toBe(true)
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
})

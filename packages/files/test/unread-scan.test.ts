import { deflateSync } from "node:zlib"
import { redact } from "@maskera/core"
import {
  concatTransformationMatrix,
  drawObject,
  PDFDocument,
  PDFName,
  popGraphicsState,
  pushGraphicsState,
  StandardFonts,
} from "pdf-lib"
import { describe, expect, it, vi } from "vitest"
import { extractFileText, redactFile } from "../src/index"

const A4 = { width: 595, height: 842 }
/** A4 at 600 dpi, over the 16 megapixels Maskera lets pdf.js decode. */
const DPI_600 = { width: 4960, height: 7016 }
const DPI_300 = { width: 2480, height: 3508 }

interface ScanOptions {
  size?: { width: number; height: number }
  /** Text in the PDF's own text layer, drawn before the page image. */
  stamp?: string
  /** Puts the page image inside a form, as many scanner programs do. */
  inForm?: boolean
  mask?: boolean
}

async function scannedPdf(options: ScanOptions = {}): Promise<Uint8Array> {
  const { size = DPI_600, stamp, inForm, mask } = options
  const pdf = await PDFDocument.create()
  const page = pdf.addPage([A4.width, A4.height])
  if (stamp) {
    page.drawText(stamp, {
      x: 50,
      y: 800,
      size: 10,
      font: await pdf.embedFont(StandardFonts.Helvetica),
    })
  }
  const image = pdf.context.register(
    pdf.context.stream(deflateSync(new Uint8Array(Math.ceil(size.width / 8) * size.height)), {
      Type: "XObject",
      Subtype: "Image",
      Width: size.width,
      Height: size.height,
      BitsPerComponent: 1,
      Filter: "FlateDecode",
      ...(mask ? { ImageMask: true } : { ColorSpace: "DeviceGray" }),
    }),
  )
  const name = PDFName.of("Scan")
  if (inForm) {
    const form = pdf.context.stream("q 595 0 0 842 0 0 cm /Scan Do Q", {
      Type: "XObject",
      Subtype: "Form",
      BBox: [0, 0, A4.width, A4.height],
      Resources: { XObject: { Scan: image } },
    })
    page.node.setXObject(name, pdf.context.register(form))
    page.pushOperators(drawObject(name))
  } else {
    page.node.setXObject(name, image)
    page.pushOperators(
      pushGraphicsState(),
      concatTransformationMatrix(A4.width, 0, 0, A4.height, 0, 0),
      drawObject(name),
      popGraphicsState(),
    )
  }
  return new Uint8Array(await pdf.save())
}

const silentOcr = () => ({ recognize: vi.fn(async () => ({ text: "", words: [] })) })

describe("page images too large to decode", () => {
  it.each<[string, ScanOptions]>([
    ["A4 at 300 dpi", { size: DPI_300 }],
    ["A4 at 600 dpi", {}],
    ["A4 at 600 dpi with a stamp in the text layer", { stamp: "Inkom 2026-12-01" }],
    ["A4 at 600 dpi inside a form", { inForm: true }],
    ["A4 at 600 dpi as an image mask", { mask: true }],
  ])("flags %s as scanned when reading and redacting", async (_name, options) => {
    const input = await scannedPdf(options)
    const extracted = await extractFileText(input)
    expect(extracted.scannedPages).toEqual([1])
    expect(extracted.warnings).toEqual([expect.stringMatching(/1 appear to be scanned/)])
    const redacted = await redactFile(input, (text) => redact(text))
    expect(redacted.scannedPages).toEqual([1])
    expect(redacted.warnings).toEqual(expect.arrayContaining(extracted.warnings))
  })

  it("still sends a readable image to OCR when a damaged matrix follows it", async () => {
    const pdf = await PDFDocument.create()
    const page = pdf.addPage([A4.width, A4.height])
    const font = await pdf.embedFont(StandardFonts.Helvetica)
    const text = "Beslutet kan prövas igen. ".repeat(12)
    page.drawText(text, { x: 40, y: 780, size: 8, font, maxWidth: 500 })
    const image = pdf.context.stream(new Uint8Array(8), {
      Type: "XObject",
      Subtype: "Image",
      Width: 8,
      Height: 8,
      ColorSpace: "DeviceGray",
      BitsPerComponent: 1,
    })
    page.node.setXObject(PDFName.of("Scan"), pdf.context.register(image))
    const content = "q 400 0 0 250.5 50 50 cm /Scan Do Q q /a 0 0 1 0 0 cm /Scan Do Q"
    page.node.addContentStream(pdf.context.register(pdf.context.stream(content)))
    const ocrProvider = silentOcr()
    await extractFileText(new Uint8Array(await pdf.save()), { ocrProvider })
    expect(ocrProvider.recognize).toHaveBeenCalledTimes(1)
  })

  it("keeps the flag with OCR on, since the image never reaches OCR", async () => {
    const input = await scannedPdf({ stamp: "Inkom 2026-12-01" })
    const extracted = await extractFileText(input, { ocrProvider: silentOcr() })
    expect(extracted.scannedPages).toEqual([1])
    expect(extracted.warnings).toEqual([expect.stringMatching(/even with OCR/)])
  })
})

describe("pages that hold nothing unread", () => {
  it("leaves an empty page and a short text page unflagged", async () => {
    const pdf = await PDFDocument.create()
    pdf.addPage([A4.width, A4.height])
    const font = await pdf.embedFont(StandardFonts.Helvetica)
    pdf.addPage([A4.width, A4.height]).drawText("Underskrift", { x: 50, y: 700, size: 12, font })
    const input = new Uint8Array(await pdf.save())
    for (const options of [{}, { ocrProvider: silentOcr() }]) {
      const extracted = await extractFileText(input, options)
      expect(extracted).toMatchObject({ scannedPages: [], warnings: [] })
    }
  })
})

import { redact } from "@maskera/core"
import { PDFDocument } from "pdf-lib"
import { describe, expect, it, vi } from "vitest"
import { extractFileText, redactFile, verifyRedactedFile } from "../src/index"

async function booklet(count: number, width: number, height: number) {
  const doc = await PDFDocument.create()
  for (let i = 0; i < count; i++) {
    const page = doc.addPage([width, height])
    page.drawRectangle({ x: 2, y: 2, width: 10, height: 10 })
  }
  return doc.save()
}

describe("bounded PDF preview", () => {
  it("accepts a complete 250-page booklet and refuses a longer one before redaction", async () => {
    const pages = await extractFileText(await booklet(250, 96, 128))
    expect(pages.sections).toHaveLength(250)
    const input = await booklet(251, 96, 128)
    const callback = vi.fn(redact)
    await expect(extractFileText(input)).rejects.toThrow("page limit")
    await expect(redactFile(input, callback)).rejects.toThrow("page limit")
    expect(callback).not.toHaveBeenCalled()
    expect(await verifyRedactedFile(input, "pdf", ["unknown"])).toMatchObject({
      verified: false,
      verification: { state: "failed" },
    })
  })

  it.each([
    [1, 6200, 100],
    [1, 2010, 2010],
    [5, 2000, 2000],
  ])("preflights all %i pages of %i by %i points before rendering", async (count, w, h) => {
    const input = await booklet(count, w, h)
    const canvasProvider = {
      createCanvas: vi.fn(() => {
        throw new Error("unexpected allocation")
      }),
      toPngBytes: vi.fn(),
    }
    const ocrProvider = { recognize: vi.fn() }
    await expect(extractFileText(input, { canvasProvider, ocrProvider })).rejects.toThrow(
      "rendering limit",
    )
    await expect(
      redactFile(input, (s) => redact(s), {
        pdfStyle: { scale: 2 },
        burnAllPdfPages: true,
        canvasProvider,
      }),
    ).rejects.toThrow("rendering limit")
    expect(canvasProvider.createCanvas).not.toHaveBeenCalled()
    expect(ocrProvider.recognize).not.toHaveBeenCalled()
  })

  it("never silently substitutes a render scale or skips a page", async () => {
    const input = await booklet(1, 100, 100)
    for (const scale of [Number.NaN, Number.POSITIVE_INFINITY, -1, 0]) {
      await expect(redactFile(input, (s) => redact(s), { pdfStyle: { scale } })).rejects.toThrow(
        "scale",
      )
    }
    const result = await redactFile(input, (s) => redact(s), { burnAllPdfPages: true })
    expect(result.redactedPages).toEqual([1])
    expect(result.verified).toBe(false)
  })
})

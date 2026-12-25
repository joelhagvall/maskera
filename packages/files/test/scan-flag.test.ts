import { PDFDocument } from "pdf-lib"
import { describe, expect, it } from "vitest"
import { extractFileText, redactFile } from "../src/index"

/** One page with a drawing and no text, which counts as a scanned page. */
async function pageWithoutText(): Promise<Uint8Array> {
  const pdf = await PDFDocument.create()
  pdf.addPage([595, 842]).drawRectangle({ x: 50, y: 700, width: 400, height: 60 })
  return new Uint8Array(await pdf.save())
}

describe("leaveScannedPagesUnreported", () => {
  it("does not reach redactFile, which always reports scanned pages", async () => {
    const options = { fileName: "skannad.pdf", leaveScannedPagesUnreported: true }
    const redacted = await redactFile(
      await pageWithoutText(),
      (text) => ({ text, redactions: [], map: {}, restore: (s) => s }),
      // @ts-expect-error: the option is only for text lookup.
      options,
    )
    expect(redacted.scannedPages).toEqual([1])
  })

  it("does not type-check when it may be true and the caller expects scan fields", async () => {
    const options = { fileName: "skannad.pdf", leaveScannedPagesUnreported: true }
    // @ts-expect-error: a boolean must not select the result with `scannedPages`.
    const extracted = await extractFileText(await pageWithoutText(), options)
    expect(extracted).not.toHaveProperty("scannedPages")
  })
})

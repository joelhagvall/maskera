import { PDFDocument, StandardFonts } from "pdf-lib"
import { beforeAll, describe, expect, it } from "vitest"
import { extractFileText, redactFile } from "../src"

describe("aborting work on a PDF", () => {
  let bytes: Uint8Array
  beforeAll(async () => {
    const doc = await PDFDocument.create()
    const font = await doc.embedFont(StandardFonts.Helvetica)
    for (let i = 0; i < 40; i++) {
      const page = doc.addPage([595, 842])
      for (let y = 20; y < 820; y += 8) page.drawText("Beslut", { x: 40, y, size: 6, font })
    }
    bytes = new Uint8Array(await doc.save())
  })

  /** What the call ended with, or "hangs" when nothing came within two seconds. */
  async function outcome(work: Promise<unknown>): Promise<string> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<string>((resolve) => {
      timer = setTimeout(resolve, 2000, "hangs")
    })
    const settled = work.then(
      () => "done",
      (error: Error) => error.message,
    )
    return Promise.race([settled, late]).finally(() => clearTimeout(timer))
  }

  it("ends a read at once whenever the abort comes", { timeout: 60_000 }, async () => {
    const start = performance.now()
    await extractFileText(bytes)
    const full = performance.now() - start
    const outcomes: string[] = []
    for (let i = 0; i < 12; i++) {
      const controller = new AbortController()
      const read = outcome(extractFileText(bytes, { signal: controller.signal }))
      await new Promise((resolve) => setTimeout(resolve, (full * i) / 12))
      controller.abort(new Error("stopped"))
      outcomes.push(await read)
    }
    expect(outcomes).not.toContain("hangs")
    expect(outcomes[0]).toBe("stopped")
    expect(new Set([...outcomes, "done", "stopped"]).size).toBe(2)
  })

  it("ends a redaction that is aborted between reading and writing", async () => {
    const controller = new AbortController()
    const work = redactFile(
      bytes,
      async (text) => {
        controller.abort(new Error("stopped"))
        return { text, redactions: [], map: {} }
      },
      { signal: controller.signal },
    )
    expect(await outcome(work)).toBe("stopped")
  })
})

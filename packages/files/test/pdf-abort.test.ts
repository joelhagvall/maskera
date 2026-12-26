import { PDFDocument, StandardFonts } from "pdf-lib"
import { beforeAll, describe, expect, it } from "vitest"
import { extractFileText, redactFile, type TextRedactor } from "../src"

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
    await extractFileText(bytes) // Loads pdf.js, so the time below is that of a normal read.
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

  const everyPage: TextRedactor = async (text) => {
    const redactions = [...text.matchAll(/Beslut/g)].map(({ index }) => ({
      start: index,
      end: index + 6,
      label: "NAMN" as const,
      value: "Beslut",
      replacement: "[NAMN_1]",
    }))
    return {
      text: text.replaceAll("Beslut", "[NAMN_1]"),
      redactions,
      map: { "[NAMN_1]": "Beslut" },
    }
  }

  it("leaves no unhandled rejection when pages are being drawn", { timeout: 60_000 }, async () => {
    const unhandled: unknown[] = []
    const note = (reason: unknown) => unhandled.push(reason)
    process.on("unhandledRejection", note)
    try {
      const { createCanvas } = await import("@napi-rs/canvas")
      for (const failing of [2, 3]) {
        const controller = new AbortController()
        let drawn = 0
        const work = redactFile(bytes, everyPage, {
          signal: controller.signal,
          verify: false,
          pdfStyle: { scale: 0.5 },
          canvasProvider: {
            createCanvas: (width, height) => createCanvas(width, height),
            toPngBytes: async () => {
              drawn++
              if (drawn === failing) controller.abort(new Error("stopped"))
              await new Promise((resolve) => setTimeout(resolve, 50))
              throw new Error("page failed")
            },
          },
        })
        expect(["stopped", "page failed"]).toContain(await outcome(work))
        await new Promise((resolve) => setTimeout(resolve, 100))
        expect(drawn).toBeGreaterThan(1)
      }
    } finally {
      process.off("unhandledRejection", note)
    }
    expect(unhandled).toEqual([])
  })

  it("redacts with the options it was called with", { timeout: 60_000 }, async () => {
    const options = { burnAllPdfPages: true, verify: false, pdfStyle: { scale: 0.5 } }
    const result = await redactFile(
      bytes,
      async (text) => {
        options.burnAllPdfPages = false
        return { text, redactions: [], map: {} }
      },
      options,
    )
    expect(result.redactedPages).toHaveLength(40)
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

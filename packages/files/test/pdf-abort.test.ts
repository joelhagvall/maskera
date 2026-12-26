import { strToU8, zipSync } from "fflate"
import { PDFDocument, StandardFonts } from "pdf-lib"
import { beforeAll, describe, expect, it } from "vitest"
import { extractFileText, type RedactFileOptions, redactFile, type TextRedactor } from "../src"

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

  it("draws no page after an abort between reading and writing", async () => {
    const controller = new AbortController()
    const doc = await PDFDocument.create()
    for (let i = 0; i < 3; i++) doc.addPage([595, 842]).drawText("Beslut om bygglov")
    const { createCanvas } = await import("@napi-rs/canvas")
    let canvases = 0
    const work = redactFile(
      new Uint8Array(await doc.save()),
      async (text) => {
        controller.abort(new Error("stopped"))
        return { text, redactions: [], map: {} }
      },
      {
        signal: controller.signal,
        burnAllPdfPages: true,
        canvasProvider: {
          createCanvas: (width, height) => {
            canvases++
            return createCanvas(width, height)
          },
          toPngBytes: async (canvas) =>
            (canvas as { toBuffer(type: string): Buffer }).toBuffer("image/png"),
        },
      },
    )
    expect(await outcome(work)).toBe("stopped")
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(canvases).toBe(0)
  })

  it("uses options that the caller inherits, computes or hides", { timeout: 60_000 }, async () => {
    const own = { burnAllPdfPages: true, verify: false, pdfStyle: { scale: 0.2 } }
    class Computed {
      get burnAllPdfPages() {
        return true
      }
      get verify() {
        return false
      }
      get pdfStyle() {
        return own.pdfStyle
      }
    }
    const hidden = Object.defineProperties(
      {},
      Object.fromEntries(Object.entries(own).map(([key, value]) => [key, { value }])),
    )
    for (const options of [Object.create(own), new Computed(), hidden] as RedactFileOptions[]) {
      const result = await redactFile(
        bytes,
        async (text) => ({ text, redactions: [], map: {} }),
        options,
      )
      expect(result.redactedPages).toHaveLength(40)
    }
  })
})

describe("aborting and changing options for the other formats", () => {
  const files: Record<string, Uint8Array> = {
    text: strToU8("Anna Testsson"),
    docx: zipSync({
      "word/document.xml": strToU8(
        "<w:document><w:p><w:r><w:t>Anna Testsson</w:t></w:r></w:p></w:document>",
      ),
    }),
    xlsx: zipSync({
      "xl/workbook.xml": strToU8("<workbook/>"),
      "xl/sharedStrings.xml": strToU8("<sst><si><t>Anna Testsson</t></si></sst>"),
    }),
  }
  const word = { text: "Anna", confidence: 99, bbox: { x0: 10, y0: 10, x1: 60, y1: 30 } }
  const box = { x: 0.5, y: 0.5, width: 0.2, height: 0.2 }
  beforeAll(async () => {
    const { createCanvas } = await import("@napi-rs/canvas")
    files.image = new Uint8Array(createCanvas(200, 100).toBuffer("image/png"))
  })

  it("ends with the reason even when the abort comes in the first callback", async () => {
    for (const [format, input] of Object.entries(files)) {
      for (const verify of [true, false]) {
        const controller = new AbortController()
        const work = redactFile(
          input,
          async (text) => {
            controller.abort(new Error("stopped"))
            return { text, redactions: [], map: {} }
          },
          {
            signal: controller.signal,
            verify,
            ocrProvider: { recognize: async () => ({ text: "Anna", words: [word] }) },
          },
        )
        expect([format, await outcome(work)]).toEqual([format, "stopped"])
      }
    }
  })

  it("hands out no text after an abort during OCR", async () => {
    const controller = new AbortController()
    let calls = 0
    const work = redactFile(
      files.image as Uint8Array,
      async (text) => {
        calls++
        return { text, redactions: [], map: {} }
      },
      {
        signal: controller.signal,
        ocrProvider: {
          recognize: async () => {
            controller.abort(new Error("stopped"))
            return { text: "Anna", words: [word] }
          },
        },
      },
    )
    expect(await outcome(work)).toBe("stopped")
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(calls).toBe(0)
  })

  it("draws the boxes it was given, inherited or removed during the run", async () => {
    const boxes = [{ ...box }]
    const options: RedactFileOptions = Object.create({
      verify: false,
      manualRedactions: boxes,
      ocrProvider: {
        recognize: async () => {
          Object.assign(boxes[0] ?? {}, { width: 0 })
          boxes.length = 0
          return { text: "Anna", words: [word] }
        },
      },
    })
    const result = await redactFile(
      files.image as Uint8Array,
      async (text) => ({ text, redactions: [], map: {} }),
      options,
    )
    expect(result.redactionBoxes).toHaveLength(1)
    expect(result.redactionBoxes?.[0]).toMatchObject({ x: 0.5, y: 0.5, manual: true })
  })
})

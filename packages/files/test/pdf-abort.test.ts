import { strToU8, zipSync } from "fflate"
import { PDFDocument, StandardFonts } from "pdf-lib"
import { beforeAll, describe, expect, it } from "vitest"
import {
  extractFileText,
  type RedactFileOptions,
  redactFile,
  restoreFile,
  type TextRedactor,
} from "../src"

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

/** Counts the documents that pdf.js opened and that nobody closed, until `stop` is called. */
async function watchDocuments() {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs")
  const probe = pdfjs.getDocument({ data: new Uint8Array(1), verbosity: 0 })
  await probe.promise.catch(() => {})
  await probe.destroy()
  const type = Object.getPrototypeOf(probe)
  const opened = new Set<unknown>()
  const closed = new Set<unknown>()
  const { get } = Object.getOwnPropertyDescriptor(type, "promise") as { get(): unknown }
  const { destroy } = type
  Object.defineProperty(type, "promise", {
    configurable: true,
    get() {
      opened.add(this)
      return get.call(this)
    },
  })
  type.destroy = function (...args: unknown[]) {
    closed.add(this)
    return destroy.apply(this, args)
  }
  return {
    opened,
    left: () => [...opened].filter((task) => !closed.has(task)).length,
    stop() {
      Object.defineProperty(type, "promise", { configurable: true, get })
      type.destroy = destroy
    },
  }
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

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
      restore: (s: string) => s.replaceAll("[NAMN_1]", "Beslut"),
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
        await wait(100)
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
        return { text, redactions: [], map: {}, restore: (s: string) => s }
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
        return { text, redactions: [], map: {}, restore: (s: string) => s }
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
            (canvas as unknown as { toBuffer(type: string): Buffer }).toBuffer("image/png"),
        },
      },
    )
    expect(await outcome(work)).toBe("stopped")
    await wait(500)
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
        async (text) => ({ text, redactions: [], map: {}, restore: (s: string) => s }),
        options,
      )
      expect(result.redactedPages).toHaveLength(40)
    }
  })

  it("leaves no unhandled rejection wherever the abort lands", { timeout: 60_000 }, async () => {
    const unhandled: unknown[] = []
    const note = (reason: unknown) => unhandled.push(reason)
    process.on("unhandledRejection", note)
    const outcomes = new Set<string>()
    const documents = await watchDocuments()
    try {
      const small = await PDFDocument.create()
      for (let i = 0; i < 2; i++) small.addPage([200, 200]).drawText("Beslut")
      const input = new Uint8Array(await small.save())
      await extractFileText(input)
      const abortAfter = async (delay: () => Promise<void>) => {
        const controller = new AbortController()
        const read = outcome(extractFileText(input, { signal: controller.signal }))
        await delay()
        controller.abort(new Error("stopped"))
        outcomes.add(await read)
        await wait(3)
      }
      // Without a timer between them, since a timer passes the whole window at once.
      for (let ticks = 0; ticks < 300; ticks++) {
        await abortAfter(async () => {
          for (let i = 0; i < ticks; i++) await null
        })
      }
      // The late ones come after the end, so the aborts cover the whole read.
      for (const ms of [1, 2, 4, 8, 200]) await abortAfter(async () => void (await wait(ms)))
      await wait(100)
      expect(documents.opened.size).toBeGreaterThan(200)
      expect(documents.left()).toBe(0)
    } finally {
      documents.stop()
      process.off("unhandledRejection", note)
    }
    expect(unhandled).toEqual([])
    expect([...outcomes].sort()).toEqual(["done", "stopped"])
  })

  it("closes the file after an abort, also when a function never answers", async () => {
    const scan = await PDFDocument.create()
    for (let i = 0; i < 6; i++) {
      scan.addPage([200, 200]).drawRectangle({ x: 10, y: 10, width: 50, height: 50 })
    }
    const input = new Uint8Array(await scan.save())
    const never = () => new Promise<never>(() => {})
    const documents = await watchDocuments()
    try {
      for (const stuck of ["first scan", "last scan", "text"]) {
        const controller = new AbortController()
        let reached = 0
        const stop = () => {
          reached++
          setTimeout(() => controller.abort(new Error("stopped")), 20)
          return never()
        }
        let scans = 0
        const work = redactFile(input, stop, {
          signal: controller.signal,
          ocrProvider: {
            recognize: async () => {
              scans++
              if (stuck === "first scan" || (stuck === "last scan" && scans === 6)) return stop()
              return { text: "", words: [] }
            },
          },
        })
        expect([stuck, await outcome(work)]).toEqual([stuck, "stopped"])
        expect(reached).toBeGreaterThan(0)
        await wait(50)
        expect([stuck, documents.left()]).toEqual([stuck, 0])
      }
      expect(documents.opened.size).toBeGreaterThan(2)
    } finally {
      documents.stop()
    }
  })

  it("starts no new page after an abort while pages are burned", async () => {
    const controller = new AbortController()
    const { createCanvas } = await import("@napi-rs/canvas")
    let canvases = 0
    let atAbort = 0
    const documents = await watchDocuments()
    try {
      const work = redactFile(bytes, everyPage, {
        signal: controller.signal,
        pdfStyle: { scale: 0.5 },
        canvasProvider: {
          createCanvas: (width, height) => {
            canvases++
            return createCanvas(width, height)
          },
          toPngBytes: async (canvas) => {
            atAbort ||= canvases
            controller.abort(new Error("stopped"))
            return (canvas as unknown as { toBuffer(type: string): Buffer }).toBuffer("image/png")
          },
        },
      })
      expect(await outcome(work)).toBe("stopped")
      await wait(500)
      expect([canvases, documents.left()]).toEqual([atAbort, 0])
    } finally {
      documents.stop()
    }
  })

  it("burns with the style it was given, inherited or changed during the run", async () => {
    const pdfStyle = { fillColor: "#ff0000", showLabels: false, imageFormat: "png", scale: 1 }
    const doc = await PDFDocument.create()
    doc.addPage([200, 200]).drawText("Beslut", { x: 20, y: 100, size: 24 })
    const { createCanvas } = await import("@napi-rs/canvas")
    let red = 0
    await redactFile(
      new Uint8Array(await doc.save()),
      async (text) => {
        pdfStyle.fillColor = "transparent"
        return everyPage(text)
      },
      {
        verify: false,
        pdfStyle: Object.create(pdfStyle),
        canvasProvider: {
          createCanvas: (width, height) => createCanvas(width, height),
          toPngBytes: async (drawn) => {
            const canvas = drawn as ReturnType<typeof createCanvas>
            const { data } = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height)
            for (let i = 0; i < data.length; i += 4) {
              if (data[i] === 255 && data[i + 1] === 0 && data[i + 2] === 0) red++
            }
            return (canvas as unknown as { toBuffer(type: string): Buffer }).toBuffer("image/png")
          },
        },
      },
    )
    expect(red).toBeGreaterThan(500)
  })

  it("reads no scanned page after an abort while the page was prepared", async () => {
    const scan = await PDFDocument.create()
    scan.addPage([200, 200]).drawRectangle({ x: 10, y: 10, width: 50, height: 50 })
    const { createCanvas } = await import("@napi-rs/canvas")
    const controller = new AbortController()
    let prepared = 0
    let recognized = 0
    const work = redactFile(
      new Uint8Array(await scan.save()),
      async (text) => ({ text, redactions: [], map: {}, restore: (s: string) => s }),
      {
        signal: controller.signal,
        canvasProvider: {
          createCanvas: (width, height) => createCanvas(width, height),
          toPngBytes: async (canvas) => {
            prepared++
            controller.abort(new Error("stopped"))
            return (canvas as unknown as { toBuffer(type: string): Buffer }).toBuffer("image/png")
          },
        },
        ocrProvider: {
          recognize: async () => {
            recognized++
            return { text: "", words: [] }
          },
        },
      },
    )
    expect(await outcome(work)).toBe("stopped")
    await wait(300)
    expect([prepared, recognized]).toEqual([1, 0])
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
            return { text, redactions: [], map: {}, restore: (s: string) => s }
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

  it("starts nothing when the signal is already aborted", async () => {
    let calls = 0
    const signal = AbortSignal.abort(new Error("stopped"))
    for (const input of Object.values(files)) {
      const work = redactFile(
        input,
        async (text) => {
          calls++
          return { text, redactions: [], map: {}, restore: (s: string) => s }
        },
        { signal, ocrProvider: { recognize: async () => ({ text: "Anna", words: [word] }) } },
      )
      expect(await outcome(work)).toBe("stopped")
      expect(await outcome(extractFileText(input, { signal }))).toBe("stopped")
    }
    expect(calls).toBe(0)
  })

  it("hands out no text after an abort during OCR", async () => {
    const controller = new AbortController()
    let calls = 0
    const work = redactFile(
      files.image as Uint8Array,
      async (text) => {
        calls++
        return { text, redactions: [], map: {}, restore: (s: string) => s }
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
    await wait(100)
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
      async (text) => ({ text, redactions: [], map: {}, restore: (s: string) => s }),
      options,
    )
    expect(result.redactionBoxes).toHaveLength(1)
    expect(result.redactionBoxes?.[0]).toMatchObject({ x: 0.5, y: 0.5, manual: true })
  })

  it("covers recognized words where they were and with the style as given", async () => {
    const words = [{ ...word, bbox: { ...word.bbox } }]
    const precomputedOcr = { words, imageWidth: 200, imageHeight: 100 }
    const imageStyle = { fillColor: "#ff0000", showLabels: false }
    const work = redactFile(
      files.image as Uint8Array,
      async (text) => ({
        text: "[NAMN_1]",
        redactions: [
          { start: 0, end: 4, label: "NAMN", value: text.slice(0, 4), replacement: "[NAMN_1]" },
        ],
        map: {},
        restore: (s: string) => s,
      }),
      { verify: false, precomputedOcr, imageStyle: Object.create(imageStyle) },
    )
    Object.assign(words[0]?.bbox ?? {}, { x0: 150, x1: 160 })
    words.length = 0
    precomputedOcr.imageWidth = 2000
    precomputedOcr.imageHeight = 1000
    imageStyle.fillColor = "transparent"
    const result = await work
    expect(result.redactionBoxes).toHaveLength(1)
    const { createCanvas, loadImage } = await import("@napi-rs/canvas")
    const context = createCanvas(200, 100).getContext("2d")
    context.drawImage(await loadImage(Buffer.from(result.bytes)), 0, 0)
    expect([...context.getImageData(35, 20, 1, 1).data]).toEqual([255, 0, 0, 255])
  })

  it("runs OCR when the recognized words are switched off, and skips holes in them", async () => {
    const holes = Object.assign(new Array(2), { 1: word })
    for (const given of [false, 0, "", null, { words: holes, imageWidth: 200, imageHeight: 100 }]) {
      const result = await redactFile(
        files.image as Uint8Array,
        async (text) => ({ text, redactions: [], map: {}, restore: (s: string) => s }),
        {
          verify: false,
          precomputedOcr: given as RedactFileOptions["precomputedOcr"],
          ocrProvider: { recognize: async () => ({ text: "Anna", words: [word] }) },
        },
      )
      expect(result.extractedText).toBe("Anna")
    }
  })

  it("takes manual boxes from any list, skips empty ones and refuses what is not a list", async () => {
    const boxes = async (manualRedactions: unknown) => {
      const result = await redactFile(
        files.image as Uint8Array,
        async (text) => ({ text, redactions: [], map: {}, restore: (s: string) => s }),
        {
          verify: false,
          manualRedactions: manualRedactions as RedactFileOptions["manualRedactions"],
          ocrProvider: { recognize: async () => ({ text: "Anna", words: [word] }) },
        },
      )
      return result.redactionBoxes?.length
    }
    expect(await boxes([null, box])).toBe(1)
    expect(await boxes(new Set([box]))).toBe(1)
    expect(await boxes(false)).toBe(0)
    // One box instead of a list: ignoring it would leave the area uncovered without a word.
    for (const wrong of [box, {}, true, 1]) await expect(boxes(wrong)).rejects.toThrow(TypeError)
  })

  it("says what is missing or impossible in full", async () => {
    const image = files.image as Uint8Array
    const same = async (text: string) => text
    const need =
      "requires a local ocrProvider (pass `createTesseractOcrProvider()` or a custom OcrProvider)."
    expect(await outcome(extractFileText(image))).toBe(`Image OCR ${need}`)
    expect(
      await outcome(
        redactFile(image, async (text) => ({
          text,
          redactions: [],
          map: {},
          restore: (s: string) => s,
        })),
      ),
    ).toBe(`Image redaction ${need}`)
    expect(await outcome(restoreFile(image, same))).toBe(
      "Image redactions are irreversibly burned into pixels and cannot be restored in place.",
    )
    const doc = await PDFDocument.create()
    doc.addPage()
    expect(await outcome(restoreFile(new Uint8Array(await doc.save()), same))).toBe(
      "PDF redactions are irreversibly burned into page pixels and cannot be restored in place.",
    )
  })
})

// @vitest-environment jsdom
import { redact } from "@maskera/core"
import { act, fireEvent, render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import { DemoWorkspace } from "../src/components/DemoWorkspace"
import { InputCard } from "../src/components/InputCard"
import { OutputCard } from "../src/components/OutputCard"
import * as fileRedaction from "../src/fileRedaction"
import {
  buildRedactedBrowserFile,
  computeImagePreviewBoxes,
  type LoadedDemoFile,
} from "../src/fileRedaction"

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i]
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

function buildStoredZip(files: Record<string, string>): Uint8Array {
  const enc = new TextEncoder()
  const localParts: Uint8Array[] = []
  const centralParts: Uint8Array[] = []
  let offset = 0

  for (const [name, content] of Object.entries(files)) {
    const nameBytes = enc.encode(name)
    const dataBytes = enc.encode(content)
    const crc = crc32(dataBytes)

    const local = new Uint8Array(30 + nameBytes.length + dataBytes.length)
    const lv = new DataView(local.buffer)
    lv.setUint32(0, 0x04034b50, true)
    lv.setUint16(4, 20, true)
    lv.setUint32(14, crc, true)
    lv.setUint32(18, dataBytes.length, true)
    lv.setUint32(22, dataBytes.length, true)
    lv.setUint16(26, nameBytes.length, true)
    local.set(nameBytes, 30)
    local.set(dataBytes, 30 + nameBytes.length)
    localParts.push(local)

    const central = new Uint8Array(46 + nameBytes.length)
    const cv = new DataView(central.buffer)
    cv.setUint32(0, 0x02014b50, true)
    cv.setUint16(4, 20, true)
    cv.setUint16(6, 20, true)
    cv.setUint32(16, crc, true)
    cv.setUint32(20, dataBytes.length, true)
    cv.setUint32(24, dataBytes.length, true)
    cv.setUint16(28, nameBytes.length, true)
    cv.setUint32(42, offset, true)
    central.set(nameBytes, 46)
    centralParts.push(central)
    offset += local.length
  }

  const centralSize = centralParts.reduce((s, p) => s + p.length, 0)
  const eocd = new Uint8Array(22)
  const ev = new DataView(eocd.buffer)
  ev.setUint32(0, 0x06054b50, true)
  ev.setUint16(8, centralParts.length, true)
  ev.setUint16(10, centralParts.length, true)
  ev.setUint32(12, centralSize, true)
  ev.setUint32(16, offset, true)

  const out = new Uint8Array(offset + centralSize + eocd.length)
  let pos = 0
  for (const part of [...localParts, ...centralParts, eocd]) {
    out.set(part, pos)
    pos += part.length
  }
  return out
}

describe("demo file & PDF support", () => {
  it("computes normalized image preview boxes and supports manual paint-over controls", async () => {
    const loaded: LoadedDemoFile = {
      name: "crm.png",
      bytes: new Uint8Array([137, 80, 78, 71]),
      format: "image",
      mimeType: "image/png",
      text: "Pnr 19900101-2385",
      scannedPages: [],
      warnings: [],
      ocrApplied: true,
      imageWidth: 400,
      imageHeight: 200,
      ocrWords: [
        { text: "Pnr", bbox: { x0: 10, y0: 20, x1: 40, y1: 40 }, lineIndex: 0 },
        { text: "19900101-2385", bbox: { x0: 50, y0: 20, x1: 200, y1: 40 }, lineIndex: 0 },
      ],
    }
    const red = redact("Pnr 19900101-2385")
    const boxes = computeImagePreviewBoxes(loaded, red.redactions)
    expect(boxes.length).toBe(1)
    expect(boxes[0]?.x).toBeGreaterThanOrEqual(0)
    expect(boxes[0]?.x).toBeLessThan(1)
    expect(boxes[0]?.replacement).toBe("[PERSONNUMMER_1]")

    // Normalized OCR email glitch (dropped spaces) must still align subsequent preview boxes
    const glitchedLoaded: LoadedDemoFile = {
      ...loaded,
      text: "anna.testsson@example.com 19900101-2385",
      imageWidth: 640,
      imageHeight: 160,
      ocrWords: [
        { text: "anna.testsson", bbox: { x0: 20, y0: 40, x1: 180, y1: 65 }, lineIndex: 0 },
        { text: "&", bbox: { x0: 185, y0: 40, x1: 200, y1: 65 }, lineIndex: 0 },
        { text: "example.com", bbox: { x0: 205, y0: 40, x1: 340, y1: 65 }, lineIndex: 0 },
        { text: "19900101-2385", bbox: { x0: 400, y0: 40, x1: 580, y1: 65 }, lineIndex: 0 },
      ],
    }
    const glitchedRed = redact(glitchedLoaded.text)
    const glitchedBoxes = computeImagePreviewBoxes(glitchedLoaded, glitchedRed.redactions)
    const pnrPreview = glitchedBoxes.find((b) => b.label === "PERSONNUMMER")
    expect(pnrPreview).toBeDefined()
    expect((pnrPreview?.x ?? 0) * 640).toBeGreaterThanOrEqual(390)
    expect(((pnrPreview?.x ?? 0) + (pnrPreview?.width ?? 0)) * 640).toBeGreaterThanOrEqual(580)

    const onUndo = vi.fn()
    const onClear = vi.fn()
    render(
      <OutputCard
        result={red}
        analyzing={false}
        invalidPnrs={[]}
        showMap={false}
        onToggleMap={() => {}}
        onCoverage={() => {}}
        canDownloadFile={true}
        onDownloadFile={() => {}}
        imagePreview={{
          bytes: loaded.bytes,
          mimeType: loaded.mimeType,
          autoBoxes: boxes,
          manualBoxes: [{ x: 0.1, y: 0.2, width: 0.2, height: 0.15, label: "MANUELL" }],
          onAddManualBox: vi.fn(),
          onUndoManualBox: onUndo,
          onClearManualBoxes: onClear,
        }}
      />,
    )
    expect(
      await screen.findByLabelText(/Förhandsvisning av maskerad bild|Preview of masked image/i),
    ).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: /Ångra ruta|Undo box/i }))
    expect(onUndo).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole("button", { name: /Rensa manuella|Clear manual/i }))
    expect(onClear).toHaveBeenCalledTimes(1)
  })

  it("renders file picker, attached file banner, scanned warning, and download trigger", () => {
    const onSelectFile = vi.fn()
    const onClearFile = vi.fn()

    render(
      <InputCard
        text="Personnummer 19900101-2385"
        redactions={[]}
        onChange={() => {}}
        attachedFile={{ name: "avtal.pdf", format: "pdf", totalPages: 3, scannedPages: [2] }}
        onSelectFile={onSelectFile}
        onClearFile={onClearFile}
      />,
    )

    expect(screen.getByText("avtal.pdf")).toBeTruthy()
    expect(screen.getByText(/PDF · 3/)).toBeTruthy()
    expect(screen.getByRole("status").textContent).toContain("2")

    fireEvent.click(screen.getByRole("button", { name: /Ta bort fil|Remove file/i }))
    expect(onClearFile).toHaveBeenCalledTimes(1)

    const onDownloadFile = vi.fn()
    render(
      <OutputCard
        result={redact("Personnummer 19900101-2385")}
        analyzing={false}
        invalidPnrs={[]}
        showMap={false}
        onToggleMap={() => {}}
        onCoverage={() => {}}
        canDownloadFile={true}
        onDownloadFile={onDownloadFile}
      />,
    )

    fireEvent.click(
      screen.getByRole("button", { name: /Spara privat textutkast|Save private text draft/i }),
    )
    expect(onDownloadFile).toHaveBeenCalledTimes(1)
  })

  it.each([true, false])(
    "never offers a release receipt or quick copy for uploaded files (text: %s)",
    (text) => {
      const props = {
        result: redact("Example"),
        analyzing: false,
        invalidPnrs: [],
        showMap: false,
        onToggleMap: vi.fn(),
        onCoverage: vi.fn(),
      }
      const { rerender } = render(<OutputCard {...props} />)
      fireEvent.click(screen.getByRole("button", { name: /Visa intyg|Show proof/i }))
      expect(screen.getByText(/Redo att skicka|Ready to share/i)).toBeTruthy()
      rerender(<OutputCard {...props} canDownloadFile={text} previewOnly={!text} />)
      expect(screen.queryByText(/Redo att skicka|Ready to share/i)).toBeNull()
      expect(screen.queryByRole("button", { name: /intyg|proof|kopiera|copy/i })).toBeNull()
    },
  )

  it("disables masked file download while waiting for the local AI model to finish loading", () => {
    const onDownloadFile = vi.fn()
    render(
      <OutputCard
        result={redact("Personnummer 19900101-2385")}
        analyzing={false}
        invalidPnrs={[]}
        showMap={false}
        onToggleMap={() => {}}
        onCoverage={() => {}}
        canDownloadFile={true}
        waitingForModel={true}
        onDownloadFile={onDownloadFile}
      />,
    )

    const btn = screen.getByRole("button", {
      name: /Väntar på AI-modellen|Waiting for AI model/i,
    }) as HTMLButtonElement
    expect(btn.disabled).toBe(true)
    fireEvent.click(btn)
    expect(onDownloadFile).not.toHaveBeenCalled()
  })

  it("blocks masked file download fail-closed when the AI model fails to load", () => {
    const onDownloadFile = vi.fn()
    render(
      <OutputCard
        result={redact("Personnummer 19900101-2385")}
        analyzing={false}
        invalidPnrs={[]}
        showMap={false}
        onToggleMap={() => {}}
        onCoverage={() => {}}
        canDownloadFile={true}
        downloadBlocked={true}
        downloadError="AI-modellen kunde inte laddas. Ladda om modellen för att exportera filen säkert."
        onDownloadFile={onDownloadFile}
      />,
    )

    const btn = screen.getByRole("button", {
      name: /Spara privat textutkast|Save private text draft/i,
    }) as HTMLButtonElement
    expect(btn.disabled).toBe(true)
    expect(screen.getByRole("alert").textContent).toContain("AI-modellen kunde inte laddas")
    fireEvent.click(btn)
    expect(onDownloadFile).not.toHaveBeenCalled()
  })

  it("denies binary exports and reuses the matched result once for a private text draft", async () => {
    const docxBytes = buildStoredZip({
      "[Content_Types].xml":
        '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>',
      "word/document.xml":
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Kontakt: Anna Lindqvist</w:t></w:r></w:p></w:body></w:document>',
      "word/_rels/document.xml.rels":
        '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.com/users/Anna%20Lindqvist" TargetMode="External"/></Relationships>',
    })

    const loaded: LoadedDemoFile = {
      name: "kontakt.docx",
      bytes: docxBytes,
      format: "docx",
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      text: "Kontakt: Anna Lindqvist",
      scannedPages: [],
      warnings: [],
    }

    const hybridBody = {
      text: "Kontakt: [NAMN_1]",
      map: { "[NAMN_1]": "Anna Lindqvist" },
      redactions: [
        {
          label: "NAMN" as const,
          value: "Anna Lindqvist",
          replacement: "[NAMN_1]",
          start: 9,
          end: 23,
        },
      ],
      restore: (s: string) => s.replace("[NAMN_1]", "Anna Lindqvist"),
    }

    const redactWithModel = vi.fn(async () => hybridBody)
    await expect(buildRedactedBrowserFile(loaded, redactWithModel, hybridBody)).rejects.toThrow(
      "preview-only",
    )
    const plain: LoadedDemoFile = {
      ...loaded,
      format: "text",
      bytes: new TextEncoder().encode(loaded.text),
      name: "kontakt.txt",
      mimeType: "text/plain",
    }
    const out = await buildRedactedBrowserFile(plain, redactWithModel, hybridBody)
    expect(out.verified).toBe(false)
    expect(out.fileName).toBe("maskera.draft.txt")
    expect(out.blob.type).toContain("text/plain")
    expect(redactWithModel).not.toHaveBeenCalled()
    const outEdited = await buildRedactedBrowserFile(plain, redactWithModel, null)
    expect(outEdited.verified).toBe(false)
    expect(redactWithModel).toHaveBeenCalledTimes(1)
    expect(redactWithModel).toHaveBeenCalledWith(loaded.text)

    // 3. Model redactor error fails closed instead of silently degrading to rules-only.
    const failingModel = vi.fn(async () => {
      throw new Error("AI model is not ready")
    })
    await expect(buildRedactedBrowserFile(plain, failingModel, null)).rejects.toThrow(
      "AI model is not ready",
    )
  })

  it("ignores stale async file loads when the user switches scenario before extraction finishes", async () => {
    let resolveSlowFile: ((value: LoadedDemoFile) => void) | null = null
    const loadSpy = vi.spyOn(fileRedaction, "loadBrowserFile").mockImplementation(
      () =>
        new Promise<LoadedDemoFile>((resolve) => {
          resolveSlowFile = resolve
        }),
    )

    let unmount: (() => void) | undefined
    try {
      ;({ unmount } = render(
        <DemoWorkspace
          go={vi.fn()}
          goSection={vi.fn()}
          onCoverage={vi.fn()}
          requestedScenarioId={null}
          onRequestedScenarioConsumed={vi.fn()}
        />,
      ))

      const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement
      const slowPdf = new File(["%PDF-1.4"], "slow.pdf", { type: "application/pdf" })
      fireEvent.change(fileInput, { target: { files: [slowPdf] } })

      // User picks a scenario tab before slow.pdf finishes extracting.
      const tabs = screen.getAllByRole("button").filter((b) => b.className.includes("tab"))
      const targetTab = tabs[1]
      expect(targetTab).toBeTruthy()
      fireEvent.click(targetTab)

      // Now the slow file resolves late: it must NOT overwrite the selected scenario or re-attach slow.pdf.
      await act(async () => {
        resolveSlowFile?.({
          name: "slow.pdf",
          bytes: new Uint8Array([1, 2, 3]),
          format: "pdf",
          mimeType: "application/pdf",
          text: "Gammal PDF-text som inte får skriva över",
          totalPages: 2,
          scannedPages: [],
          warnings: [],
        })
        await Promise.resolve()
      })

      const textarea = document.querySelector('textarea[name="source-text"]') as HTMLTextAreaElement
      expect(textarea.value).not.toContain("Gammal PDF-text")
      expect(screen.queryByText("slow.pdf")).toBeNull()
    } finally {
      unmount?.()
      loadSpy.mockRestore()
    }
  })

  it("ignores stale screenshot OCR results across 5 rapid swaps and keeps only the latest screenshot", async () => {
    const resolvers: Array<(value: LoadedDemoFile) => void> = []
    const loadSpy = vi.spyOn(fileRedaction, "loadBrowserFile").mockImplementation(
      () =>
        new Promise<LoadedDemoFile>((resolve) => {
          resolvers.push(resolve)
        }),
    )

    let unmount: (() => void) | undefined
    try {
      ;({ unmount } = render(
        <DemoWorkspace
          go={vi.fn()}
          goSection={vi.fn()}
          onCoverage={vi.fn()}
          requestedScenarioId={null}
          onRequestedScenarioConsumed={vi.fn()}
        />,
      ))

      const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement
      for (let i = 1; i <= 5; i++) {
        const f = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], `shot-${i}.png`, {
          type: "image/png",
        })
        fireEvent.change(fileInput, { target: { files: [f] } })
      }
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(resolvers).toHaveLength(5)

      // Resolve #5 first, then #1..#4 out of order: #5 must win and never be overwritten.
      await act(async () => {
        resolvers[4]?.({
          name: "shot-5.png",
          bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
          format: "image",
          mimeType: "image/png",
          text: "Senaste bilden 19900101-2385",
          scannedPages: [],
          warnings: [],
          ocrApplied: true,
          imageWidth: 400,
          imageHeight: 200,
          ocrWords: [],
        })
        await Promise.resolve()
      })

      for (let i = 0; i < 4; i++) {
        await act(async () => {
          resolvers[i]?.({
            name: `shot-${i + 1}.png`,
            bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
            format: "image",
            mimeType: "image/png",
            text: `Gammal bild ${i + 1}`,
            scannedPages: [],
            warnings: [],
            ocrApplied: true,
            imageWidth: 400,
            imageHeight: 200,
            ocrWords: [],
          })
          await Promise.resolve()
        })
      }

      const textarea = document.querySelector('textarea[name="source-text"]') as HTMLTextAreaElement
      expect(textarea.value).toBe("Senaste bilden 19900101-2385")
      expect(screen.getByText("shot-5.png")).toBeTruthy()
      expect(screen.queryByText("shot-1.png")).toBeNull()
    } finally {
      unmount?.()
      loadSpy.mockRestore()
    }
  })

  it("clears text-tab selection and answers with the generic reply when a visitor uploads a file", async () => {
    const loadSpy = vi.spyOn(fileRedaction, "loadBrowserFile").mockImplementation(async (file) => ({
      name: file.name,
      bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
      format: "image",
      mimeType: file.type,
      text: "Ring 070-174 06 05 om 19900101-2385",
      scannedPages: [],
      warnings: [],
      ocrApplied: true,
      imageWidth: 400,
      imageHeight: 200,
      ocrWords: [],
    }))

    let unmount: (() => void) | undefined
    try {
      ;({ unmount } = render(
        <DemoWorkspace
          go={vi.fn()}
          goSection={vi.fn()}
          onCoverage={vi.fn()}
          requestedScenarioId={null}
          onRequestedScenarioConsumed={vi.fn()}
        />,
      ))

      fireEvent.click(screen.getByRole("button", { name: /Visa intyg|Show proof/i }))
      expect(
        screen.getByText(/Endast regler \(AI-modell ej körd\)|Rules only \(AI model not run\)/i),
      ).toBeTruthy()
      const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement
      await act(async () => {
        fireEvent.change(fileInput, {
          target: { files: [new File(["x"], "egen.png", { type: "image/png" })] },
        })
        await Promise.resolve()
        await Promise.resolve()
      })

      expect(loadSpy.mock.calls[0]?.[0].name).toBe("egen.png")
      expect(screen.getByText("egen.png")).toBeTruthy()
      // A loaded file is neither an example text nor "Egen text": no tab stays pressed.
      const pressedTabs = [
        ...document.querySelectorAll('.controls .tabs button[aria-pressed="true"]'),
      ]
      expect(pressedTabs).toHaveLength(0)
      // The first scenario's canned reply ("Parkinsons ...") must not answer a file.
      expect(document.body.textContent).not.toContain("Parkinsons")
      let failLoad!: () => void
      loadSpy.mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            failLoad = () => reject(new Error("Cannot read replacement"))
          }),
      )
      await act(async () => {
        fireEvent.change(fileInput, { target: { files: [new File(["x"], "invalid.pdf")] } })
      })
      expect(screen.queryByText(/Redo att skicka|Ready to share/i)).toBeNull()
      await act(async () => failLoad())
      expect(screen.getByText("egen.png")).toBeTruthy()
      expect(screen.queryByText(/Redo att skicka|Ready to share/i)).toBeNull()
      expect(document.querySelector(".try-actions .copy")).toBeNull()
    } finally {
      unmount?.()
      loadSpy.mockRestore()
    }
  })

  it("handles 20 manual paint-over drags including reverse drags and ignores tiny clicks", async () => {
    const added: Array<{ x: number; y: number; width: number; height: number }> = []
    render(
      <OutputCard
        result={redact("19900101-2385")}
        analyzing={false}
        invalidPnrs={[]}
        showMap={false}
        onToggleMap={() => {}}
        onCoverage={() => {}}
        canDownloadFile={true}
        onDownloadFile={() => {}}
        imagePreview={{
          bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
          mimeType: "image/png",
          autoBoxes: [],
          manualBoxes: [],
          onAddManualBox: (b) => added.push(b),
          onUndoManualBox: vi.fn(),
          onClearManualBoxes: vi.fn(),
        }}
      />,
    )

    const canvas = (await screen.findByLabelText(
      /Förhandsvisning av maskerad bild|Preview of masked image/i,
    )) as HTMLCanvasElement
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      right: 400,
      bottom: 200,
      width: 400,
      height: 200,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })

    // 10 forward drags + 10 reverse drags = 20 valid boxes
    for (let i = 0; i < 20; i++) {
      const reverse = i % 2 === 1
      const xStart = reverse ? 200 : 40
      const xEnd = reverse ? 40 : 200
      const yStart = reverse ? 120 : 20
      const yEnd = reverse ? 20 : 120
      fireEvent.pointerDown(canvas, {
        button: 0,
        clientX: xStart,
        clientY: yStart,
        pointerId: i + 1,
      })
      fireEvent.pointerMove(canvas, { clientX: xEnd, clientY: yEnd, pointerId: i + 1 })
      fireEvent.pointerUp(canvas, { clientX: xEnd, clientY: yEnd, pointerId: i + 1 })
    }

    // Tiny zero-area click must be ignored
    fireEvent.pointerDown(canvas, { button: 0, clientX: 50, clientY: 50, pointerId: 99 })
    fireEvent.pointerUp(canvas, { clientX: 51, clientY: 51, pointerId: 99 })

    expect(added).toHaveLength(20)
    for (const box of added) {
      expect(box.x).toBeCloseTo(0.1, 3)
      expect(box.y).toBeCloseTo(0.1, 3)
      expect(box.width).toBeCloseTo(0.4, 3)
      expect(box.height).toBeCloseTo(0.5, 3)
    }
  })
})

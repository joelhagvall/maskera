// @vitest-environment jsdom
import { redact } from "@maskera/core"
import { fireEvent, render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import { InputCard } from "../src/components/InputCard"
import { OutputCard } from "../src/components/OutputCard"
import { buildMaskedFileName } from "../src/fileRedaction"

describe("demo file & PDF support", () => {
  it("builds deterministic .masked filenames for PDF, DOCX, XLSX and text", () => {
    expect(buildMaskedFileName("avtal.pdf", "pdf")).toBe("avtal.masked.pdf")
    expect(buildMaskedFileName("journal.docx", "docx")).toBe("journal.masked.docx")
    expect(buildMaskedFileName("kunder.xlsx", "xlsx")).toBe("kunder.masked.xlsx")
    expect(buildMaskedFileName("anteckning", "text")).toBe("anteckning.masked.txt")
  })

  it("renders file picker, attached file banner, scanned warning, and download trigger", () => {
    const onSelectFile = vi.fn()
    const onClearFile = vi.fn()

    render(
      <InputCard
        tagline="Test"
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
      screen.getByRole("button", { name: /Ladda ner maskerad fil|Download masked file/i }),
    )
    expect(onDownloadFile).toHaveBeenCalledTimes(1)
  })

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
      name: /Ladda ner maskerad fil|Download masked file/i,
    }) as HTMLButtonElement
    expect(btn.disabled).toBe(true)
    expect(screen.getByRole("alert").textContent).toContain("AI-modellen kunde inte laddas")
    fireEvent.click(btn)
    expect(onDownloadFile).not.toHaveBeenCalled()
  })
})

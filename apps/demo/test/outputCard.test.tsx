// @vitest-environment jsdom

import { redactFromDetections } from "@maskera/core"
import { cleanup, fireEvent, render } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { OutputCard } from "../src/components/OutputCard"
import copy from "../src/i18n"
import { applySurrogates } from "../src/privacyLab"

const empty = { text: "", redactions: [], map: {}, restore: (s: string) => s }

afterEach(cleanup)

describe("OutputCard coverage link", () => {
  it("links to the coverage section and navigates client-side", () => {
    const onCoverage = vi.fn()
    const { getByText } = render(
      <OutputCard
        result={empty}
        analyzing={false}
        invalidPnrs={[]}
        showMap={false}
        onToggleMap={vi.fn()}
        onCoverage={onCoverage}
      />,
    )
    const link = getByText(copy.outputCard.coverageLink) as HTMLAnchorElement
    expect(link.getAttribute("href")).toBe("/integritet#vad-maskeras")
    fireEvent.click(link)
    expect(onCoverage).toHaveBeenCalledTimes(1)
  })

  it("renders Fictional surrogates mode and zero-PII C-413/23 masking proof", () => {
    const raw = "Anna Lindholm bokade tid 2025-03-14 i Luleå."
    const redacted = redactFromDetections(raw, [
      { start: 0, end: 13, value: "Anna Lindholm", label: "NAMN" },
    ])
    const surrogate = applySurrogates(redacted, { seed: "card-test" })
    const { getByText, container } = render(
      <OutputCard
        result={redacted}
        analyzing={false}
        invalidPnrs={[]}
        showMap={false}
        onToggleMap={vi.fn()}
        onCoverage={vi.fn()}
        outputMode="surrogates"
        onChangeOutputMode={vi.fn()}
        surrogateResult={surrogate}
      />,
    )

    // Fictional mode replaces [NAMN_1] and never leaks the real name or raw date
    expect(container.textContent).not.toContain("Anna Lindholm")
    expect(container.textContent).not.toContain("2025-03-14")
    expect(container.textContent).toContain(surrogate.tokenToSurrogate["[NAMN_1]"] ?? "")

    // Masking proof toggles open and contains zero raw PII
    fireEvent.click(getByText(copy.outputCard.showReceipt))
    const receiptEl = container.querySelector("#c413-receipt")
    expect(receiptEl).not.toBeNull()
    expect(receiptEl?.textContent).toContain(copy.outputCard.receiptKeyValue)
    expect(receiptEl?.textContent).not.toContain("Anna Lindholm")
  })

  it("shows how much of a long text is analyzed and keeps the download blocked until it is done", () => {
    const card = (analyzing: boolean, analyzedPercent: number | null) => (
      <OutputCard
        result={empty}
        analyzing={analyzing}
        analyzedPercent={analyzedPercent}
        invalidPnrs={[]}
        showMap={false}
        onToggleMap={vi.fn()}
        onCoverage={vi.fn()}
        canDownloadFile
        onDownloadFile={vi.fn()}
      />
    )
    const { container, rerender } = render(card(true, null))
    const busy = () => container.querySelector(".try-busy")?.textContent?.trim()
    const download = () => container.querySelector<HTMLButtonElement>(".file-download-btn")
    expect(busy()).toBe(`· ${copy.outputCard.analyzing}`)

    rerender(card(true, 42))
    expect(busy()).toBe(`· ${copy.outputCard.analyzing} 42%`)
    expect(download()?.disabled).toBe(true)

    rerender(card(false, null))
    expect(busy()).toBeUndefined()
    expect(download()?.disabled).toBe(false)
  })

  it("does not copy a text the model is still analyzing", () => {
    const card = (analyzing: boolean) => (
      <OutputCard
        result={{ ...empty, text: "Anna ringde [TELEFON_1]" }}
        analyzing={analyzing}
        invalidPnrs={[]}
        showMap={false}
        onToggleMap={vi.fn()}
        onCoverage={vi.fn()}
      />
    )
    const { container, rerender } = render(card(true))
    const copyButton = () => container.querySelector<HTMLButtonElement>("button.copy")
    expect(copyButton()?.disabled).toBe(true)
    rerender(card(false))
    expect(copyButton()?.disabled).toBe(false)
  })

  it("shows honest rules-only, analyzing, and Web Crypto unavailable states in C-413 receipt", async () => {
    const { sha256HexLocal } = await import("../src/receiptCrypto")

    const { getByText, container, rerender } = render(
      <OutputCard
        result={{ ...empty, text: "Ring [TELEFON_1]" }}
        analyzing={true}
        modelUsed={false}
        invalidPnrs={[]}
        showMap={false}
        onToggleMap={vi.fn()}
        onCoverage={vi.fn()}
      />,
    )
    fireEvent.click(getByText(copy.outputCard.showReceipt))
    const receipt = () => container.querySelector("#c413-receipt")?.textContent ?? ""
    expect(receipt()).toContain(copy.outputCard.receiptStatusAnalyzing)
    expect(receipt()).not.toContain(copy.outputCard.receiptStatusOk)

    rerender(
      <OutputCard
        result={{ ...empty, text: "Ring [TELEFON_1]" }}
        analyzing={false}
        modelUsed={false}
        invalidPnrs={[]}
        showMap={false}
        onToggleMap={vi.fn()}
        onCoverage={vi.fn()}
      />,
    )
    expect(receipt()).toContain(copy.outputCard.receiptStatusRulesOnly)
    expect(receipt()).toContain(copy.outputCard.receiptModelNotUsed)

    // Without SubtleCrypto, sha256HexLocal returns null instead of a weak fallback hash.
    const origCrypto = globalThis.crypto
    Object.defineProperty(globalThis, "crypto", { value: {}, configurable: true })
    try {
      await expect(sha256HexLocal("Maskerad text")).resolves.toBeNull()
    } finally {
      Object.defineProperty(globalThis, "crypto", { value: origCrypto, configurable: true })
    }
  })
})

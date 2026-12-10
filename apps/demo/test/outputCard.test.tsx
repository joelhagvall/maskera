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
})

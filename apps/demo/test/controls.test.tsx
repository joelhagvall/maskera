// @vitest-environment jsdom
import { render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import { Controls } from "../src/components/Controls"

describe("Controls accessibility", () => {
  it("exposes the selected scenario", () => {
    render(
      <Controls
        activeId="hr"
        onPick={vi.fn()}
        status="idle"
        progress={0}
        analyzing={false}
        onRetryModel={vi.fn()}
      />,
    )

    expect(screen.getByRole("button", { name: /HR/ }).getAttribute("aria-pressed")).toBe("true")
    expect(screen.getByRole("button", { name: /Kundsupport/ }).getAttribute("aria-pressed")).toBe(
      "false",
    )
    expect(screen.getByRole("status").textContent).toContain("Startar AI-modellen")
    expect(screen.queryByText(/68 MB/)).toBeNull()
  })

  it("hides the 68 MB note once download finishes and model is initializing", () => {
    render(
      <Controls
        activeId="hr"
        onPick={vi.fn()}
        status="loading"
        progress={100}
        analyzing={false}
        onRetryModel={vi.fn()}
      />,
    )

    expect(screen.getByRole("progressbar", { name: /Laddar Maskeras AI-modell/ })).toBeTruthy()
    expect(screen.queryByText(/68 MB/)).toBeNull()
  })

  it("announces model progress with progressbar semantics", () => {
    render(
      <Controls
        activeId="hr"
        onPick={vi.fn()}
        status="loading"
        progress={42}
        analyzing={false}
        onRetryModel={vi.fn()}
      />,
    )

    const progress = screen.getByRole("progressbar", { name: /Laddar Maskeras AI-modell/ })
    expect(progress.getAttribute("aria-valuenow")).toBe("42")
    expect(progress.closest('[role="status"]')).not.toBeNull()
    expect(progress.closest(".model-status-group")?.textContent).toContain("sparas lokalt")
  })
})

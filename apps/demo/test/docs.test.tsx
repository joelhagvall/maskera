// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import contract from "../../../docs/product-contract.json"
import { DocsOverview, keepFlagsWhole } from "../src/components/Docs"
import { DOCTOR_COMMAND } from "../src/doctorSample"
import copy from "../src/i18n/sv.json"

afterEach(cleanup)

describe("Docs page", () => {
  it("renders unified docs with TOC anchors, verification box, and zero Gateway mentions", () => {
    const go = vi.fn()
    const { container } = render(<DocsOverview go={go} onCoverage={vi.fn()} />)
    const data = copy.docs.overview

    expect(screen.getByRole("heading", { level: 1, name: data.title })).toBeTruthy()
    expect(container.querySelector(".docs-verify")?.textContent).toContain(data.verifyTitle)

    for (const section of data.sections) {
      expect(container.querySelector(`#${section.id}`), section.id).toBeTruthy()
    }

    expect(container.querySelector('a[href="/setup-prompt.md"]')).toBeTruthy()
    expect(container.querySelector('a[href="/llms.txt"]')).toBeTruthy()
    expect(container.textContent?.toLowerCase()).not.toContain("gateway")
  })

  it("shows the architecture diagram and a real doctor run on the docs page", () => {
    const onCoverage = vi.fn()
    const { container } = render(<DocsOverview go={vi.fn()} onCoverage={onCoverage} />)

    const section = container.querySelector("section:has(#valj-lage)")
    expect(section?.querySelector("figure.layers-fig img")?.getAttribute("alt")).toBe(
      copy.developerApi.diagramAlt,
    )
    const verify = container.querySelector(".docs-verify")
    expect(verify?.textContent).toContain(DOCTOR_COMMAND)
    expect(verify?.textContent).toContain(`maskera-mcp doctor (OK, v${contract.packages.mcp}`)
    expect(verify?.textContent).toContain("(0 leaks, restored=ok)")
    expect(verify?.querySelector(".code-output")?.textContent?.split("\n")).toHaveLength(7)
  })

  it("keeps CLI flags and query parameters on one line", () => {
    const { container } = render(
      <p>{keepFlagsWhole("Kör med --no-raw-restore / ?no_raw_restore=1.")}</p>,
    )
    const whole = [...container.querySelectorAll(".no-break")].map((el) => el.textContent)
    expect(whole).toEqual(["--no-raw-restore", "?no_raw_restore=1"])
    expect(container.textContent).toBe("Kör med --no-raw-restore / ?no_raw_restore=1.")
  })

  it("labels every table cell with its column name for the stacked phone layout", () => {
    const { container } = render(<DocsOverview go={vi.fn()} onCoverage={vi.fn()} />)
    const tables = copy.docs.overview.sections.flatMap((s) =>
      "table" in s && s.table ? [s.table] : [],
    )
    const rendered = container.querySelectorAll(".data-table")
    expect(rendered.length).toBe(tables.length)
    rendered.forEach((table, i) => {
      for (const row of table.querySelectorAll("tbody tr")) {
        const labels = [...row.querySelectorAll("td")].map((td) => td.getAttribute("data-label"))
        expect(labels).toEqual(tables[i].headers)
      }
    })
  })

  it("lets keyboard users reach every code block, since long lines scroll sideways", () => {
    const { container } = render(<DocsOverview go={vi.fn()} onCoverage={vi.fn()} />)
    for (const pre of container.querySelectorAll("pre")) {
      expect(pre.getAttribute("tabindex")).toBe("0")
    }
  })

  it("shows the agent prompt copy button on /docs", () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    })

    render(<DocsOverview go={vi.fn()} onCoverage={vi.fn()} />)
    const button = screen.getByRole("button", { name: copy.agentSetup.copyPromptCta })
    fireEvent.click(button)
    expect(writeText).toHaveBeenLastCalledWith(copy.agentSetup.promptText)
  })

  it("links every printed URL and site path across the docs page", () => {
    const go = vi.fn()
    const { container } = render(<DocsOverview go={go} onCoverage={vi.fn()} />)

    const servicesLink = screen.getByRole("link", { name: "maskera.dev/tjanster" })
    expect(servicesLink.getAttribute("href")).toBe("/tjanster")
    fireEvent.click(servicesLink)
    expect(go).toHaveBeenCalledWith("services")

    for (const path of ["/docs.md", "/sakerhet.md", "/setup-prompt.md", "/llms.txt"]) {
      expect(container.querySelector(`section a[href="${path}"]`), path).toBeTruthy()
    }

    const accuracyLink = screen.getByRole("link", { name: "/traffsakerhet" })
    expect(accuracyLink.getAttribute("href")).toBe("/traffsakerhet")
    fireEvent.click(accuracyLink)
    expect(go).toHaveBeenCalledWith("accuracy")
  })

  it("shows concrete chat usage examples on /docs", () => {
    const { container } = render(<DocsOverview go={vi.fn()} onCoverage={vi.fn()} />)
    const section = container.querySelector("section:has(#exempel)")
    expect(section).toBeTruthy()
    expect(container.querySelector('.toc a[href="#exempel"]')).toBeTruthy()
    expect(section?.querySelectorAll("tbody tr")).toHaveLength(3)
    const text = section?.textContent ?? ""
    for (const token of [
      "maskera_read_file",
      "maskera_write_file",
      "maskera_search_files",
      "maskera_redact_file",
    ]) {
      expect(text, token).toContain(token)
    }
    const writeRow = section?.querySelectorAll("tbody tr")[0]?.textContent ?? ""
    expect(writeRow).toContain("maskera_write_file")
    expect(writeRow).toMatch(/\b(?:utkast|draft)\.md\b/)
    expect(writeRow).not.toMatch(/(?:spara|save)[^.]*\.(?:docx|pdf|xlsx)\b/i)
  })
})

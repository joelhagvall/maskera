// @vitest-environment jsdom
import { existsSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { fireEvent, render, screen, within } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import { Header } from "../src/components/Header"
import { AGENT_SCENE, CODE_SCENE } from "../src/heroScenes"
import copy from "../src/i18n/sv.json"

const stage = copy.header.stage

function renderHeader() {
  const goSection = vi.fn()
  const view = render(<Header go={vi.fn()} goSection={goSection} />)
  return { ...view, goSection }
}

describe("Header", () => {
  it("gives the extension and AI agents a call to action each", async () => {
    const { container } = renderHeader()

    expect(screen.getByRole("heading", { name: copy.header.title })).toBeTruthy()
    expect(screen.getByText(copy.header.browserEmphasis).tagName).toBe("STRONG")
    expect(container.querySelector(".lede-marker")?.textContent).toBe("[NAMN_1]")
    expect(container.querySelector(".lede")?.textContent).not.toContain("{marker}")
    const agents = screen.getByRole("link", { name: copy.extensionInstall.heroAgents })
    expect(agents.querySelectorAll(".agent-logo-badge")).toHaveLength(4)
    expect(agents.getAttribute("href")).toBe("/docs")
  })

  it("renders the hero heading text exactly once", () => {
    const { container } = renderHeader()
    // Crawlers read the h1's text content; responsive variants of the same
    // sentence used to triple it.
    expect(container.querySelector("h1")?.textContent).toBe(copy.header.title)
    expect(copy.header.titleMobile.split("\n").join(" ")).toBe(copy.header.title)
  })

  it("shows real responsive extension captures that ship with the site", () => {
    const { container } = renderHeader()
    const publicDir = join(dirname(fileURLToPath(import.meta.url)), "../public")
    for (const alt of [stage.browserAlt, copy.header.productPopupAlt]) {
      const image = within(container).getByAltText(alt)
      const src = (image.getAttribute("src") ?? "").split("?")[0]
      expect(existsSync(join(publicDir, src)), src).toBe(true)
      const srcset = image.getAttribute("srcset") ?? ""
      expect(srcset).toBeTruthy()
      for (const entry of srcset.split(",").map((part) => part.trim().split(/\s+/)[0])) {
        const clean = entry.split("?")[0]
        expect(existsSync(join(publicDir, clean)), clean).toBe(true)
      }
      expect(image.getAttribute("sizes")).toBeTruthy()
      expect(image.getAttribute("width")).toBeTruthy()
      expect(image.getAttribute("height")).toBeTruthy()
    }
    const popupSource = container.querySelector("picture.hero-popup-picture > source")
    expect(popupSource?.getAttribute("media")).toBe("(max-width: 720px)")
  })

  it("shows each surface's masked sentence in the agent and code scenes", () => {
    const { container } = renderHeader()
    const agentScene = container.querySelector('[data-stage="agent"]')
    expect(agentScene?.textContent).toContain(AGENT_SCENE.masked)
    // The agent scene names no single agent in its window, only in the note.
    expect(agentScene?.textContent).toContain(stage.agent.worksWith)
    expect(agentScene?.textContent).toContain(stage.agent.maskedCount.replace("{count}", "5"))

    const codeScene = container.querySelector('[data-stage="code"]')
    expect(codeScene?.textContent).toContain(CODE_SCENE.masked)
  })

  it("shows the agent run as calls to real @maskera/mcp tools", () => {
    const { container } = renderHeader()
    const agentScene = container.querySelector('[data-stage="agent"]')
    const calls = [...(agentScene?.querySelectorAll(".agent-call-name") ?? [])].map(
      (call) => call.textContent,
    )
    expect(calls).toEqual(["maskera_read_file", "maskera_write_file"])
    // A renamed or removed tool must fail here, not leave the hero showing a
    // call no agent can make.
    const server = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "../../../packages/mcp/src/server.ts"),
      "utf8",
    )
    for (const name of calls) expect(server).toContain(`name: "${name}"`)
  })

  it("switches between the three places on tab click", () => {
    const { container } = renderHeader()
    const active = () =>
      container.querySelector(".hero-stage-scene.is-active")?.getAttribute("data-stage")
    expect(active()).toBe("browser")

    const group = within(container).getByRole("group", { name: stage.label })
    fireEvent.click(within(group).getByRole("button", { name: stage.tabs.agent }))
    expect(active()).toBe("agent")
    // Only the shown scene is exposed to assistive tech and the tab order.
    const exposed = [...container.querySelectorAll(".hero-stage-scene:not([aria-hidden])")]
    expect(exposed.map((scene) => scene.getAttribute("data-stage"))).toEqual(["agent"])
    expect(container.querySelector('[data-stage="browser"]')?.hasAttribute("inert")).toBe(true)
  })

  it("prefetches the demo model on pointerEnter or focus on the hero try-now CTA", () => {
    const onPrefetchDemo = vi.fn()
    render(<Header go={vi.fn()} goSection={vi.fn()} onPrefetchDemo={onPrefetchDemo} />)
    const tryLinks = screen.getAllByRole("link", { name: copy.extensionInstall.heroTryNow })
    expect(tryLinks.length).toBeGreaterThan(0)

    fireEvent.pointerEnter(tryLinks[0])
    expect(onPrefetchDemo).toHaveBeenCalledTimes(1)

    fireEvent.focus(tryLinks[0])
    expect(onPrefetchDemo).toHaveBeenCalledTimes(2)
  })
})

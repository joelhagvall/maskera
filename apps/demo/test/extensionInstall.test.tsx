// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { EXTENSION_DOWNLOAD_URL } from "../src/extensionBrowsers"
import copy from "../src/i18n/sv.json"

const browsers = vi.hoisted(() => ({
  list: [] as { id: "chrome" | "edge" | "firefox" | "safari"; storeUrl: string | null }[],
}))

vi.mock("../src/extensionBrowsers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/extensionBrowsers")>()
  return {
    ...actual,
    get EXTENSION_BROWSERS() {
      return browsers.list
    },
  }
})

const { ExtensionHeroActions, ExtensionInstall } = await import(
  "../src/components/ExtensionInstall"
)

/** The prerendered hero button for one visitor kind (CSS shows only that one). */
function heroButton(container: HTMLElement, visitor: string): HTMLAnchorElement {
  const button = container.querySelector<HTMLAnchorElement>(
    `.hero-cta-primary[data-for="${visitor}"]`,
  )
  if (!button) throw new Error(`no hero button for ${visitor}`)
  return button
}

function allSoon() {
  browsers.list = [
    { id: "chrome", storeUrl: null },
    { id: "edge", storeUrl: null },
    { id: "firefox", storeUrl: null },
    { id: "safari", storeUrl: null },
  ]
}

function chromeLive() {
  allSoon()
  browsers.list[0] = { id: "chrome", storeUrl: "https://chromewebstore.google.com/detail/example" }
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe("ExtensionHeroActions", () => {
  it("prerenders one primary button per visitor kind, none tied to the user agent", () => {
    allSoon()
    const { container } = render(<ExtensionHeroActions go={vi.fn()} goSection={vi.fn()} />)
    const kinds = [...container.querySelectorAll(".hero-cta-primary")].map((a) =>
      a.getAttribute("data-for"),
    )
    expect(kinds).toEqual(["chrome", "edge", "firefox", "safari", "mobile"])
  })

  it("points every visitor at the local demo in the hero while no store listing is live", () => {
    allSoon()
    const go = vi.fn()
    const goSection = vi.fn()
    const { container } = render(<ExtensionHeroActions go={go} goSection={goSection} />)

    for (const visitor of ["chrome", "edge", "firefox", "safari", "mobile"]) {
      const button = heroButton(container, visitor)
      expect(button.textContent).toBe(copy.extensionInstall.heroTryNow)
      expect(button.getAttribute("href")).toBe("/#testa")
      expect(button.querySelector("svg")).toBeNull()
    }
    fireEvent.click(heroButton(container, "firefox"))
    expect(goSection).toHaveBeenLastCalledWith("demo", "testa")

    const agents = screen.getByRole("link", { name: copy.extensionInstall.heroAgents })
    expect(agents.querySelectorAll(".agent-logo-badge")).toHaveLength(4)
    expect(agents.getAttribute("href")).toBe("/docs")
    fireEvent.click(agents)
    expect(go).toHaveBeenLastCalledWith("docs")
  })

  it("jumps Firefox, Safari and phones to the local demo in the hero without a browser icon", () => {
    chromeLive()
    const goSection = vi.fn()
    const { container } = render(<ExtensionHeroActions go={vi.fn()} goSection={goSection} />)
    for (const visitor of ["firefox", "safari", "mobile"]) {
      const button = heroButton(container, visitor)
      expect(button.textContent).toBe(copy.extensionInstall.heroTryNow)
      expect(button.getAttribute("href")).toBe("/#testa")
      expect(button.getAttribute("target")).toBeNull()
      expect(button.querySelector("svg")).toBeNull()
    }
    fireEvent.click(heroButton(container, "mobile"))
    expect(goSection).toHaveBeenLastCalledWith("demo", "testa")
  })

  it("offers the Chrome Web Store to Chrome, and to Edge until Edge Add-ons is live", () => {
    chromeLive()
    const { container } = render(<ExtensionHeroActions go={vi.fn()} goSection={vi.fn()} />)

    const add = heroButton(container, "chrome")
    expect(add.textContent).toBe("Lägg till i Chrome, gratis")
    expect(add.getAttribute("href")).toBe("https://chromewebstore.google.com/detail/example")
    expect(add.getAttribute("target")).toBe("_blank")
    expect(add.querySelector("svg")).toBeTruthy()

    const edge = heroButton(container, "edge")
    expect(edge.textContent).toBe("Lägg till i Edge via Chrome Web Store")
    expect(edge.getAttribute("href")).toBe("https://chromewebstore.google.com/detail/example")
    expect(heroButton(container, "firefox").getAttribute("href")).toBe("/#testa")
  })

  it("links Firefox, Safari and phones to the products page in the closing section below the demo", () => {
    chromeLive()
    const go = vi.fn()
    const { container } = render(
      <ExtensionHeroActions go={go} goSection={vi.fn()} placement="closing" />,
    )

    for (const visitor of ["firefox", "safari", "mobile"]) {
      const button = heroButton(container, visitor)
      expect(button.textContent).toBe(copy.extensionInstall.closingProducts)
      expect(button.getAttribute("href")).toBe("/tjanster")
      expect(button.getAttribute("target")).toBeNull()
      expect(button.querySelector("svg")).toBeNull()
    }
    fireEvent.click(heroButton(container, "mobile"))
    expect(go).toHaveBeenLastCalledWith("services")
    expect(heroButton(container, "chrome").getAttribute("href")).toBe(
      "https://chromewebstore.google.com/detail/example",
    )
  })
})

describe("ExtensionInstall", () => {
  it("shows Snart rows and promotes the ZIP download to a primary CTA while no store is live", () => {
    allSoon()
    render(<ExtensionInstall />)

    const list = screen.getByRole("list", { name: copy.extensionInstall.listLabel })
    expect(within(list).getAllByText(copy.extensionInstall.soon)).toHaveLength(4)
    expect(within(list).queryAllByRole("link")).toHaveLength(0)
    const zipLink = screen.getByRole("link", { name: copy.extensionInstall.zipCta })
    expect(zipLink.getAttribute("href")).toBe(EXTENSION_DOWNLOAD_URL)
    expect(zipLink.className).toContain("ext-zip-cta")
    expect(screen.queryByRole("link", { name: /Testa Pro/ })).toBeNull()
  })

  it("links live stores and demotes the ZIP download to an inline fallback", () => {
    chromeLive()
    render(<ExtensionInstall />)

    const list = screen.getByRole("list", { name: copy.extensionInstall.listLabel })
    const [chrome, edge] = within(list).getAllByRole("link")
    expect(chrome.getAttribute("href")).toBe("https://chromewebstore.google.com/detail/example")
    // Edge installs from the Chrome Web Store until Edge Add-ons is live.
    expect(edge.getAttribute("href")).toBe("https://chromewebstore.google.com/detail/example")
    expect(edge.textContent).toContain("Chrome Web Store")
    expect(within(list).getAllByText(copy.extensionInstall.soon)).toHaveLength(2)
    const zipLink = screen.getByRole("link", { name: copy.extensionInstall.zipCta })
    expect(zipLink.className).not.toContain("ext-zip-cta")
  })
})

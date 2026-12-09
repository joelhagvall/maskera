// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { Footer } from "../src/components/Footer"
import { GITHUB } from "../src/constants"
import copy from "../src/i18n/sv.json"

afterEach(cleanup)

describe("Footer", () => {
  it("links the open-source label to the repository and core pages", () => {
    const go = vi.fn()
    render(<Footer go={go} />)

    const link = screen.getByRole("link", { name: copy.footer.openSource })
    expect(link.getAttribute("href")).toBe(GITHUB)
    expect(link.getAttribute("target")).toBe("_blank")
    expect(screen.getByRole("link", { name: copy.footer.portal }).getAttribute("href")).toContain(
      "https://app.maskera.dev/login",
    )
    expect(screen.getByRole("link", { name: copy.navigation.services }).getAttribute("href")).toBe(
      "/tjanster",
    )
    expect(screen.getByRole("link", { name: copy.navigation.docs }).getAttribute("href")).toBe(
      "/docs",
    )
  })

  it("links contact and DPO anchors on the security page", () => {
    const go = vi.fn()
    const goSection = vi.fn()
    const { container } = render(<Footer go={go} goSection={goSection} />)

    const contactLink = within(container).getByRole("link", { name: copy.security.contactTitle })
    expect(contactLink.getAttribute("href")).toBe("/sakerhet#kontakt")
    fireEvent.click(contactLink)
    expect(goSection).toHaveBeenCalledWith("security", "kontakt")

    const dpoLink = within(container).getByRole("link", { name: copy.security.dpoTitle })
    expect(dpoLink.getAttribute("href")).toBe("/sakerhet#dpo")
  })
})

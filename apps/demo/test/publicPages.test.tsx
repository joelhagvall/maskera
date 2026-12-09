// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { PrivacyPolicy } from "../src/components/PrivacyPolicy"
import { Security } from "../src/components/Security"
import copy from "../src/i18n/sv.json"

afterEach(cleanup)

describe("public trust pages", () => {
  it("publishes coverage, DPO brief, operator details and contact on the security page", () => {
    const { container } = render(<Security go={vi.fn()} />)

    expect(screen.getByRole("heading", { name: copy.security.title })).toBeTruthy()
    for (const item of copy.security.toc) {
      expect(document.querySelector(item.href), item.href).toBeTruthy()
    }
    const labels = [...container.querySelectorAll("article strong")].map((node) => node.textContent)
    for (const item of copy.security.contact) {
      expect(labels).toContain(`${item.title}:`)
    }
    const mail = container.querySelector('a[href="mailto:hej@maskera.dev"]')
    expect(mail).toBeTruthy()
    expect(container.textContent).toContain("559598-0110")
    expect((container.querySelector("article")?.textContent ?? "").length).toBeGreaterThan(500)
  })

  it("publishes the privacy policy on its own page", () => {
    const { container } = render(<PrivacyPolicy go={vi.fn()} />)

    expect(screen.getByRole("heading", { name: copy.privacy.title })).toBeTruthy()
    const labels = [...container.querySelectorAll("article strong")].map((node) => node.textContent)
    for (const item of copy.privacy.items) {
      expect(labels).toContain(`${item.title}:`)
    }
  })
})

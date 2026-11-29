import { describe, expect, it } from "vitest"
import {
  buildCarouselDocumentHtml,
  buildCarouselSlides,
  loadCarouselInputs,
} from "../scripts/linkedin-carousel.mjs"

describe("LinkedIn carousel builder", () => {
  it("builds 6 monochrome slides strictly from canonical repo metrics and verified examples", () => {
    const inputs = loadCarouselInputs()
    const slides = buildCarouselSlides(inputs)
    const html = buildCarouselDocumentHtml(slides)

    expect(slides).toHaveLength(6)
    expect(html).not.toContain("\u2014")
    expect(html).not.toMatch(/gateway/i)
    expect(html).not.toContain("999px")

    const maskeraNames = `${inputs.independent.summary.maskera.names.maskedPct.toFixed(1).replace(".", ",")} %`
    const presidioNames = `${inputs.independent.summary.presidio.names.maskedPct.toFixed(1).replace(".", ",")} %`
    expect(html).toContain(maskeraNames)
    expect(html).toContain(presidioNames)
    expect(html).toContain(String(inputs.contract.plans.team.priceSekMonthly))
    expect(html).toContain("maskera.dev/tjanster")
    expect(html).toContain("maskera.dev/sakerhet#dpo")
    expect(html).toContain("[NAMN_1]")
    expect(html).toContain("[PERSONNUMMER_1]")
  })
})

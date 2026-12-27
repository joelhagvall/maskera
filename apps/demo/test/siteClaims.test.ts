import { describe, expect, it } from "vitest"
import { codeExampleClaim, collectSiteClaims } from "../scripts/site-claims.mjs"
import * as scenes from "../src/heroScenes"
import * as i18n from "../src/i18n"

describe("site claims", () => {
  it("collects every masked example the site shows, for check:claims to run through the model", () => {
    const claims = collectSiteClaims({ scenes, i18n })
    const where = claims.map((claim: { where: string }) => claim.where)
    expect(where).toContain("heroScenes HERO_SCENE")
    expect(where).toContain("heroScenes AGENT_SCENE")
    expect(where).toContain("heroScenes CODE_SCENE")
    expect(where).toContain("heroScenes OG_SAMPLE")
    for (const { label, original } of scenes.COVERAGE_EXAMPLES) {
      const token = `[${label}_1]`
      expect(
        claims.some((claim) => {
          if (!claim.masked.includes(token)) return false
          if ("code" in claim && typeof claim.code === "string") {
            return label === "ARENDE" && claim.code.includes(original)
          }
          return scenes.restoreMap(claim.input, claim.masked)[token] === original
        }),
        label,
      ).toBe(true)
    }
    for (const locale of ["sv", "en"]) {
      expect(where).toContain(`${locale} developerApi.codeExample`)
      expect(where.some((w: string) => w.startsWith(`${locale} docs.sdk.`))).toBe(true)
      expect(
        where.filter((w: string) => w.startsWith(`${locale} accuracy.contextExamples`)),
      ).toHaveLength(i18n.copies[locale as "sv" | "en"].accuracy.contextExamples.length)
      expect(
        where.filter((w: string) => w.startsWith(`${locale} industries.sections`)),
      ).toHaveLength(i18n.copies[locale as "sv" | "en"].industries.sections.length)
    }
    for (const claim of claims) expect(claim.masked, claim.where).toMatch(/\[[A-ZÅÄÖ_]+_\d+\]/)
  })

  it("refuses a code example that calls redactWithNer without a // text: line", () => {
    expect(() => codeExampleClaim('redactWithNer("hej")')).toThrow("// text:")
  })

  it("runs a code example only up to the output it promises", () => {
    const claim = codeExampleClaim(
      'const { text } = await redactWithNer("Bo Ek")\n// text: "[NAMN_1]"\nawait fragaAI(text)',
    )
    expect(claim).toEqual({
      code: 'const { text } = await redactWithNer("Bo Ek")',
      masked: "[NAMN_1]",
    })
  })
})

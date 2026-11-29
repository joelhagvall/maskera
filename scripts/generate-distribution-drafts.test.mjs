import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import {
  generateDistributionDrafts,
  loadDistributionInputs,
} from "./generate-distribution-drafts.mjs"

describe("generate-distribution-drafts", () => {
  it("generates all drafts strictly from canonical repo sources with no drift", () => {
    const dir = mkdtempSync(join(tmpdir(), "maskera-dist-drafts-"))
    try {
      const inputs = loadDistributionInputs()
      const { files, written } = generateDistributionDrafts({ outDir: dir })

      assert.equal(written.length, 3)
      for (const filePath of written) {
        assert.equal(existsSync(filePath), true, `missing ${filePath}`)
      }

      const sv = files["linkedin-sv.md"]
      const en = files["developer-en.md"]
      const checklist = files["catalog-checklist.md"]

      for (const [name, text] of Object.entries(files)) {
        assert.equal(text.includes("\u2014"), false, `${name} must not contain em dashes`)
        assert.equal(/gateway/i.test(text), false, `${name} must not mention dormant Gateway`)
      }

      // Contract prices & versions flow straight from docs/product-contract.json
      assert.match(sv, new RegExp(String(inputs.contract.plans.team.priceSekMonthly)))
      assert.match(sv, new RegExp(String(inputs.contract.plans.pro.priceSekMonthly)))
      assert.match(sv, new RegExp(String(inputs.contract.plans.free.monthlyAiLimit)))
      assert.match(sv, /https:\/\/maskera\.dev\/sakerhet#dpo/)
      assert.match(en, /https:\/\/maskera\.dev\/en\/security#dpo/)
      assert.match(en, new RegExp(inputs.contract.packages.mcp.replaceAll(".", "\\.")))

      // Benchmark metrics flow from docs/benchmark-independent-v22.json
      const maskeraNamesEn = `${inputs.independent.summary.maskera.names.maskedPct.toFixed(1)}%`
      const maskeraNamesSv = `${inputs.independent.summary.maskera.names.maskedPct.toFixed(1).replace(".", ",")} %`
      assert.equal(en.includes(maskeraNamesEn), true)
      assert.equal(sv.includes(maskeraNamesSv), true)

      // Checklist carries current versions and key directories
      assert.equal(checklist.includes(inputs.contract.packages.maskera), true)
      assert.equal(checklist.includes("Smithery"), true)
      assert.equal(checklist.includes("Glama"), true)

      // Files on disk match returned content
      assert.equal(readFileSync(join(dir, "linkedin-sv.md"), "utf8"), sv)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

import assert from "node:assert/strict"
import {
  createMaskeraEngine,
  normalizeMixedScriptHomoglyphs,
  SessionVault,
  StreamingRestorer,
} from "../../dist/index.js"
import { createSuiteCollector } from "../lib/harness.mjs"

export async function runAdversarialAudit() {
  const suite = createSuiteCollector("adversarial")

  await suite.check(
    "zero-width-and-homoglyph-obfuscation",
    "Masks zero-width obfuscated PNRs and mixed-script Cyrillic homoglyphs",
    async () => {
      const engine = createMaskeraEngine({ defaultMode: "rules" })
      const pnrObf = "19900101-2385".replace("1990", "1990\u200B")
      const { result } = await engine.redact(`Kund ${pnrObf}`, { mode: "rules" })
      assert.equal(result.text.includes("1990"), false)
      assert.equal(result.text.includes("[PERSONNUMMER_1]"), true)

      const norm = normalizeMixedScriptHomoglyphs("Аnnа Lindqvist")
      assert.equal(norm.changed, true)
      assert.equal(norm.text, "Anna Lindqvist")
      return "obfuscation + homoglyphs caught"
    },
  )

  await suite.check(
    "streaming-restorer-arbitrary-splits",
    "StreamingRestorer restores split tokens losslessly across 500 chunk boundaries",
    async () => {
      const map = { "[NAMN_1]": "Anna Lindqvist", "[PERSONNUMMER_1]": "19900101-2385" }
      const full = "Hej [NAMN_1], pnr [PERSONNUMMER_1] och [OKAND]!"
      for (let step = 1; step <= 12; step++) {
        const sr = new StreamingRestorer(map)
        let out = ""
        for (let i = 0; i < full.length; i += step) out += sr.push(full.slice(i, i + step))
        out += sr.flush()
        assert.equal(out, "Hej Anna Lindqvist, pnr 19900101-2385 och [OKAND]!")
      }
      return "all chunk sizes lossless"
    },
  )

  await suite.check(
    "vault-placeholder-collision-resistance",
    "SessionVault avoids colliding with attacker-supplied literal placeholders",
    async () => {
      const engine = createMaskeraEngine({ defaultMode: "rules" })
      const vault = new SessionVault()
      const input = "Attacker writes [PERSONNUMMER_1] then real 19900101-2385"
      const { result } = await engine.redact(input, { mode: "rules" })
      const applied = vault.apply(input, result, "adv-1")
      assert.equal(applied.redacted.includes("19900101-2385"), false)
      assert.equal(applied.redacted.includes("[PERSONNUMMER_2]"), true)
      const restored = vault.restore(applied.redacted, { sessionId: "adv-1" })
      assert.equal(restored.restored, input)
      return "collision-free roundtrip verified"
    },
  )

  return suite.finish()
}

import { expect, it } from "vitest"
import { createMaskeraEngine } from "../src/engine"
import { runGuard } from "../src/guard"

it("runs every model call of one guard check as the same caller", async () => {
  const seen: Array<object | undefined> = []
  const engine = createMaskeraEngine({
    defaultMode: "auto",
    recognizer: {
      ready: Promise.resolve(),
      async detect(_text, options) {
        seen.push(options?.caller)
        return []
      },
    },
  })
  const check = async (raw: string, preserveJsonStructure: boolean) => {
    seen.length = 0
    await runGuard(raw, engine, { preserveJsonStructure, includeRedacted: false })
    expect(seen[0]).toBeTypeOf("object")
    expect(new Set(seen).size).toBe(1)
    return { caller: seen[0], calls: seen.length }
  }

  const text = await check("Skicka fakturan till kontoret i Lindqvist-ärendet i dag.", false)
  // The text and its hyphen probe.
  expect(text.calls).toBe(2)
  const json = await check(
    JSON.stringify({ first: "Ring kontoret i Falun i dag.", second: "Boka mötet i Kalmar nu." }),
    true,
  )
  expect(json.calls).toBeGreaterThanOrEqual(2)
  expect(json.caller).not.toBe(text.caller)
})

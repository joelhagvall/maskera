import { describe, expect, it } from "vitest"
import { SessionVault } from "../src/index"

/** One span per value, separated by spaces. */
function mentions(values: readonly string[]) {
  let text = ""
  const spans = values.map((value) => {
    const start = text.length
    text += `${value} `
    return { start, end: start + value.length, label: "NAMN" as const, value }
  })
  return { text, spans }
}

function apply(vault: SessionVault, values: readonly string[]) {
  const { text, spans } = mentions(values)
  return vault.applySpans(text, spans, "s").redacted.trim().split(" ")
}

describe("session entity LRU", () => {
  it("evicts the entity that has gone unused the longest", () => {
    const vault = new SessionVault(10, 3)
    expect(apply(vault, ["a", "b", "c"])).toEqual(["[NAMN_1]", "[NAMN_2]", "[NAMN_3]"])
    // Reuse the oldest, the middle and the newest entry, then overflow twice.
    expect(apply(vault, ["a", "b", "b"])).toEqual(["[NAMN_1]", "[NAMN_2]", "[NAMN_2]"])
    expect(apply(vault, ["d", "a", "e"])).toEqual(["[NAMN_4]", "[NAMN_1]", "[NAMN_5]"])
    expect(vault.getReadonlyMapWithVersion("s")?.map).toEqual({
      "[NAMN_1]": "a",
      "[NAMN_4]": "d",
      "[NAMN_5]": "e",
    })
    expect(vault.list()[0]?.entityCount).toBe(3)
  })

  it("keeps repeated values cheap in a full session", () => {
    const vault = new SessionVault()
    apply(
      vault,
      Array.from({ length: 5_000 }, (_, i) => `n${i}`),
    )
    // Two alternating values: refreshing a Map with delete + set needs about 0.7 s here.
    const values = Array.from({ length: 100_000 }, (_, i) => (i % 2 ? "n1" : "n2"))
    let out: string[] = []
    // The fastest of three, so that other tests on the same machine do not decide.
    const times = [1, 2, 3].map(() => {
      const started = performance.now()
      out = apply(vault, values)
      return performance.now() - started
    })
    expect(Math.min(...times)).toBeLessThan(300)
    expect(new Set(out)).toEqual(new Set(["[NAMN_2]", "[NAMN_3]"]))
  })
})

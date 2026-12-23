import { describe, expect, it } from "vitest"
import { SessionVault } from "../src/index"
import { LruMap, SpanLru } from "../src/lru"

/** Deterministic xorshift generator. */
function random(seed: number) {
  let state = seed
  return (bound: number) => {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    return (state >>> 0) % bound
  }
}

describe("LruMap", () => {
  it("matches a plain ordered-map model over seeded operations", () => {
    const next = random(20261223)
    const lru = new LruMap<number>()
    let model: Array<{ key: string; value: number; weight: number }> = []
    let hits = 0
    let removals = 0
    for (let step = 0; step < 20_000; step++) {
      const key = `k${next(12)}`
      const found = model.find((e) => e.key === key)
      const op = next(100)
      if (op < 45) {
        expect(lru.use(key)).toBe(found?.value)
        if (found) {
          hits += 1
          model = [...model.filter((e) => e !== found), found]
        }
      } else if (op < 85) {
        const entry = { key, value: step, weight: next(5) }
        lru.set(key, entry.value, entry.weight)
        model = [...model.filter((e) => e !== found), entry]
      } else if (op < 99) {
        const oldest = model.shift()
        if (oldest) removals += 1
        const removed = lru.removeOldest()
        expect(removed && { key: removed.key, value: removed.value }).toEqual(
          oldest ? { key: oldest.key, value: oldest.value } : null,
        )
      } else {
        lru.clear()
        model = []
      }
      expect(lru.size).toBe(model.length)
      expect(lru.weight).toBe(model.reduce((sum, e) => sum + e.weight, 0))
    }
    expect(hits).toBeGreaterThan(1_000)
    expect(removals).toBeGreaterThan(1_000)
  })
})

describe("SpanLru", () => {
  it("bounds both the number of entries and their spans", () => {
    const cache = new SpanLru<string>(3, 10)
    for (const key of ["a", "b", "c"]) cache.set(key, key, 1)
    expect(cache.get("a")).toBe("a")
    cache.set("d", "d", 1)
    expect(cache.get("b")).toBeUndefined()
    expect(cache.size).toBe(3)

    cache.set("e", "e", 8)
    expect(["a", "c", "d", "e"].filter((key) => cache.get(key))).toEqual(["a", "d", "e"])

    // One text above the span bound is still worth keeping: it is the most expensive to redo.
    cache.set("huge", "huge", 1_000)
    expect(cache.get("huge")).toBe("huge")
    expect(cache.size).toBe(1)
  })
})

describe("session LRU", () => {
  it("evicts the session that has gone unused the longest", () => {
    const vault = new SessionVault(2)
    const touch = (id: string) =>
      vault.applySpans("Anna", [{ start: 0, end: 4, label: "NAMN" }], id).redacted
    const ids = () =>
      vault
        .list()
        .map((s) => s.sessionId)
        .sort()
    touch("a")
    touch("b")
    touch("b")
    touch("a")
    touch("c")
    expect(ids()).toEqual(["a", "c"])
    // Clearing the newest session must not leave the next one stuck at the old end.
    vault.clear("c")
    touch("d")
    vault.clear("d")
    touch("a")
    touch("e")
    touch("a")
    touch("f")
    expect(ids()).toEqual(["a", "f"])
  })
})

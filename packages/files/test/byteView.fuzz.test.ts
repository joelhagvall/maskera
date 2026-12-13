import { describe, expect, it } from "vitest"
import { byteViewSize, snapshotFileBytes } from "../src/byteView"

function generator(seed: number) {
  let s = seed
  return (n: number) => {
    s ^= s << 13
    s ^= s >>> 17
    s ^= s << 5
    return (s >>> 0) % n
  }
}

describe("byteView fuzz properties", () => {
  it("isolates 1,024 arbitrary Uint8Array subviews from later caller mutations and shadowed getters", () => {
    const random = generator(0x4b1d9c21)
    for (let i = 0; i < 1024; i++) {
      const total = random(2048) + 1
      const backing = Uint8Array.from({ length: total }, () => random(256))
      const start = random(total)
      const end = start + random(total - start + 1)
      const view = backing.subarray(start, end)
      const expected = Uint8Array.from(view)

      expect(byteViewSize(view)).toBe(expected.byteLength)

      // Shadow own byteLength property to try to fool size checks
      Object.defineProperty(view, "byteLength", { value: 0, configurable: true })
      expect(byteViewSize(view)).toBe(expected.byteLength)

      if (expected.byteLength === 0) {
        expect(() => snapshotFileBytes(view, 64, "Input")).toThrow("Empty or invalid file.")
        continue
      }

      if (expected.byteLength > 1) {
        expect(() => snapshotFileBytes(view, expected.byteLength - 1, "Input")).toThrow(
          `max ${expected.byteLength - 1} bytes`,
        )
      } else {
        expect(() => snapshotFileBytes(view, 0, "Input")).toThrow("Invalid file size limit.")
      }

      const snap = snapshotFileBytes(view, expected.byteLength, "Input")
      expect(snap.byteLength).toBe(expected.byteLength)
      expect(snap.buffer).not.toBe(backing.buffer)

      // Mutating the original backing store must never affect the snapshot
      backing.fill(0xff)
      expect(Buffer.compare(snap, expected)).toBe(0)
    }
  })

  it("rejects SharedArrayBuffer views, non-Uint8Array values, invalid limits, and detached buffers", () => {
    const shared = new Uint8Array(new SharedArrayBuffer(32))
    expect(byteViewSize(shared)).toBe(0)
    expect(() => snapshotFileBytes(shared, 64)).toThrow("Empty or invalid file.")

    for (const bad of [
      null,
      undefined,
      "bytes",
      new ArrayBuffer(8),
      new Int8Array(8),
      new DataView(new ArrayBuffer(8)),
      [1, 2, 3],
    ]) {
      expect(byteViewSize(bad)).toBe(0)
      expect(() => snapshotFileBytes(bad as unknown as Uint8Array, 64)).toThrow(
        "Empty or invalid file.",
      )
    }

    for (const badLimit of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5]) {
      expect(() => snapshotFileBytes(new Uint8Array([1]), badLimit)).toThrow(
        "Invalid file size limit.",
      )
    }

    const ab = new ArrayBuffer(16)
    const view = new Uint8Array(ab)
    structuredClone(ab, { transfer: [ab] })
    expect(byteViewSize(view)).toBe(0)
    expect(() => snapshotFileBytes(view, 64)).toThrow("Empty or invalid file.")
  })
})

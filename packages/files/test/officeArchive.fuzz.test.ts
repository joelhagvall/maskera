import { crc32 as nativeChecksum } from "node:zlib"
import { strToU8, zipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { inspectArchive } from "../src/officeArchive"
import { crc32 } from "../src/zipChecksum"

function generator(seed: number) {
  let s = seed
  return (n: number) => {
    s ^= s << 13
    s ^= s >>> 17
    s ^= s << 5
    return (s >>> 0) % n
  }
}

describe("Office diagnostic package properties", () => {
  it("agrees with native zlib over 2,048 arbitrary byte subviews", () => {
    const random = generator(0x7759a430)
    for (let i = 0; i < 2048; i++) {
      const storage = Uint8Array.from({ length: random(4096) + 16 }, () => random(256))
      const part = storage.subarray(8, storage.length - 8)
      expect(crc32(part)).toBe(nativeChecksum(part))
    }
  })

  it("accepts independent stored and deflated entries and rejects single-bit contradictions", () => {
    const random = generator(0x3f258a23)
    for (let i = 0; i < 512; i++) {
      const path = i % 2 ? "word/document.xml" : "xl/workbook.xml"
      const raw = Uint8Array.from({ length: random(1024) + 1 }, () => random(256))
      const data = zipSync({ [path]: raw }, { level: i % 4 < 2 ? 0 : 6 })
      const read = inspectArchive(data)
      expect(read.format).toBe(i % 2 ? "docx" : "xlsx")
      expect(Buffer.compare(read.read()[path] ?? new Uint8Array(), raw)).toBe(0)
      const central = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(
        data.length - 6,
        true,
      )
      for (const index of [
        30 + random(path.length),
        14 + random(12),
        central + 16 + random(12),
        central + 42 + random(4),
        data.length - 6 + random(4),
      ]) {
        const bad = data.slice()
        bad[index] = (bad[index] ?? 0) ^ (1 << random(8))
        expect(() => inspectArchive(bad)).toThrow()
      }
      if (i % 4 < 2) {
        const idx = 30 + path.length + random(raw.length)
        data[idx] = (data[idx] ?? 0) ^ (1 << random(8))
        expect(() => inspectArchive(data).read()).toThrow()
      }
    }
  })

  it("takes a ZIP64 field in the local record only as 16 zero bytes, and reads the same content", () => {
    const random = generator(0x51c06e4d)
    let accepted = 0
    for (let i = 0; i < 1024; i++) {
      const path = "word/document.xml"
      const raw = Uint8Array.from({ length: random(512) + 1 }, () => random(256))
      const zip = zipSync({ [path]: raw }, { level: i % 2 ? 0 : 6 })
      const length = [16, 16, 0, 8, 24, 28, random(40)][random(7)] as number
      const field = new Uint8Array(4 + length)
      field[0] = 1
      field[2] = length
      if (length > 0 && random(3) === 0) field[4 + random(length)] = random(255) + 1
      const reserved = length === 16 && field.subarray(4).every((byte) => byte === 0)
      const at = 30 + path.length
      const out = new Uint8Array(zip.length + field.length)
      out.set(zip.subarray(0, at))
      out.set(field, at)
      out.set(zip.subarray(at), at + field.length)
      const view = new DataView(out.buffer)
      view.setUint16(28, field.length, true)
      view.setUint32(out.length - 6, view.getUint32(out.length - 6, true) + field.length, true)
      if (!reserved) {
        expect(() => inspectArchive(out)).toThrow()
        continue
      }
      accepted++
      expect(Buffer.compare(inspectArchive(out).read()[path] ?? new Uint8Array(), raw)).toBe(0)
      // Sizes that would make another reader use the field are still refused.
      const wide = out.slice()
      new DataView(wide.buffer).setUint32(18 + 4 * random(2), 0xffffffff, true)
      expect(() => inspectArchive(wide)).toThrow()
    }
    expect(accepted).toBeGreaterThan(100)
  })

  it("refuses part-name collisions, independent of order or the selected filter", () => {
    const random = generator(0x66198acb)
    const raw = strToU8("<root/>")
    for (let i = 0; i < 256; i++) {
      const name = `word/part${random(5000)}.xml`
      const alias = name.toUpperCase()
      const fields = i % 2 ? { [name]: raw, [alias]: raw } : { [alias]: raw, [name]: raw }
      expect(() => inspectArchive(zipSync(fields)).read((n) => n === name)).toThrow()
    }
  })
})

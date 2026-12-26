import { strToU8, zipSync } from "fflate"
import { describe, expect, it, vi } from "vitest"
import {
  detectFileFormat,
  detectFileFormatWithText,
  extractFileText,
  redactFile,
  restoreFile,
  verifyRedactedFile,
} from "../src/index"
import * as archive from "../src/officeArchive"
import { unzipSafely } from "../src/xml"

const main = "word/document.xml"
const text = "<w:document><w:p><w:r><w:t>Åtgärd</w:t></w:r></w:p></w:document>"
const payload = strToU8(text)
const one = (level: 0 | 6 = 0) => zipSync({ [main]: payload }, { level })
const view = (input: Uint8Array) => new DataView(input.buffer, input.byteOffset, input.length)
const directory = (input: Uint8Array) => view(input).getUint32(input.length - 6, true)
const mutate = (fn: (v: DataView, central: number, len: number) => void, level: 0 | 6 = 0) => {
  const input = one(level)
  fn(view(input), directory(input), input.length)
  return input
}
function streaming(signed: boolean) {
  const zip = one(6)
  const central = directory(zip)
  const width = signed ? 16 : 12
  const stream = new Uint8Array(zip.length + width)
  stream.set(zip.subarray(0, central))
  stream.set(zip.subarray(central), central + width)
  const v = view(stream)
  v.setUint16(6, 8, true)
  v.setUint16(central + width + 8, 8, true)
  v.setUint32(stream.length - 6, central + width, true)
  if (signed) v.setUint32(central, 0x08074b50, true)
  stream.set(zip.subarray(14, 26), central + width - 12)
  stream.fill(0, 14, 26)
  return stream
}

describe("diagnostic Office archive contract", () => {
  it("uses one validated index per input and a new one only for the output diagnostic", async () => {
    const index = vi.spyOn(archive, "inspectArchive")
    try {
      const passthrough = async (value: string) => ({
        text: value,
        redactions: [],
        map: {},
        counts: {},
        totalRedactions: 0,
      })
      const input = one(6)
      await extractFileText(input)
      expect(index).toHaveBeenCalledTimes(1)
      await restoreFile(input, async (value) => value)
      expect(index).toHaveBeenCalledTimes(2)
      await redactFile(input, passthrough, { verify: false })
      expect(index).toHaveBeenCalledTimes(3)
      await verifyRedactedFile(input, "docx", ["offentligt"])
      expect(index).toHaveBeenCalledTimes(4)
    } finally {
      index.mockRestore()
    }
  })

  it("reads stored, deflated and both ZIP32 descriptor encodings", async () => {
    for (const raw of [one(), one(6), streaming(false), streaming(true)]) {
      const padded = new Uint8Array(raw.length + 10)
      padded.set(raw, 6)
      const input = padded.subarray(6, 6 + raw.length)
      expect(unzipSafely(input)[main]).toEqual(payload)
      expect(Object.keys(detectFileFormatWithText(input))).toEqual(["detected"])
      expect((await extractFileText(input)).text).toContain("Åtgärd")
    }
    for (const signed of [true, false]) {
      const raw = streaming(signed)
      raw[directory(raw) - 1] = 1
      expect(() => unzipSafely(raw)).toThrow()
    }
  })

  it("reads a file with room reserved for ZIP64 sizes, and rejects any other ZIP64 field", async () => {
    // As written by some Office exporters: only in the local record, 16 zero bytes.
    const withExtra = (extra: number[], where: "local" | "central") => {
      const zip = one(6)
      const central = directory(zip)
      const at = where === "local" ? 30 + main.length : central + 46 + main.length
      const out = new Uint8Array(zip.length + extra.length)
      out.set(zip.subarray(0, at))
      out.set(extra, at)
      out.set(zip.subarray(at), at + extra.length)
      const v = view(out)
      if (where === "local") {
        v.setUint16(28, extra.length, true)
        v.setUint32(out.length - 6, central + extra.length, true)
      } else {
        v.setUint16(central + 30, extra.length, true)
        v.setUint32(out.length - 10, v.getUint32(out.length - 10, true) + extra.length, true)
      }
      return out
    }
    const zeros = (count: number) => new Array<number>(count).fill(0)
    const reserved = [1, 0, 16, 0, ...zeros(16)]
    const input = withExtra(reserved, "local")
    expect((await extractFileText(input)).text).toContain("Åtgärd")
    const restored = await restoreFile(input, async (value) => value)
    expect((await extractFileText(restored.bytes)).text).toContain("Åtgärd")

    expect(() => unzipSafely(withExtra([...reserved, ...reserved], "local"))).not.toThrow()
    const described = streaming(true)
    const withDescriptor = new Uint8Array(described.length + 20)
    const at = 30 + main.length
    withDescriptor.set(described.subarray(0, at))
    withDescriptor.set(reserved, at)
    withDescriptor.set(described.subarray(at), at + 20)
    view(withDescriptor).setUint16(28, 20, true)
    view(withDescriptor).setUint32(withDescriptor.length - 6, directory(described) + 20, true)
    expect(() => unzipSafely(withDescriptor)).toThrow()

    expect(() => unzipSafely(withExtra([9, 0, 1, 0, 0], "central"))).not.toThrow()
    expect(() => unzipSafely(withExtra(reserved, "central"))).toThrow()
    expect(() => unzipSafely(withExtra([1, 0, 16, 0, 5, ...zeros(15)], "local"))).toThrow()
    expect(() => unzipSafely(withExtra([1, 0, 8, 0, ...zeros(8)], "local"))).toThrow()
    expect(() => unzipSafely(withExtra([1, 0, 0, 0], "local"))).toThrow()
    expect(() => unzipSafely(withExtra([1, 0, 24, 0, ...zeros(24)], "local"))).toThrow()
    // Cut off: it says 16 bytes, but the record ends after 4.
    expect(() => unzipSafely(withExtra([1, 0, 16, 0, ...zeros(4)], "local"))).toThrow()
  })

  it("refuses a second document that other readers find through a ZIP comment", async () => {
    const hidden = one(6)
    const zip = one(6)
    const withComment = (comment: Uint8Array) => {
      const out = new Uint8Array(zip.length + comment.length)
      out.set(zip)
      out.set(comment, zip.length)
      view(out).setUint16(zip.length - 2, comment.length, true)
      return out
    }
    expect((await extractFileText(withComment(strToU8("Sparad av Testsson")))).text).toContain(
      "Åtgärd",
    )
    for (const wrong of [1, 7, 65535]) {
      const comment = hidden.slice()
      view(comment).setUint16(comment.length - 2, wrong, true)
      expect(() => unzipSafely(withComment(comment))).toThrow()
    }

    // The last central entry gets a comment that ends with a ZIP64 end record and its locator.
    const central = directory(zip)
    const footer = zip.length - 22
    const withEntryComment = (comment: Uint8Array) => {
      const out = new Uint8Array(zip.length + comment.length)
      out.set(zip.subarray(0, footer))
      out.set(comment, footer)
      out.set(zip.subarray(footer), footer + comment.length)
      view(out).setUint16(central + 32, comment.length, true)
      view(out).setUint32(out.length - 10, footer - central + comment.length, true)
      return out
    }
    const records = new Uint8Array(76)
    view(records).setUint32(0, 0x06064b50, true)
    expect(() => unzipSafely(withEntryComment(records))).not.toThrow()
    view(records).setUint32(56, 0x07064b50, true)
    expect(() => unzipSafely(withEntryComment(records))).toThrow()
  })

  it("calls an empty archive unsupported", async () => {
    await expect(extractFileText(zipSync({}))).rejects.toThrow("unsupported binary file")
  })

  it("reads an Office file that holds another Office file, stored as it is", async () => {
    const outer = zipSync({ [main]: payload, "word/embeddings/a.docx": one(6) }, { level: 0 })
    expect((await extractFileText(outer)).text).toContain("Åtgärd")
  })

  it("rejects aliases and mixed roots even when the offending entry would be filtered", async () => {
    for (const key of [
      "Word/Document.xml",
      "word/./document.xml",
      "word//document.xml",
      "word\\document.xml",
      "word/document.xml.",
      "word/%64ocument.xml",
      "word/\u200bdocument.xml",
      "word/ｄocument.xml",
      "xl/workbook.xml",
      "__proto__/part.xml",
    ]) {
      const raw = zipSync({ [main]: payload, [key]: strToU8("<root/>") })
      expect(() => unzipSafely(raw, () => false)).toThrow()
      expect(detectFileFormat(raw).format).toBe("binary")
      const callback = vi.fn()
      await expect(redactFile(raw, callback)).rejects.toThrow()
      expect(callback).not.toHaveBeenCalled()
    }
  })

  it("checks both indexes, flags, names, descriptor pointers, placement and total coverage", async () => {
    const malformed = [
      mutate((v) => v.setUint8(30, 0x78)),
      mutate((v) => v.setUint32(14, 0, true)),
      mutate((v) => v.setUint16(6, 1, true)),
      mutate((v, c) => {
        v.setUint16(6, 1, true)
        v.setUint16(c + 8, 1, true)
      }),
      mutate((v, c) => v.setUint32(c + 42, 1, true)),
      mutate((v, c) => v.setUint32(c + 24, 0, true)),
      mutate((v, c) => v.setUint16(c + 34, 1, true)),
      mutate((v, c) => v.setUint16(c + 28, 1025, true)),
      mutate((v, c) => v.setUint32(c, 0, true)),
      mutate((v, _c, n) => v.setUint32(n - 10, 0, true)),
      mutate((v, c) => {
        v.setUint32(18, 1, true)
        v.setUint32(c + 20, 1, true)
      }, 6),
      mutate((v, c) => {
        v.setUint32(22, 1, true)
        v.setUint32(c + 24, 1, true)
      }, 6),
      new Uint8Array([...one(), 0]),
    ]
    for (const raw of malformed) {
      expect(() => unzipSafely(raw)).toThrow()
      expect((await verifyRedactedFile(raw, "docx", ["Privat"])).verification.state).toBe("failed")
    }
  })

  it("denies mismatched checksums and unsupported XML encodings before text callbacks", async () => {
    const records = [
      mutate((v, c) => v.setUint8(c - 1, 31)),
      zipSync({ [main]: new Uint8Array([0xc3, 0x28]) }),
      zipSync({ [main]: strToU8(`<?xml version="1.0" encoding="UTF-16"?>${text}`) }),
      zipSync({ [main]: strToU8("<root>\0</root>") }),
    ]
    for (const input of records) {
      const callback = vi.fn()
      await expect(extractFileText(input)).rejects.toThrow()
      await expect(redactFile(input, callback)).rejects.toThrow()
      expect(callback).not.toHaveBeenCalled()
      expect((await verifyRedactedFile(input, "docx", ["Privat"])).verification.state).toBe(
        "failed",
      )
    }
  })
})

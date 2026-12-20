import { redact } from "@maskera/core"
import { zipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { localTextDraft, redactFile, restoreFile, verifyRedactedFile } from "../src/index"
import { inspectArchive } from "../src/officeArchive"
import { extractXmlTextContainers, zipFiles } from "../src/xml"
import { crc32, crc32Fallback } from "../src/zipChecksum"

const encode = (s: string) => new TextEncoder().encode(s)

describe("file diagnostics never authorize release", () => {
  it("reports disabled verification for text and containers", async () => {
    const res = await redactFile(encode("provet@example.org"), redact, { verify: false })
    expect(res.verified).toBe(false)
    expect(res.verification.reason).toBe("disabled")
    expect(() => localTextDraft(res)).toThrow()
    const doc = zipSync({
      "[Content_Types].xml": encode("<Types/>"),
      "word/document.xml": encode(
        "<w:document><w:body><w:p><w:r><w:t>prov@example.org</w:t></w:r></w:p></w:body></w:document>",
      ),
    })
    for (const verify of [true, false]) {
      const result = await redactFile(doc, redact, { verify, fileName: "test.docx" })
      expect(result.verified).toBe(false)
      expect(result.verification.reason).toBe(verify ? "known-values-only" : "disabled")
      expect(() => localTextDraft(result)).toThrow()
    }
  })

  it("distinguishes no targets, skipped values, repeats, and observable leaks", async () => {
    const data = encode("lokalt utkast")
    for (const targets of [[], [""], ["  "], ["xy"]]) {
      const result = await verifyRedactedFile(data, "text", targets)
      expect(result.verified).toBe(false)
      expect(result.verification).toMatchObject({ reason: "no-values", checkedValues: 0 })
    }
    const partial = await verifyRedactedFile(data, "text", ["provkod", "XY"])
    expect(partial.verified).toBe(false)
    expect(partial.verification).toMatchObject({
      reason: "partial",
      checkedValues: 1,
      excludedValues: 1,
    })
    const duplicate = await verifyRedactedFile(data, "text", ["provkod", "PROVKOD"])
    expect(duplicate.verified).toBe(false)
    expect(duplicate.verification).toMatchObject({
      reason: "known-values-only",
      checkedValues: 1,
      excludedValues: 0,
    })
    const leak = await verifyRedactedFile(data, "text", ["LOKALT", "XY"])
    expect(leak.verified).toBe(false)
    expect(leak.verification.reason).toBe("residual")
    expect(leak.leaks).toEqual(["LOKALT"])
  })

  it("never approves a surviving fragment or a missed value in a bounded set of redactions", async () => {
    const secret = "provsymbol"
    for (let n = 0; n <= secret.length; n++) {
      const bytes = encode(secret.slice(0, n) + " okänd")
      const result = await verifyRedactedFile(bytes, "text", [secret])
      expect(result.verified).toBe(false)
      expect(result.leaks.length).toBe(Number(n === secret.length))
    }
    const empty = await redactFile(encode("okänd"), redact)
    expect(empty.verified).toBe(false)
    expect(empty.verification.reason).toBe("no-values")
    expect(() => localTextDraft(empty)).toThrow()
  })

  it("binds the private draft to the checked text, including its warning", async () => {
    const source = encode("prov@example.org")
    const result = await redactFile(source, redact)
    const draft = localTextDraft(result)
    const text = new TextDecoder().decode(draft)
    expect(text).toContain("Unverified")
    expect(text).toContain("[EPOST_")
    expect(text).not.toContain("prov@example.org")
    result.bytes = source
    result.redactedText = "changed"
    draft.fill(0)
    expect(new TextDecoder().decode(localTextDraft(result))).toBe(text)
    expect(() => localTextDraft({ ...result })).toThrow()
    for (const value of ["xy", "Privat", "prov@example.org"]) {
      const blocked = await redactFile(source, (t) => {
        const out = redact(t)
        return { ...out, text: t, redactions: out.redactions.map((r) => ({ ...r, value })) }
      })
      expect(blocked.verified).toBe(false)
      expect(blocked.verification.reason).toBe(value === "xy" ? "no-values" : "residual")
      expect(() => localTextDraft(blocked)).toThrow()
    }
  })

  it("detects Latin-1, UTF-8, UTF-16BE, and whitespace-variant leaks in single-pass multi-secret image scans", async () => {
    const pngHeader = Uint8Array.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0,
      1, 0, 0, 0, 1, 8, 2, 0, 0, 0,
    ])
    const toLatin1 = (s: string) => Uint8Array.from(s, (ch) => ch.charCodeAt(0) & 0xff)
    const toUtf16Be = (s: string) => {
      const out = new Uint8Array(s.length * 2)
      for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i)
        out[i * 2] = c >> 8
        out[i * 2 + 1] = c & 0xff
      }
      return out
    }
    const parts = [
      pngHeader,
      toLatin1("noise "),
      toLatin1("A\u00a0PROVKOD"), // Latin-1 single-char prefix + NBSP + uppercase
      toLatin1(" middle "),
      encode("ÅSA\u2003ÖBERG"), // UTF-8 non-ASCII + EM SPACE
      toLatin1(" tail "),
      toUtf16Be("KLAS\nGÖRAN"), // UTF-16BE uppercase + newline
      toLatin1(" end"),
    ]
    const total = parts.reduce((n, p) => n + p.byteLength, 0)
    const blob = new Uint8Array(total)
    let off = 0
    for (const p of parts) {
      blob.set(p, off)
      off += p.byteLength
    }

    const secrets = [
      "Inte Läckande 1",
      "a provkod",
      "Inte Läckande 2",
      "åsa öberg",
      "Inte Läckande 3",
      "klas göran",
      "Inte Läckande 4",
      "Påhittsgatan 99",
    ]
    const res = await verifyRedactedFile(blob, "image", secrets)
    expect(res.verified).toBe(false)
    expect(res.verification.reason).toBe("residual")
    expect(res.leaks).toEqual(["a provkod", "åsa öberg", "klas göran"])

    const cleanRes = await verifyRedactedFile(blob, "image", [
      "Inte Läckande 1",
      "Inte Läckande 2",
      "Inte Läckande 3",
      "Inte Läckande 4",
      "Inte Läckande 5",
    ])
    expect(cleanRes.verification.reason).toBe("known-values-only")
    expect(cleanRes.leaks).toEqual([])
  })

  it("matches shared-prefix and overlapping dictionary-fail secrets across text and DOCX", async () => {
    const secrets = [
      ...Array.from({ length: 200 }, (_, i) => `19900101-${1000 + i}`),
      "åsa",
      "åsa öberg",
      "öberg",
      "provkod",
      "superprovkod123",
    ]
    // Verify boundary hits at start, middle (nested suffix), and exact end of text
    const leaked = encode("19900101-1000 vanlig text åsa öberg slut superprovkod123")
    const res = await verifyRedactedFile(leaked, "text", secrets)
    expect(res.verification.reason).toBe("residual")
    expect(res.leaks).toEqual([
      "19900101-1000",
      "åsa",
      "åsa öberg",
      "öberg",
      "provkod",
      "superprovkod123",
    ])

    const clean = encode("19900101-9999 vanlig text utan träff")
    const cleanRes = await verifyRedactedFile(clean, "text", secrets)
    expect(cleanRes.verification.reason).toBe("known-values-only")
    expect(cleanRes.leaks).toEqual([])

    const docx = zipFiles({
      "[Content_Types].xml": encode("<Types/>"),
      "word/document.xml": encode(
        "<w:document><w:body><w:p><w:r><w:t>19900101-1199</w:t></w:r><w:r><w:t> ok</w:t></w:r></w:p></w:body></w:document>",
      ),
    })
    const docRes = await verifyRedactedFile(docx, "docx", secrets)
    expect(docRes.verification.reason).toBe("residual")
    expect(docRes.leaks).toEqual(["19900101-1199"])
  })

  it("keeps native and slicing-by-4 CRC32 identical and round-trips ZIP32 through strict inspectArchive", () => {
    for (const len of [0, 1, 2, 3, 4, 5, 7, 8, 15, 16, 17, 1023, 1024, 4097]) {
      const buf = new Uint8Array(len)
      for (let i = 0; i < len; i++) buf[i] = (i * 131 + 17) & 0xff
      expect(crc32(buf)).toBe(crc32Fallback(buf))
    }

    const packed = zipFiles({
      "[Content_Types].xml": encode("<Types/>"),
      "word/document.xml": encode(
        `<w:document>${"<w:p><w:r><w:t>Hej</w:t></w:r></w:p>".repeat(50)}</w:document>`,
      ),
      "word/empty.xml": new Uint8Array(0),
      "word/tiny.xml": encode("<a/>"),
      "word/media/bild_åäö.png": new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]),
    })
    const inspected = inspectArchive(packed)
    expect(inspected.format).toBe("docx")
    const unpacked = inspected.read()
    expect(unpacked["word/empty.xml"]?.byteLength).toBe(0)
    expect(new TextDecoder().decode(unpacked["word/tiny.xml"])).toBe("<a/>")
    expect(unpacked["word/media/bild_åäö.png"]).toEqual(
      new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]),
    )
  })

  it("detects Latin-1, UTF-8, odd/even UTF-16BE, and trailing-â+NBSP raw-byte leaks in linear time", async () => {
    const pngSig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    const toUtf16Be = (s: string) => {
      const out = new Uint8Array(s.length * 2)
      for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i)
        out[i * 2] = c >> 8
        out[i * 2 + 1] = c & 0xff
      }
      return out
    }
    const parts = [
      pngSig,
      // Latin-1 with NBSP whitespace collapse + uppercase
      new Uint8Array([0x4b, 0x4c, 0x41, 0x53, 0xa0, 0x20, 0x47, 0xd6, 0x52, 0x41, 0x4e]), // "KLAS\xa0 GÖRAN"
      // UTF-8 multi-byte Swedish
      encode(" | Åsa\u00a0\tÖberg | "),
      // Trailing Latin-1 'â' (0xC2 = 'Â') immediately followed by 0xA0 (UTF-8 NBSP)
      new Uint8Array([0x61, 0x62, 0x63, 0xc2, 0xa0]),
      // Odd-aligned UTF-16BE (1-byte padding before UTF-16BE)
      new Uint8Array([0x7c]),
      toUtf16Be("Provkod 777"),
    ]
    const total = parts.reduce((n, p) => n + p.byteLength, 0)
    const blob = new Uint8Array(total)
    let off = 0
    for (const p of parts) {
      blob.set(p, off)
      off += p.byteLength
    }

    const secrets = [
      ...Array.from({ length: 250 }, (_, i) => `19900101-${1000 + i}`),
      "klas göran",
      "åsa öberg",
      "abcâ",
      "provkod 777",
    ]
    const res = await verifyRedactedFile(blob, "image", secrets)
    expect(res.verification.reason).toBe("residual")
    expect(res.leaks).toEqual(["klas göran", "åsa öberg", "abcâ", "provkod 777"])
  })

  it("handles streaming XML verify parity (entities, attributes, split tags, whitespace) and zero-copy repack", async () => {
    const media = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7, 6])
    const docXml =
      '<?xml version="1.0" encoding="UTF-8"?><w:document><w:body>' +
      "<w:p><w:r><w:t>Åsa </w:t></w:r><w:r><w:t>  Öberg &amp; </w:t></w:r><w:r><w:t>1985&#48;101-1234</w:t></w:r></w:p>" +
      '<w:hyperlink w:tooltip="attr-secret@example.com"/>' +
      "</w:body></w:document>"
    const docx = zipFiles({
      "[Content_Types].xml": encode("<Types/>"),
      "word/document.xml": encode(docXml),
      "word/media/pic.png": media,
    })

    const v = await verifyRedactedFile(docx, "docx", [
      "åsa öberg",
      "19850101-1234",
      "attr-secret@example.com",
      "absent-secret-value",
    ])
    expect(v.verification.reason).toBe("residual")
    expect(v.leaks).toEqual(["åsa öberg", "19850101-1234", "attr-secret@example.com"])

    const arch = inspectArchive(docx)
    const repacked = arch.repack({
      "word/document.xml": encode(
        "<w:document><w:body><w:p><w:r><w:t>Ok</w:t></w:r></w:p></w:body></w:document>",
      ),
    })
    const check = inspectArchive(repacked).read()
    expect(check["word/media/pic.png"]).toEqual(media)
    expect(new TextDecoder().decode(check["word/document.xml"])).toContain(">Ok<")
  })

  it("keeps XML extraction, unclosed XLSX tags, and large placeholder restoreFile strictly linear", async () => {
    const withComment =
      "<w:body><!-- <w:p><w:t>ignored</w:t></w:p> --><w:p><w:r><w:t>real</w:t></w:r></w:p></w:body>"
    const containers = extractXmlTextContainers(withComment, "w:p", ["w:t"])
    expect(containers.map((c) => c.text)).toEqual(["real"])

    const redosXlsx = zipFiles({
      "xl/workbook.xml": encode("<workbook/>"),
      "xl/worksheets/sheet1.xml": encode(
        `<worksheet><sheetData>${'<c r="A1">198501011234'.repeat(5000)}${"<f>SUM(A1)".repeat(5000)}</sheetData></worksheet>`,
      ),
    })
    const t0 = performance.now()
    await redactFile(redosXlsx, (s) => redact(s), { fileName: "redos.xlsx", verify: false })
    expect(performance.now() - t0).toBeLessThan(1500)

    const map: Record<string, string> = {}
    const lines: string[] = []
    for (let i = 1; i <= 2000; i++) {
      map[`[NAMN_${i}]`] = `Person ${i}`
      lines.push(`rad ${i}: [NAMN_${i}]`)
    }
    const t1 = performance.now()
    const restored = await restoreFile(
      encode(lines.join("\n")),
      (s) => s.replace(/\[NAMN_\d+\]/g, (m) => map[m] ?? m),
      { fileName: "many.txt" },
    )
    expect(performance.now() - t1).toBeLessThan(1000)
    expect(restored.restoredCount).toBe(2000)
  })
})

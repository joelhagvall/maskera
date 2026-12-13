import { redact } from "@maskera/core"
import { zipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { extractFileText, redactFile } from "../src/index"
import { ensurePromiseWithResolvers } from "../src/pdf"
import { unzipSafely } from "../src/xml"

const enc = new TextEncoder()
const TEST_PNR_INNER = "19900101-2385"
const TEST_PNR_OUTER = "19850601-2387"
const TEST_EMAIL = "anna.testsson@example.com"

describe("@maskera/files adversarial and fail-closed regressions", () => {
  it("redacts PII in BOTH nested DOCX textbox <w:p> AND trailing outer <w:p> runs without truncation", async () => {
    const docx = zipSync({
      "[Content_Types].xml": enc.encode(
        '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>',
      ),
      "word/document.xml": enc.encode(`<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape">
  <w:body>
    <w:p>
      <w:r><w:t>Före textruta </w:t></w:r>
      <w:r><w:t/></w:r>
      <w:r>
        <wps:txbx>
          <w:txbxContent>
            <w:p><w:r><w:t>Inuti textruta: ${TEST_PNR_INNER}</w:t></w:r></w:p>
          </w:txbxContent>
        </wps:txbx>
      </w:r>
      <w:r><w:t> Efter textruta: ${TEST_PNR_OUTER} och ${TEST_EMAIL}</w:t></w:r>
    </w:p>
  </w:body>
</w:document>`),
    })

    const res = await redactFile(docx, async (text) => redact(text), {
      fileName: "nested-textbox.docx",
      verify: true,
    })

    expect(res.verified).toBe(false)
    expect(res.verification.state).toBe("unverified")
    expect(res.totalRedactions).toBe(3)

    const extracted = await extractFileText(res.bytes, { fileName: "nested-textbox.docx" })
    expect(extracted.text).not.toContain(TEST_PNR_INNER)
    expect(extracted.text).not.toContain(TEST_PNR_OUTER)
    expect(extracted.text).not.toContain(TEST_EMAIL)
    expect(extracted.text).toContain("[PERSONNUMMER_1]")
    expect(extracted.text).toContain("[PERSONNUMMER_2]")
    expect(extracted.text).toContain("[EPOST_1]")
  })

  it("rejects Zip-Slip path traversal and absolute archive entry names fail-closed", () => {
    const traversalZip = zipSync({
      "../evil.xml": enc.encode("<root/>"),
    })
    expect(() => unzipSafely(traversalZip)).toThrow(/unsafe entry path/i)
    expect(() => unzipSafely(traversalZip, () => false)).toThrow(/unsafe entry path/i)

    const absoluteZip = zipSync({
      "/etc/passwd": enc.encode("root:x:0:0"),
    })
    expect(() => unzipSafely(absoluteZip)).toThrow(/unsafe entry path/i)
    expect(() => unzipSafely(absoluteZip, () => false)).toThrow(/unsafe entry path/i)
  })

  it("fails closed cleanly on malformed or truncated PDF and DOCX files", async () => {
    const truncatedPdf = enc.encode("%PDF-1.7\n1 0 obj\n<< /Type /Catalog")
    await expect(
      redactFile(truncatedPdf, async (text) => redact(text), { fileName: "broken.pdf" }),
    ).rejects.toThrow()

    const corruptedZip = Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0xff, 0x00, 0xaa, 0xbb])
    await expect(
      redactFile(corruptedZip, async (text) => redact(text), { fileName: "broken.docx" }),
    ).rejects.toThrow()
  })

  it("fails closed when a file exceeds maxBytes ceiling", async () => {
    const oversized = enc.encode(`Personnummer ${TEST_PNR_INNER} `.repeat(200))
    await expect(
      redactFile(oversized, async (text) => redact(text), {
        fileName: "big.txt",
        maxBytes: 128,
      }),
    ).rejects.toThrow(/max 128 bytes/i)
  })

  it("installs a working Promise.withResolvers polyfill for Node 20 runtimes before pdfjs loads", async () => {
    const ctor = Promise as PromiseConstructor & {
      withResolvers?: <T>() => {
        promise: Promise<T>
        resolve: (value: T | PromiseLike<T>) => void
        reject: (reason?: unknown) => void
      }
    }
    const original = ctor.withResolvers
    try {
      delete ctor.withResolvers
      expect(ctor.withResolvers).toBeUndefined()
      ensurePromiseWithResolvers()
      const withResolvers = ctor.withResolvers
      expect(typeof withResolvers).toBe("function")
      if (!withResolvers) throw new Error("expected Promise.withResolvers polyfill")

      const ok = withResolvers<string>()
      ok.resolve("pdf-ready")
      await expect(ok.promise).resolves.toBe("pdf-ready")

      const fail = withResolvers<string>()
      fail.reject(new Error("boom"))
      await expect(fail.promise).rejects.toThrow("boom")
    } finally {
      if (original) {
        ctor.withResolvers = original
      } else {
        delete ctor.withResolvers
      }
    }
  })
})

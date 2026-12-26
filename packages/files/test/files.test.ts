import { redact } from "@maskera/core"
import { unzipSync, zipSync } from "fflate"
import { PDFDocument, rgb, StandardFonts } from "pdf-lib"
import { describe, expect, it } from "vitest"
import {
  detectFileFormat,
  extractFileText,
  redactFile,
  restoreFile,
  verifyRedactedFile,
} from "../src/index"

const enc = new TextEncoder()

// Official Skatteverket synthetic test personnummer + PTS test phone + RFC 2606 email
const TEST_PNR = "19900101-2385"
const TEST_PHONE = "070-174 06 58"
const TEST_EMAIL = "anna.testsson@example.com"
const TEST_AUTHOR = "Anna Testsson"

function makeZip(entries: Record<string, string>): Uint8Array {
  const input: Record<string, Uint8Array> = {}
  for (const [k, v] of Object.entries(entries)) {
    input[k] = enc.encode(v)
  }
  return zipSync(input)
}

function createSampleDocx(): Uint8Array {
  return makeZip({
    "[Content_Types].xml":
      '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>',
    "word/document.xml": `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>
      <w:r><w:t xml:space="preserve">Kundnummer och personnummer: </w:t></w:r>
      <w:r><w:t>199001</w:t></w:r>
      <w:r><w:t>01-2385</w:t></w:r>
      <w:r><w:t xml:space="preserve"> med e-post </w:t></w:r>
      <w:r><w:t>${TEST_EMAIL}</w:t></w:r>
    </w:p>
    <w:p>
      <w:del w:id="1" w:author="${TEST_AUTHOR}">
        <w:r><w:delText>Gammalt telefonnummer: ${TEST_PHONE}</w:delText></w:r>
      </w:del>
    </w:p>
  </w:body>
</w:document>`,
    "word/header1.xml": `<?xml version="1.0" encoding="UTF-8"?>
<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:p><w:r><w:t>Kontakt: ${TEST_EMAIL}</w:t></w:r></w:p>
</w:hdr>`,
    "word/comments.xml": `<?xml version="1.0" encoding="UTF-8"?>
<w:comments xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:comment w:id="0" w:author="${TEST_AUTHOR}">
    <w:p><w:r><w:t>Ring ${TEST_PHONE} om ärendet.</w:t></w:r></w:p>
  </w:comment>
</w:comments>`,
    "docProps/core.xml": `<?xml version="1.0" encoding="UTF-8"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <dc:title>Avtal ${TEST_PNR}</dc:title>
  <dc:creator>${TEST_AUTHOR}</dc:creator>
  <cp:lastModifiedBy>${TEST_AUTHOR}</cp:lastModifiedBy>
</cp:coreProperties>`,
    "docProps/app.xml": `<?xml version="1.0" encoding="UTF-8"?>
<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">
  <Company>Testbolaget AB</Company>
</Properties>`,
  })
}

function createSampleXlsx(): Uint8Array {
  return makeZip({
    "[Content_Types].xml":
      '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>',
    "xl/workbook.xml":
      '<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheets><sheet name="Kunder" sheetId="1" r:id="rId1"/></sheets></workbook>',
    "xl/sharedStrings.xml": `<?xml version="1.0" encoding="UTF-8"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="2" uniqueCount="2">
  <si><r><t>Personnummer </t></r><r><t>1990</t></r><r><t>0101-2385</t></r></si>
  <si><t>Kontakt: ${TEST_EMAIL}</t></si>
</sst>`,
    "xl/worksheets/sheet1.xml": `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="inlineStr"><is><t>Ring ${TEST_PHONE}</t></is></c>
      <c r="B1" t="str"><f>"E-post: "&amp;A2</f><v>E-post: ${TEST_EMAIL}</v></c>
    </row>
  </sheetData>
</worksheet>`,
    "xl/comments1.xml": `<?xml version="1.0" encoding="UTF-8"?>
<comments xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <authors><author>${TEST_AUTHOR}</author></authors>
  <commentList><comment ref="A1" authorId="0"><text><t>Kund ${TEST_PNR}</t></text></comment></commentList>
</comments>`,
    "docProps/core.xml": `<?xml version="1.0" encoding="UTF-8"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <dc:creator>${TEST_AUTHOR}</dc:creator>
</cp:coreProperties>`,
  })
}

async function createSamplePdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create()
  const font = await doc.embedFont(StandardFonts.Helvetica)

  doc.setTitle(`Avtal ${TEST_PNR}`)
  doc.setAuthor(TEST_AUTHOR)
  doc.setSubject(`Kontakt ${TEST_EMAIL}`)

  const p1 = doc.addPage([595, 842])
  p1.drawText("Kunduppgifter sida 1", { x: 50, y: 760, size: 16, font, color: rgb(0, 0, 0) })
  p1.drawText(`Personnummer: ${TEST_PNR}`, { x: 50, y: 720, size: 12, font, color: rgb(0, 0, 0) })
  p1.drawText(`E-post: ${TEST_EMAIL}`, { x: 50, y: 695, size: 12, font, color: rgb(0, 0, 0) })

  const p2 = doc.addPage([595, 842])
  p2.drawText("Allmanna villkor utan personuppgifter.", {
    x: 50,
    y: 760,
    size: 12,
    font,
    color: rgb(0, 0, 0),
  })

  const p3 = doc.addPage([595, 842])
  p3.drawText(`Telefon pa sida 3: ${TEST_PHONE}`, {
    x: 50,
    y: 720,
    size: 12,
    font,
    color: rgb(0, 0, 0),
  })

  return new Uint8Array(await doc.save())
}

// Minimal valid 1x1 PNG (transparent pixel) for scanned-page detection tests.
const TINY_PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
  0xde, 0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00,
  0x00, 0x03, 0x01, 0x01, 0x00, 0x18, 0xdd, 0x8d, 0xb0, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e,
  0x44, 0xae, 0x42, 0x60, 0x82,
])

async function createScannedOnlyPdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create()
  const png = await doc.embedPng(TINY_PNG)
  const page = doc.addPage([595, 842])
  page.drawImage(png, { x: 0, y: 0, width: 595, height: 842 })
  return new Uint8Array(await doc.save())
}

describe("@maskera/files", () => {
  it("detects formats from magic bytes regardless of file extension", async () => {
    const pdf = await createSamplePdf()
    const docx = createSampleDocx()
    const xlsx = createSampleXlsx()

    expect(detectFileFormat(pdf, "disguised.txt").format).toBe("pdf")
    expect(detectFileFormat(docx, "disguised.bin").format).toBe("docx")
    expect(detectFileFormat(xlsx, "sheet.dat").format).toBe("xlsx")
    expect(detectFileFormat(enc.encode("Hej Sverige"), "note.md").format).toBe("text")
    expect(detectFileFormat(TINY_PNG, "fake.txt").format).toBe("image")
    expect(
      detectFileFormat(new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01]), "fake.txt").format,
    ).toBe("binary")
    // Corrupt/misnamed container files whose bytes happen to be valid UTF-8 must fail closed
    expect(detectFileFormat(enc.encode("<html>login error</html>"), "avtal.pdf").format).toBe(
      "binary",
    )
    expect(detectFileFormat(enc.encode("not a zip archive"), "rapport.docx").format).toBe("binary")
    expect(detectFileFormat(enc.encode("not a zip archive"), "budget.xlsx").format).toBe("binary")
    expect(detectFileFormat(enc.encode("not a zip archive"), "slides.pptx").format).toBe("binary")
  })

  it("redacts and restores UTF-8 text files with leak verification", async () => {
    const raw = enc.encode(`Ring ${TEST_PHONE} eller mejla ${TEST_EMAIL} (${TEST_PNR}).`)
    const res = await redactFile(raw, (t) => redact(t), { fileName: "case.txt" })

    expect(res.format).toBe("text")
    expect(res.verified).toBe(false)
    expect(res.verification.state).toBe("unverified")
    expect(res.verificationLeaks).toEqual([])
    expect(res.totalRedactions).toBe(3)
    expect(res.redactedText).not.toContain(TEST_PNR)
    expect(res.redactedText).not.toContain(TEST_PHONE)
    expect(res.redactedText).not.toContain(TEST_EMAIL)

    const restored = await restoreFile(
      res.bytes,
      (t) => Object.entries(res.map).reduce((acc, [k, v]) => acc.replaceAll(k, v), t),
      { fileName: "case.txt" },
    )
    expect(new TextDecoder().decode(restored.bytes)).toBe(new TextDecoder().decode(raw))
  })

  it("redacts DOCX across split XML runs, headers, comments, tracked deletions, and metadata, then restores", async () => {
    const docx = createSampleDocx()
    const extracted = await extractFileText(docx, { fileName: "avtal.docx" })
    expect(extracted.format).toBe("docx")
    expect(extracted.text).toContain(TEST_PNR)
    expect(extracted.text).toContain(TEST_PHONE)
    expect(extracted.metadata["dc:creator"]).toBe(TEST_AUTHOR)

    const res = await redactFile(docx, (t) => redact(t), { fileName: "avtal.docx" })
    expect(res.extractedText).toBe(extracted.text)
    expect(res.format).toBe("docx")
    expect(res.verified).toBe(false)
    expect(res.verification.state).toBe("unverified")
    expect(res.verificationLeaks).toEqual([])
    expect(res.metadataCleared).toContain("dc:creator")
    expect(res.metadataCleared).toContain("dc:title")
    expect(res.metadataCleared.some((m) => m.includes("w:author"))).toBe(true)
    expect(res.totalRedactions).toBeGreaterThanOrEqual(5)

    // Re-extracting redacted DOCX must show zero raw PII and intact placeholders.
    const after = await extractFileText(res.bytes, { fileName: "avtal.redacted.docx" })
    expect(after.text).not.toContain(TEST_PNR)
    expect(after.text).not.toContain(TEST_PHONE)
    expect(after.text).not.toContain(TEST_EMAIL)
    expect(after.text).toContain("[PERSONNUMMER_1]")
    expect(after.text).toContain("[EPOST_1]")
    expect(after.metadata["dc:creator"]).toBeUndefined()

    // Restore DOCX in place back to original PII values.
    const restored = await restoreFile(res.bytes, (token) => res.map[token] ?? token, {
      fileName: "avtal.redacted.docx",
    })
    expect(restored.restoredCount).toBeGreaterThanOrEqual(5)
    const restoredText = await extractFileText(restored.bytes, { fileName: "avtal.restored.docx" })
    expect(restoredText.text).toContain(TEST_PNR)
    expect(restoredText.text).toContain(TEST_EMAIL)
    expect(restoredText.text).toContain(TEST_PHONE)
  })

  it("redacts XLSX shared strings (split runs), inline strings, formula caches, comments, and metadata, then restores", async () => {
    const xlsx = createSampleXlsx()
    const res = await redactFile(xlsx, (t) => redact(t), { fileName: "kunder.xlsx" })

    expect(res.format).toBe("xlsx")
    expect(res.verified).toBe(false)
    expect(res.verification.state).toBe("unverified")
    expect(res.verificationLeaks).toEqual([])
    expect(res.metadataCleared).toContain("dc:creator")
    expect(res.metadataCleared.some((m) => m.includes("author"))).toBe(true)

    const after = await extractFileText(res.bytes, { fileName: "kunder.redacted.xlsx" })
    expect(after.text).not.toContain(TEST_PNR)
    expect(after.text).not.toContain(TEST_PHONE)
    expect(after.text).not.toContain(TEST_EMAIL)
    expect(after.text).toContain("[PERSONNUMMER_1]")
    expect(after.text).toContain("[EPOST_1]")
    expect(after.text).toContain("[TELEFON_1]")

    const restored = await restoreFile(res.bytes, (token) => res.map[token] ?? token, {
      fileName: "kunder.redacted.xlsx",
    })
    expect(restored.restoredCount).toBeGreaterThanOrEqual(3)
    const restoredText = await extractFileText(restored.bytes)
    expect(restoredText.text).toContain(TEST_PNR)
    expect(restoredText.text).toContain(TEST_EMAIL)
  })

  it("truly removes PII from PDF content streams and metadata while keeping clean pages selectable", async () => {
    const pdf = await createSamplePdf()
    const extracted = await extractFileText(pdf, { fileName: "avtal.pdf" })
    expect(extracted.format).toBe("pdf")
    expect(extracted.totalPages).toBe(3)
    expect(extracted.text).toContain(TEST_PNR)
    expect(extracted.text).toContain(TEST_EMAIL)
    expect(extracted.text).toContain(TEST_PHONE)
    expect(extracted.metadata.Author).toBe(TEST_AUTHOR)

    const res = await redactFile(pdf, (t) => redact(t), {
      fileName: "avtal.pdf",
      pdfStyle: { scale: 1.5, showLabels: true },
    })
    expect(res.extractedText).toBe(extracted.text)

    expect(res.format).toBe("pdf")
    expect(res.totalPages).toBe(3)
    expect(res.redactedPages).toEqual([1, 3])
    expect(res.totalRedactions).toBe(3)
    expect(res.verified).toBe(false)
    expect(res.verification.state).toBe("unverified")
    expect(res.verificationLeaks).toEqual([])
    expect(res.metadataCleared).toContain("Author")
    expect(res.metadataCleared).toContain("Title")

    // Re-parsing the output PDF must yield ZERO original PII in text or metadata,
    // while clean page 2 remains vector text.
    const after = await extractFileText(res.bytes, { fileName: "avtal.redacted.pdf" })
    expect(after.totalPages).toBe(3)
    expect(after.text).not.toContain(TEST_PNR)
    expect(after.text).not.toContain(TEST_EMAIL)
    expect(after.text).not.toContain(TEST_PHONE)
    expect(after.text).toContain("Allmanna villkor utan personuppgifter.")
    expect(after.metadata.Author).toBeUndefined()
    expect(after.metadata.Title).toBeUndefined()

    // PDFs are burned irreversibly and must reject in-place restore.
    await expect(
      restoreFile(res.bytes, (t) => t, { fileName: "avtal.redacted.pdf" }),
    ).rejects.toThrow(/irreversibly burned/i)
  })

  it("detects scanned image-only PDF pages and emits a clear warning", async () => {
    const scannedPdf = await createScannedOnlyPdf()
    const extracted = await extractFileText(scannedPdf, { fileName: "skannad.pdf" })
    expect(extracted.scannedPages).toEqual([1])
    expect(extracted.warnings.length).toBeGreaterThan(0)
    expect(extracted.warnings[0]).toMatch(/scanned/i)

    // Vector-outlined / drawn-only PDF pages with zero text layer are also flagged as scanned
    const vecDoc = await PDFDocument.create()
    const vecPage = vecDoc.addPage([595, 842])
    vecPage.drawRectangle({ x: 50, y: 700, width: 400, height: 60 })
    const vecExtracted = await extractFileText(new Uint8Array(await vecDoc.save()), {
      fileName: "outlined.pdf",
    })
    expect(vecExtracted.scannedPages).toEqual([1])
  })

  it("returns text without any scan fields only when the caller leaves scans unreported", async () => {
    const scannedPdf = await createScannedOnlyPdf()
    const full = await extractFileText(scannedPdf, { fileName: "skannad.pdf" })
    const search = await extractFileText(scannedPdf, {
      fileName: "skannad.pdf",
      leaveScannedPagesUnreported: true,
    })
    expect(search).toEqual({ format: full.format, mimeType: full.mimeType, text: full.text })

    const redacted = await redactFile(scannedPdf, (text) => redact(text), {
      fileName: "skannad.pdf",
    })
    expect(redacted.scannedPages).toEqual([1])
  })

  it("verifyRedactedFile catches leaks when raw PII remains in a PDF", async () => {
    const unredactedPdf = await createSamplePdf()
    const check = await verifyRedactedFile(unredactedPdf, "pdf", [
      TEST_PNR,
      TEST_EMAIL,
      TEST_AUTHOR,
    ])
    expect(check.verified).toBe(false)
    expect(check.leaks).toContain(TEST_PNR)
    expect(check.leaks).toContain(TEST_EMAIL)
    expect(check.leaks).toContain(TEST_AUTHOR)
  })

  it("scrubs DOCX *PrChange authors, word/people.xml, percent-encoded .rels, and multi-value custom props", async () => {
    const enc = new TextEncoder()
    const docx = zipSync({
      "[Content_Types].xml": enc.encode('<?xml version="1.0"?><Types/>'),
      "word/document.xml": enc.encode(
        `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:rPr><w:rPrChange w:id="1" w:author="Hemlig Granskare"/></w:rPr><w:t>Kund</w:t><w:br></w:br><w:t>${TEST_PNR}</w:t></w:r></w:p></w:body></w:document>`,
      ),
      "word/people.xml": enc.encode(
        '<?xml version="1.0"?><w15:people xmlns:w15="http://schemas.microsoft.com/office/word/2012/wordml"><w15:person w15:author="Hemlig Granskare"/></w15:people>',
      ),
      "word/_rels/document.xml.rels": enc.encode(
        '<?xml version="1.0"?><Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="mailto:anna.testsson%40example.com" TargetMode="External"/></Relationships>',
      ),
      "docProps/custom.xml": enc.encode(
        '<?xml version="1.0"?><Properties xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"><property name="A"><vt:lpwstr>Hemlig Prop Ett</vt:lpwstr></property><property name="B"><vt:lpwstr>Hemlig Prop Tva</vt:lpwstr></property></Properties>',
      ),
    })

    const res = await redactFile(docx, (t) => redact(t), {
      fileName: "hardened.docx",
      verify: true,
    })
    expect(res.verified).toBe(false)
    expect(res.verification.state).toBe("unverified")
    const out = unzipSync(res.bytes)
    const dec = new TextDecoder()
    expect(dec.decode(out["word/document.xml"])).not.toContain("Hemlig Granskare")
    expect(dec.decode(out["word/document.xml"])).not.toContain(TEST_PNR)
    expect(dec.decode(out["word/people.xml"])).not.toContain("Hemlig Granskare")
    expect(dec.decode(out["word/_rels/document.xml.rels"])).not.toContain("anna.testsson")
    expect(dec.decode(out["docProps/custom.xml"])).not.toContain("Hemlig Prop Ett")
    expect(dec.decode(out["docProps/custom.xml"])).not.toContain("Hemlig Prop Tva")
  })

  it('handles XLSX self-closing t="str" cells, <f> formula PII, <oddHeader>, and app.xml TitlesOfParts', async () => {
    const enc = new TextEncoder()
    const xlsx = zipSync({
      "[Content_Types].xml": enc.encode('<?xml version="1.0"?><Types/>'),
      "xl/workbook.xml": enc.encode(
        `<?xml version="1.0"?><workbook><sheets><sheet name="Kund ${TEST_PNR}" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      ),
      "docProps/app.xml": enc.encode(
        `<?xml version="1.0"?><Properties xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"><TitlesOfParts><vt:vector><vt:lpstr>Kund ${TEST_PNR}</vt:lpstr></vt:vector></TitlesOfParts></Properties>`,
      ),
      "xl/sharedStrings.xml": enc.encode(
        `<?xml version="1.0"?><sst><si><t>Bevarad Cell</t></si></sst>`,
      ),
      "xl/worksheets/sheet1.xml": enc.encode(
        `<?xml version="1.0"?><worksheet><sheetData><row r="1"><c r="A1" t="str"/><c r="A2" t="s"><v>0</v></c><c r="A3" t="str"><f>IF(B1="${TEST_PNR}","OK","NO")</f><v>OK</v></c></row></sheetData><headerFooter><oddHeader>Kontakt: ${TEST_EMAIL}</oddHeader></headerFooter></worksheet>`,
      ),
    })

    const res = await redactFile(xlsx, (t) => redact(t), {
      fileName: "formulas.xlsx",
      verify: true,
    })
    expect(res.verified).toBe(false)
    expect(res.verification.state).toBe("unverified")
    const out = unzipSync(res.bytes)
    const dec = new TextDecoder()
    const sheetXml = dec.decode(out["xl/worksheets/sheet1.xml"])
    expect(sheetXml).toContain('<c r="A2" t="s"><v>0</v></c>')
    expect(sheetXml).not.toContain(TEST_PNR)
    expect(sheetXml).not.toContain(TEST_EMAIL)
    expect(dec.decode(out["docProps/app.xml"])).not.toContain(TEST_PNR)
  })

  it("embeds JPEG streams by default for burned PDF pages and supports explicit PNG override", async () => {
    const pdf = await createSamplePdf()
    const jpegRes = await redactFile(pdf, (t) => redact(t), {
      fileName: "default-jpeg.pdf",
      pdfStyle: { scale: 1.5 },
    })
    expect(jpegRes.verified).toBe(false)
    expect(jpegRes.verification.state).toBe("unverified")
    const jpegLatin = new TextDecoder("latin1").decode(jpegRes.bytes)
    expect(jpegLatin).toContain("/DCTDecode")

    const pngRes = await redactFile(pdf, (t) => redact(t), {
      fileName: "explicit-png.pdf",
      pdfStyle: { scale: 1.5, imageFormat: "png" },
    })
    expect(pngRes.verified).toBe(false)
    expect(pngRes.verification.state).toBe("unverified")
    const pngLatin = new TextDecoder("latin1").decode(pngRes.bytes)
    expect(pngLatin).not.toContain("/DCTDecode")
  })

  it("verifyRedactedFile byte-level scanner detects ASCII, Latin-1, UTF-8, UTF-16BE even/odd, and multi-whitespace leaks in PNG", async () => {
    const appendBytes = (base: Uint8Array, extra: Uint8Array): Uint8Array => {
      const out = new Uint8Array(base.byteLength + extra.byteLength)
      out.set(base, 0)
      out.set(extra, base.byteLength)
      return out
    }
    const toLatin1 = (s: string) => Uint8Array.from([...s].map((c) => c.charCodeAt(0) & 0xff))
    const toUtf16Be = (s: string) => {
      const out = new Uint8Array(s.length * 2)
      for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i)
        out[i * 2] = c >> 8
        out[i * 2 + 1] = c & 0xff
      }
      return out
    }

    // 1. Latin-1 mixed-case Swedish + multi-whitespace
    const latinPayload = appendBytes(TINY_PNG, toLatin1("ÅSA\t\r\n   ÖSTLUND"))
    const latinRes = await verifyRedactedFile(latinPayload, "image", ["åsa östlund"])
    expect(latinRes.verified).toBe(false)
    expect(latinRes.leaks).toEqual(["åsa östlund"])

    // 2. UTF-8 multi-byte Swedish + UTF-8 NBSP
    const utf8Payload = appendBytes(TINY_PNG, enc.encode("Åsa\u00a0  Östlund"))
    const utf8Res = await verifyRedactedFile(utf8Payload, "image", ["åsa östlund"])
    expect(utf8Res.verified).toBe(false)
    expect(utf8Res.leaks).toEqual(["åsa östlund"])

    // 3. UTF-16BE at both even and odd alignments + multi-whitespace
    for (const pad of [new Uint8Array(0), new Uint8Array([0x41])]) {
      const u16 = appendBytes(appendBytes(TINY_PNG, pad), toUtf16Be("ÅSA\t  ÖSTLUND"))
      const u16Res = await verifyRedactedFile(u16, "image", ["åsa östlund"])
      expect(u16Res.verified).toBe(false)
      expect(u16Res.leaks).toEqual(["åsa östlund"])
    }

    // 4. Clean PNG verifies with 0 false positives
    const cleanRes = await verifyRedactedFile(TINY_PNG, "image", ["åsa östlund", TEST_PNR])
    expect(cleanRes.verified).toBe(false)
    expect(cleanRes.verification.state).toBe("unverified")
    expect(cleanRes.leaks).toEqual([])
  })

  it("batches Office auxiliary XML redactFn calls and patches multi-attribute tags without overlap loss", async () => {
    const numericCells = Array.from(
      { length: 25 },
      (_, i) => `<row r="${i + 1}"><c r="A${i + 1}" t="n"><v>199001012385</v></c></row>`,
    ).join("")
    const tableCols = Array.from(
      { length: 20 },
      (_, i) =>
        `<tableColumn id="${i + 1}" name="Kund ${TEST_PNR}" totalsRowLabel="Ring ${TEST_PHONE}"/>`,
    ).join("")
    const xlsx = makeZip({
      "[Content_Types].xml": '<?xml version="1.0"?><Types/>',
      "xl/workbook.xml":
        '<?xml version="1.0"?><workbook><sheets><sheet name="S1" sheetId="1"/></sheets></workbook>',
      "xl/worksheets/sheet1.xml": `<?xml version="1.0"?><worksheet><sheetData>${numericCells}</sheetData></worksheet>`,
      "xl/tables/table1.xml": `<?xml version="1.0"?><table><tableColumns>${tableCols}</tableColumns></table>`,
    })

    let calls = 0
    const res = await redactFile(
      xlsx,
      (t) => {
        calls += 1
        return redact(t)
      },
      { fileName: "batched.xlsx", verify: true },
    )
    expect(res.verified).toBe(false)
    expect(res.verification.state).toBe("unverified")
    // Main pass + 1 numeric batch + 1 tableColumn attr batch + 1 workbook sheet batch (not 65+ calls!)
    expect(calls).toBeLessThanOrEqual(6)
    expect(res.totalRedactions).toBe(25)

    const out = unzipSync(res.bytes)
    const tableXml = new TextDecoder().decode(out["xl/tables/table1.xml"])
    expect(tableXml).not.toContain(TEST_PNR)
    expect(tableXml).not.toContain(TEST_PHONE)
    const sheetXml = new TextDecoder().decode(out["xl/worksheets/sheet1.xml"])
    expect(sheetXml).not.toContain("199001012385")
  })

  it("folds Unicode dashes in O(N) while preserving Swedish year ranges", async () => {
    const repeated = `År 2020\u20132024 och ${"x\u2013y ".repeat(4000)} PNR 19900101\u20132385`
    const t0 = performance.now()
    const res = await redactFile(enc.encode(repeated), (t) => redact(t), { fileName: "dashes.txt" })
    const elapsed = performance.now() - t0
    expect(res.verified).toBe(false)
    expect(res.verification.state).toBe("unverified")
    expect(res.redactedText).toContain("2020\u20132024")
    expect(res.redactedText).not.toContain("19900101")
    expect(elapsed).toBeLessThan(250)
  })
})

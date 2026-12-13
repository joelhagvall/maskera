import { redact } from "@maskera/core"
import { unzipSync, zipSync } from "fflate"
import { degrees, PDFDocument, PDFName, PDFString, StandardFonts } from "pdf-lib"
import { describe, expect, it } from "vitest"
import { extractFileText, redactFile, restoreFile } from "../src/index"

const enc = new TextEncoder()
const dec = new TextDecoder()

// Official Skatteverket test personnummer, PTS fictional phone ranges,
// RFC 2606 example domains, and Swedbank Validex test IBAN.
const PNR_1 = "19900101-2385"
const PNR_2 = "19850601-2387"
const PNR_3 = "19640823-3234"
const PNR_4 = "19781101-2397"
const PNR_1_NODASH = "199001012385"
const PNR_2_NODASH = "198506012387"
const PHONE_1 = "070-174 06 58"
const PHONE_2 = "031-390 06 10"
const EMAIL_1 = "anna.testsson@example.com"
const EMAIL_2 = "filip.testsson@example.org"
const IBAN_1 = "SE4280000890119146168423"

// Minimal 4x4 opaque PNG for raster-scan & logo tests.
const SAMPLE_PNG = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAADklEQVR4nGNgGAWjAAQAAAEAAQEA8f1MAAAAAElFTkSuQmCC",
    "base64",
  ),
)

function makeZip(entries: Record<string, string>): Uint8Array {
  const input: Record<string, Uint8Array> = {}
  for (const [k, v] of Object.entries(entries)) input[k] = enc.encode(v)
  return zipSync(input)
}

function findRawLeaksInZip(bytes: Uint8Array, secrets: readonly string[]): string[] {
  const files = unzipSync(bytes)
  const hits: string[] = []
  for (const [name, data] of Object.entries(files)) {
    const raw = dec.decode(data).toLowerCase()
    const stripped = raw.replace(/<[^>]+>/g, "")
    for (const secret of secrets) {
      const low = secret.toLowerCase()
      if (raw.includes(low) || stripped.includes(low)) {
        hits.push(`${name}:${secret}`)
      }
    }
  }
  return hits
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32
  }
}

describe("Messy Swedish municipal documents (DOCX, XLSX, PDF)", () => {
  it("redacts W3D3/Public 360 customXml bindings, DrawingML, SmartArt, charts, and template attributes in DOCX/.dotx", async () => {
    const docx = makeZip({
      "[Content_Types].xml":
        '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>',
      "word/document.xml": `<?xml version="1.0"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">
  <w:body>
    <w:sdt>
      <w:sdtPr>
        <w:alias w:val="Handläggare ${EMAIL_1}"/>
        <w:tag w:val="Tel ${PHONE_1}"/>
        <w:dataBinding w:xpath="/diarium/pnr"/>
      </w:sdtPr>
      <w:sdtContent>
        <w:p>
          <w:bookmarkStart w:id="1" w:name="Ref_${PNR_1}"/>
          <w:r><w:t>Sökande: 900101</w:t><w:noBreakHyphen/><w:t>2385</w:t></w:r>
          <w:r><w:t xml:space="preserve"> tel ${PHONE_1.slice(0, 3)}</w:t><w:noBreakHyphen/><w:t>${PHONE_1.slice(4)}</w:t></w:r>
          <w:r><w:t xml:space="preserve"> soft 19850601</w:t><w:softHyphen/><w:t>-2387</w:t></w:r>
          <w:bookmarkEnd w:id="1"/>
        </w:p>
      </w:sdtContent>
    </w:sdt>
    <w:p>
      <w:fldSimple w:instr=' HYPERLINK "mailto:${EMAIL_1}" '><w:r><w:t>Skicka mejl</w:t></w:r></w:fldSimple>
      <w:hyperlink w:tooltip="Kontakta ${EMAIL_2}"><w:r><w:t>Kontakt</w:t></w:r></w:hyperlink>
    </w:p>
    <w:p>
      <w:r><w:drawing><a:txBody><a:p><a:r><a:t>Ruta: ${PNR_3}</a:t></a:r></a:p></a:txBody></w:drawing></w:r>
    </w:p>
  </w:body>
</w:document>`,
      "word/diagrams/data1.xml": `<?xml version="1.0"?><dgm:dataModel xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><dgm:ptLst><dgm:pt><dgm:t><a:p><a:r><a:t>Org: ${IBAN_1}</a:t></a:r></a:p></dgm:t></dgm:pt></dgm:ptLst></dgm:dataModel>`,
      "word/charts/chart1.xml": `<?xml version="1.0"?><c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><c:title><c:tx><c:rich><a:p><a:r><a:t>Diagram ${PHONE_2}</a:t></a:r></a:p></c:rich></c:tx></c:title><c:v>${PNR_4}</c:v></c:chartSpace>`,
      "customXml/item1.xml": `<?xml version="1.0"?><diarium><pnr>${PNR_1}</pnr><epost>${EMAIL_1}</epost><telefon>${PHONE_1}</telefon></diarium>`,
    })

    const res = await redactFile(docx, (t) => redact(t), { fileName: "beslutsmall.dotx" })
    expect(res.verified).toBe(false)
    expect(res.verification.state).toBe("unverified")
    expect(res.verificationLeaks).toEqual([])
    expect(
      findRawLeaksInZip(res.bytes, [
        PNR_1,
        "900101",
        "2385",
        PNR_2,
        PNR_3,
        PNR_4,
        PHONE_1,
        PHONE_2,
        EMAIL_1,
        EMAIL_2,
        IBAN_1,
      ]),
    ).toEqual([])

    const outDocXml = dec.decode(unzipSync(res.bytes)["word/document.xml"])
    expect(outDocXml).not.toContain("<w:noBreakHyphen/>")
    expect(outDocXml).not.toContain("<w:softHyphen/>")
    // Word bookmark names must stay valid identifier characters (no brackets)
    expect(outDocXml).toMatch(/<w:bookmarkStart[^>]*w:name="[A-Za-z_][A-Za-z0-9_]*"/)
  })

  it("redacts numeric PNR cells, namespace-prefixed XML, and Excel 365 threadedComments/persons/drawings/pivotCache/filters/tables", async () => {
    const xlsx = makeZip({
      "[Content_Types].xml":
        '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>',
      "xl/workbook.xml": `<?xml version="1.0"?><x:workbook xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><x:sheets><x:sheet name="Ärende ${PNR_1}" sheetId="1" r:id="rId1"/></x:sheets><x:definedNames><x:definedName name="Ref">"${EMAIL_1}"</x:definedName></x:definedNames></x:workbook>`,
      "xl/sharedStrings.xml": `<?xml version="1.0"?><x:sst xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><x:si><x:t>Kontakt ${EMAIL_2}</x:t></x:si></x:sst>`,
      "xl/worksheets/sheet1.xml": `<?xml version="1.0"?><x:worksheet xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><x:sheetData>
        <x:row r="1"><x:c r="A1" t="inlineStr"><x:is><x:t>Inline ${PHONE_1}</x:t></x:is></x:c><x:c r="B1" t="str"><x:f>CONCAT("${PNR_3}")</x:f><x:v>${PNR_3}</x:v></x:c></x:row>
        <x:row r="2"><x:c r="A2"><x:v>${PNR_1_NODASH}</x:v></x:c><x:c r="B2" t="n"><x:v>${PNR_2_NODASH}</x:v></x:c><x:c r="C2"><x:v>4250</x:v></x:c></x:row>
      </x:sheetData><x:autoFilter ref="A1:C2"><x:filterColumn colId="0"><x:filters><x:filter val="${PNR_4}"/></x:filters></x:filterColumn></x:autoFilter></x:worksheet>`,
      "xl/threadedComments/threadedComment1.xml": `<?xml version="1.0"?><ThreadedComments><threadedComment ref="A1" personId="{1}"><text>Ring ${PHONE_2}</text></threadedComment></ThreadedComments>`,
      "xl/persons/person.xml": `<?xml version="1.0"?><personList><person displayName="Anna Testsson" id="{1}" userId="${EMAIL_1}"/></personList>`,
      "xl/drawings/drawing1.xml": `<?xml version="1.0"?><xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><xdr:sp><xdr:txBody><a:p><a:r><a:t>Konto ${IBAN_1}</a:t></a:r></a:p></xdr:txBody></xdr:sp></xdr:wsDr>`,
      "xl/pivotCache/pivotCacheDefinition1.xml": `<?xml version="1.0"?><pivotCacheDefinition><cacheFields><cacheField name="PNR"><sharedItems><s v="${PNR_1}"/><n v="${PNR_2_NODASH}"/></sharedItems></cacheField></cacheFields></pivotCacheDefinition>`,
      "xl/tables/table1.xml": `<?xml version="1.0"?><table id="1" name="T1" ref="A1:C2"><tableColumns count="1"><tableColumn id="1" name="E-post ${EMAIL_1}" totalsRowLabel="Ring ${PHONE_1}"/></tableColumns></table>`,
    })

    const res = await redactFile(xlsx, (t) => redact(t), { fileName: "kommun-export.xlsx" })
    expect(res.verified).toBe(false)
    expect(res.verification.state).toBe("unverified")
    expect(res.verificationLeaks).toEqual([])
    expect(
      findRawLeaksInZip(res.bytes, [
        PNR_1,
        PNR_1_NODASH,
        PNR_2_NODASH,
        PNR_3,
        PNR_4,
        PHONE_1,
        PHONE_2,
        EMAIL_1,
        EMAIL_2,
        IBAN_1,
        "Anna Testsson",
      ]),
    ).toEqual([])

    const outFiles = unzipSync(res.bytes)
    const sheetXml = dec.decode(outFiles["xl/worksheets/sheet1.xml"])
    // Numeric PNR cells converted to valid inlineStr; ordinary number 4250 preserved as numeric.
    expect(sheetXml).toContain('<x:c r="A2" t="inlineStr"><x:is><x:t>[PERSONNUMMER_')
    expect(sheetXml).toContain('<x:c r="C2"><x:v>4250</x:v></x:c>')
    // Numeric pivot cache item converted from <n to <s so schema stays valid.
    const pivotXml = dec.decode(outFiles["xl/pivotCache/pivotCacheDefinition1.xml"])
    expect(pivotXml).not.toContain("<n ")
  })

  it("handles Unicode dashes in text/DOCX/PDF and preserves untouched dashes on restore", async () => {
    const input = `Period 2020–2024: PNR ${PNR_1.replace("-", "\u2013")}, NB ${PNR_2.replace("-", "\u2011")}, tel ${PHONE_1.replace("-", "\u2013")}.`
    const res = await redactFile(enc.encode(input), (t) => redact(t), { fileName: "notering.txt" })
    expect(res.totalRedactions).toBe(3)
    expect(res.verified).toBe(false)
    expect(res.verification.state).toBe("unverified")
    expect(res.redactedText).toContain("Period 2020–2024:")
    expect(res.redactedText).not.toContain("19900101")
    expect(res.redactedText).not.toContain("19850601")
    expect(res.redactedText).not.toContain(PHONE_1.slice(4))

    const restored = await restoreFile(res.bytes, (t) => {
      let out = t
      for (const [k, v] of Object.entries(res.map)) out = out.replaceAll(k, v)
      return out
    })
    expect(dec.decode(restored.bytes)).toBe(input)
  })

  it("handles rotated PDF fragments, out-of-order columns, narrow wrapped PNR/email/phone, and hybrid scanned stamps", async () => {
    // 1) Rotated 90 deg + out-of-order columns + wrapped PNR/email/phone
    const doc = await PDFDocument.create()
    const font = await doc.embedFont(StandardFonts.Helvetica)
    const p1 = doc.addPage([595, 842])

    // Rotated 90 deg split fragments along rotated baseline
    const y1 = 100 + font.widthOfTextAtSize("E-post: ", 12)
    const y2 = y1 + font.widthOfTextAtSize("anna.testsson", 12)
    p1.drawText("E-post: ", { x: 480, y: 100, size: 12, font, rotate: degrees(90) })
    p1.drawText("anna.testsson", { x: 480, y: y1, size: 12, font, rotate: degrees(90) })
    p1.drawText("@example.com", { x: 480, y: y2, size: 12, font, rotate: degrees(90) })

    // Out-of-order columns on same Y=780 (right col emitted before left col)
    p1.drawText(EMAIL_2, { x: 320, y: 780, size: 11, font })
    p1.drawText(PNR_1, { x: 60, y: 780, size: 11, font })

    // Narrow-column wrapped PNR, email, and phone
    p1.drawText("19850601-", { x: 60, y: 700, size: 11, font })
    p1.drawText("2387", { x: 60, y: 686, size: 11, font })
    p1.drawText("anna.testsson@", { x: 200, y: 700, size: 11, font })
    p1.drawText("example.com", { x: 200, y: 686, size: 11, font })
    p1.drawText("070-174", { x: 360, y: 700, size: 11, font })
    p1.drawText("06 58", { x: 360, y: 686, size: 11, font })

    // Custom Info keys + Outlines
    doc.context.trailerInfo.Info = doc.context.register(
      doc.context.obj({
        Handlaggare: PDFString.of("Anna Testsson"),
        Kontakt: PDFString.of(PHONE_2),
      }),
    )
    const outlineItem = doc.context.register(doc.context.obj({ Title: PDFString.of(PNR_3) }))
    doc.catalog.set(
      PDFName.of("Outlines"),
      doc.context.register(
        doc.context.obj({ Type: PDFName.of("Outlines"), First: outlineItem, Last: outlineItem }),
      ),
    )

    // Page 2: hybrid scanned page (90% raster scan + 39-char municipal diarium stamp)
    const img = await doc.embedPng(SAMPLE_PNG)
    const p2 = doc.addPage([595, 842])
    p2.drawImage(img, { x: 10, y: 10, width: 575, height: 800 })
    p2.drawText("Diarienummer: KS-2026-0412  Sida 2 av 3", { x: 40, y: 818, size: 10, font })

    // Page 3: clean digital cover page with small 2% corner logo (must NOT false-positive as scanned)
    const p3 = doc.addPage([595, 842])
    p3.drawImage(img, { x: 40, y: 760, width: 80, height: 40 })
    p3.drawText("Kommunstyrelsen – Bilaga 1 utan personuppgifter.", {
      x: 40,
      y: 700,
      size: 12,
      font,
    })

    const bytes = new Uint8Array(await doc.save())
    const ext = await extractFileText(bytes, { fileName: "kommunpaket.pdf" })
    expect(ext.scannedPages).toEqual([2])
    expect(ext.text).not.toContain(`${EMAIL_2}${PNR_1}`)

    const res = await redactFile(bytes, (t) => redact(t), { fileName: "kommunpaket.pdf" })
    expect(res.totalRedactions).toBeGreaterThanOrEqual(6)
    expect(res.scannedPages).toEqual([2])
    expect(res.redactedPages).toEqual([1])
    expect(res.verified).toBe(false)
    expect(res.verification.state).toBe("unverified")
    expect(res.verificationLeaks).toEqual([])
    expect(res.metadataCleared).toContain("Handlaggare")
    expect(res.metadataCleared).toContain("Kontakt")
    const rawOut = new TextDecoder("latin1").decode(res.bytes)
    expect(rawOut).not.toContain(PNR_3)
    expect(rawOut).not.toContain(PHONE_2)
  })

  it("seeded 120-case municipal document fuzz: zero raw PII leaks across randomized messy DOCX/XLSX/PDF", async () => {
    const rng = mulberry32(0x20261208)
    const pnrs = [PNR_1, PNR_2, PNR_3, PNR_4]
    const dashes = ["-", "\u2010", "\u2011", "\u2013", "\u2212"]
    const emails = [EMAIL_1, EMAIL_2]
    const phones = [PHONE_1, PHONE_2]

    for (let i = 0; i < 120; i++) {
      const pnr = pnrs[i % pnrs.length] as string
      const dash = dashes[Math.floor(rng() * dashes.length)] as string
      const pnrVar = pnr.replace("-", dash)
      const pnrNodash = pnr.replace("-", "")
      const email = emails[Math.floor(rng() * emails.length)] as string
      const phone = phones[Math.floor(rng() * phones.length)] as string
      const mode = i % 3

      if (mode === 0) {
        // Randomized messy DOCX with customXml + noBreakHyphen + DrawingML + fldSimple/tooltip
        const [dLeft, dRight] = pnr.split("-")
        const docx = makeZip({
          "[Content_Types].xml":
            '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>',
          "word/document.xml": `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><w:body>
            <w:p><w:r><w:t>${dLeft}</w:t><w:noBreakHyphen/><w:t>${dRight}</w:t></w:r></w:p>
            <w:p><w:fldSimple w:instr='HYPERLINK "mailto:${email}"'><w:r><w:t>Länk</w:t></w:r></w:fldSimple></w:p>
            <w:p><w:r><w:drawing><a:txBody><a:p><a:r><a:t>Tel ${phone.replace("-", dash)}</a:t></a:r></a:p></a:txBody></w:drawing></w:r></w:p>
          </w:body></w:document>`,
          "customXml/item1.xml": `<?xml version="1.0"?><meta><id>${pnrVar}</id><mail>${email}</mail></meta>`,
        })
        const res = await redactFile(docx, (t) => redact(t), { fileName: `fuzz-${i}.docx` })
        expect(res.verified).toBe(false)
        expect(res.verification.state, `DOCX fuzz #${i} leaks: ${res.verificationLeaks}`).toBe(
          "unverified",
        )
        expect(findRawLeaksInZip(res.bytes, [pnr, pnrVar, email, phone])).toEqual([])
      } else if (mode === 1) {
        // Randomized messy XLSX with prefixed/unprefixed XML, numeric PNR, autoFilter, threadedComments, pivotCache
        const pfx = rng() > 0.5 ? "x:" : ""
        const ns = pfx ? ' xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"' : ""
        const xlsx = makeZip({
          "[Content_Types].xml":
            '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>',
          "xl/workbook.xml": `<?xml version="1.0"?><${pfx}workbook${ns}><${pfx}sheets><${pfx}sheet name="S_${pnr}" sheetId="1" r:id="rId1"/></${pfx}sheets><${pfx}definedNames><${pfx}definedName name="K">${email}</${pfx}definedName></${pfx}definedNames></${pfx}workbook>`,
          "xl/worksheets/sheet1.xml": `<?xml version="1.0"?><${pfx}worksheet${ns}><${pfx}sheetData><${pfx}row r="1"><${pfx}c r="A1"><${pfx}v>${pnrNodash}</${pfx}v></${pfx}c></${pfx}row></${pfx}sheetData><${pfx}autoFilter ref="A1:A1"><${pfx}filterColumn colId="0"><${pfx}filters><${pfx}filter val="${pnrVar}"/></${pfx}filters></${pfx}filterColumn></${pfx}autoFilter></${pfx}worksheet>`,
          "xl/threadedComments/threadedComment1.xml": `<?xml version="1.0"?><ThreadedComments><threadedComment ref="A1"><text>${phone}</text></threadedComment></ThreadedComments>`,
          "xl/pivotCache/pivotCacheDefinition1.xml": `<?xml version="1.0"?><pivotCacheDefinition><cacheFields><cacheField name="P"><sharedItems><n v="${pnrNodash}"/></sharedItems></cacheField></cacheFields></pivotCacheDefinition>`,
        })
        const res = await redactFile(xlsx, (t) => redact(t), { fileName: `fuzz-${i}.xlsx` })
        expect(res.verified).toBe(false)
        expect(res.verification.state, `XLSX fuzz #${i} leaks: ${res.verificationLeaks}`).toBe(
          "unverified",
        )
        expect(findRawLeaksInZip(res.bytes, [pnr, pnrVar, pnrNodash, email, phone])).toEqual([])
      } else {
        // Randomized messy PDF with out-of-order columns & wrapped/unicode-dash PNR
        const doc = await PDFDocument.create()
        const font = await doc.embedFont(StandardFonts.Helvetica)
        const page = doc.addPage([595, 842])
        const [dLeft, dRight] = pnr.split("-")
        page.drawText(email, { x: 300 + Math.floor(rng() * 40), y: 740, size: 11, font })
        page.drawText(`${dLeft}-`, { x: 50, y: 740, size: 11, font })
        page.drawText(dRight as string, { x: 50, y: 726, size: 11, font })
        const pdfBytes = new Uint8Array(await doc.save())
        const res = await redactFile(pdfBytes, (t) => redact(t), {
          fileName: `fuzz-${i}.pdf`,
          pdfStyle: { scale: 1.0 },
        })
        expect(res.totalRedactions, `PDF fuzz #${i} missed PII`).toBeGreaterThanOrEqual(2)
        expect(res.verified).toBe(false)
        expect(res.verification.state, `PDF fuzz #${i} leaks: ${res.verificationLeaks}`).toBe(
          "unverified",
        )
      }
    }
  }, 30_000)
})

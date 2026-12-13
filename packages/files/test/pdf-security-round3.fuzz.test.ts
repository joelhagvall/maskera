import { redact } from "@maskera/core"
import { PDFDocument, PDFName, PDFString, rgb, StandardFonts } from "pdf-lib"
import { describe, expect, it } from "vitest"
import { extractFileText, redactFile, verifyRedactedFile } from "../src/index"

// Official Skatteverket, PTS, and RFC 2606 synthetic test identifiers.
const TEST_PNR = "19900101-2385"
const TEST_PHONE = "070-174 06 58"
const TEST_EMAIL = "anna.testsson@example.com"

function encodeUtf16Be(text: string): Uint8Array {
  const out = new Uint8Array(2 + text.length * 2)
  out[0] = 0xfe
  out[1] = 0xff
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    out[2 + i * 2] = (code >> 8) & 0xff
    out[2 + i * 2 + 1] = code & 0xff
  }
  return out
}

describe("@maskera/files Round-3 PDF security, annotations, XMP, and UTF-16BE verification", () => {
  it("burns tel:/mailto: link annotations, strips XMP & clean-page PieceInfo/AA/Metadata, and verifies 0 leaks", async () => {
    const doc = await PDFDocument.create()
    const font = await doc.embedFont(StandardFonts.Helvetica)

    // Page 1: contains only clean visible text, BUT hides a mailto: and tel: URI link annotation.
    const p1 = doc.addPage([595, 842])
    p1.drawText("Klicka har for kontakt.", { x: 50, y: 740, size: 12, font, color: rgb(0, 0, 0) })
    const mailtoAnnot = doc.context.obj({
      Type: "Annot",
      Subtype: "Link",
      Rect: [50, 735, 220, 755],
      Border: [0, 0, 0],
      A: {
        Type: "Action",
        S: "URI",
        URI: PDFString.of(`mailto:${TEST_EMAIL}`),
      },
    })
    const telAnnot = doc.context.obj({
      Type: "Annot",
      Subtype: "Link",
      Rect: [50, 700, 220, 720],
      Border: [0, 0, 0],
      A: {
        Type: "Action",
        S: "URI",
        URI: PDFString.of(`tel:${TEST_PHONE}`),
      },
    })
    p1.node.set(
      PDFName.of("Annots"),
      doc.context.obj([doc.context.register(mailtoAnnot), doc.context.register(telAnnot)]),
    )

    // Page 2: clean page carrying hidden page-level Metadata, PieceInfo, and AA entries.
    const p2 = doc.addPage([595, 842])
    p2.drawText("Helt ren sida utan personuppgifter.", {
      x: 50,
      y: 740,
      size: 12,
      font,
      color: rgb(0, 0, 0),
    })
    const xmpXml = `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:creator><rdf:Seq><rdf:li>Åsa Östlund ${TEST_PNR}</rdf:li></rdf:Seq></dc:creator></rdf:Description></rdf:RDF></x:xmpmeta>`
    const xmpStream = doc.context.stream(new TextEncoder().encode(xmpXml), {
      Type: PDFName.of("Metadata"),
      Subtype: PDFName.of("XML"),
    })
    const xmpRef = doc.context.register(xmpStream)
    p2.node.set(PDFName.of("Metadata"), xmpRef)
    p2.node.set(PDFName.of("PieceInfo"), doc.context.obj({ App: PDFString.of(TEST_EMAIL) }))
    p2.node.set(PDFName.of("AA"), doc.context.obj({ O: PDFString.of(TEST_PHONE) }))

    // Also attach document-level XMP metadata.
    doc.catalog.set(PDFName.of("Metadata"), xmpRef)
    doc.setAuthor(`Åsa Östlund ${TEST_PNR}`)

    const inputBytes = new Uint8Array(await doc.save({ useObjectStreams: false }))

    // Extraction must see both XMP metadata and annotation URIs.
    const extracted = await extractFileText(inputBytes, { fileName: "annot-xmp.pdf" })
    expect(extracted.text).toContain(TEST_EMAIL)
    expect(extracted.text).toContain(TEST_PHONE)
    const xmpEntries = Object.entries(extracted.metadata).filter(([k]) => k.startsWith("xmp:"))
    expect(xmpEntries.length).toBeGreaterThan(0)
    expect(xmpEntries.map(([, v]) => v).join(" ")).toContain(`Åsa Östlund ${TEST_PNR}`)

    const res = await redactFile(inputBytes, (t) => redact(t), {
      fileName: "annot-xmp.pdf",
      verify: true,
    })
    expect(res.verified).toBe(false)
    expect(res.verification.state).toBe("unverified")
    expect(res.verificationLeaks).toEqual([])
    expect(res.redactedPages).toContain(1)

    // Verify clean copied page 2 had Annots, AA, Metadata, PieceInfo, and B stripped.
    const outDoc = await PDFDocument.load(res.bytes)
    const outPage2 = outDoc.getPage(1)
    expect(outPage2.node.get(PDFName.of("Annots"))).toBeUndefined()
    expect(outPage2.node.get(PDFName.of("AA"))).toBeUndefined()
    expect(outPage2.node.get(PDFName.of("Metadata"))).toBeUndefined()
    expect(outPage2.node.get(PDFName.of("PieceInfo"))).toBeUndefined()
    expect(outPage2.node.get(PDFName.of("B"))).toBeUndefined()

    const leakCheck = await verifyRedactedFile(res.bytes, "pdf", [
      TEST_PNR,
      TEST_PHONE,
      TEST_EMAIL,
      "Åsa Östlund",
    ])
    expect(leakCheck.verified).toBe(false)
    expect(leakCheck.verification.state).toBe("unverified")
    expect(leakCheck.leaks).toEqual([])
  })

  it("verifyRedactedFile detects UTF-16BE encoded Swedish secrets at both even and odd byte alignments", async () => {
    const secret = "Åsa Östlund 19900101-2385"
    for (const padPrefix of ["", "X"]) {
      const doc = await PDFDocument.create()
      const font = await doc.embedFont(StandardFonts.Helvetica)
      const page = doc.addPage([400, 400])
      page.drawText("Clean page body", { x: 40, y: 300, size: 12, font })
      const baseBytes = new Uint8Array(await doc.save({ useObjectStreams: false }))

      // Append a raw UTF-16BE comment containing the Swedish secret (simulating unparsed UTF-16BE metadata).
      const prefix = new TextEncoder().encode(`\n% ${padPrefix}`)
      const payload = encodeUtf16Be(secret)
      const combined = new Uint8Array(baseBytes.byteLength + prefix.byteLength + payload.byteLength)
      combined.set(baseBytes, 0)
      combined.set(prefix, baseBytes.byteLength)
      combined.set(payload, baseBytes.byteLength + prefix.byteLength)

      const check = await verifyRedactedFile(combined, "pdf", [secret])
      expect(check.verified).toBe(false)
      expect(check.leaks).toContain(secret)
    }
  })
})

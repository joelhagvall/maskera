import { redact } from "@maskera/core"
import { createCanvas } from "@napi-rs/canvas"
import { unzipSync, zipSync } from "fflate"
import { degrees, PDFDocument, rgb, StandardFonts } from "pdf-lib"
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs"
import { describe, expect, it } from "vitest"
import { extractFileText, redactFile, restoreFile } from "../src/index"
import { unzipSafely } from "../src/xml"

const enc = new TextEncoder()
const dec = new TextDecoder()

// Official Skatteverket / PTS / RFC 2606 synthetic test identifiers.
const TEST_PNR = "19900101-2385"
const TEST_PHONE = "070-174 06 58"
const TEST_EMAIL = "anna.testsson@example.com"

describe("@maskera/files adversarial stress suite", () => {
  it("covers 100% of visual PII pixels across proportional fonts, rotations (90/180/270), and non-zero CropBox", async () => {
    const docFull = await PDFDocument.create()
    const docPiiOnly = await PDFDocument.create()
    const helvF = await docFull.embedFont(StandardFonts.Helvetica)
    const helvP = await docPiiOnly.embedFont(StandardFonts.Helvetica)
    const timesF = await docFull.embedFont(StandardFonts.TimesRoman)
    const timesP = await docPiiOnly.embedFont(StandardFonts.TimesRoman)

    const cases: Array<{
      label: string
      prefix: string
      pii: string
      suffix: string
      rot: number
      crop: [number, number, number, number] | null
      serif: boolean
    }> = [
      {
        label: "narrow-prefix-helvetica",
        prefix: "iiiiiiiiiiiiiiiiiiii ",
        pii: TEST_PNR,
        suffix: " WWWWWWWWWWWWWWWWWWWW",
        rot: 0,
        crop: null,
        serif: false,
      },
      {
        label: "wide-prefix-helvetica",
        prefix: "WWWWWWWWWWWWWWWWWWWW ",
        pii: TEST_PNR,
        suffix: " iiiiiiiiiiiiiiiiiiii",
        rot: 0,
        crop: null,
        serif: false,
      },
      {
        label: "narrow-prefix-times",
        prefix: "iiiiiiiiiiiiiiiiiiii ",
        pii: TEST_PNR,
        suffix: " WWWWWWWWWWWWWWWWWWWW",
        rot: 0,
        crop: null,
        serif: true,
      },
      {
        label: "rotated-90",
        prefix: "Roterad text: ",
        pii: TEST_PNR,
        suffix: " slut",
        rot: 90,
        crop: null,
        serif: false,
      },
      {
        label: "rotated-180",
        prefix: "Upp och ner: ",
        pii: TEST_PHONE,
        suffix: " slut",
        rot: 180,
        crop: null,
        serif: false,
      },
      {
        label: "rotated-270",
        prefix: "Sidledes: ",
        pii: TEST_EMAIL,
        suffix: " slut",
        rot: 270,
        crop: null,
        serif: false,
      },
      {
        label: "cropbox-offset",
        prefix: "Beskuren sida: ",
        pii: TEST_PNR,
        suffix: " slut",
        rot: 0,
        crop: [60, 120, 480, 600],
        serif: false,
      },
    ]

    for (const c of cases) {
      const pF = docFull.addPage([595, 842])
      const pP = docPiiOnly.addPage([595, 842])
      if (c.rot) {
        pF.setRotation(degrees(c.rot))
        pP.setRotation(degrees(c.rot))
      }
      if (c.crop) {
        pF.setCropBox(c.crop[0], c.crop[1], c.crop[2], c.crop[3])
        pP.setCropBox(c.crop[0], c.crop[1], c.crop[2], c.crop[3])
      }
      const fF = c.serif ? timesF : helvF
      const fP = c.serif ? timesP : helvP
      const prefixW = fF.widthOfTextAtSize(c.prefix, 14)
      pF.drawText(`${c.prefix}${c.pii}${c.suffix}`, {
        x: 100,
        y: 400,
        size: 14,
        font: fF,
        color: rgb(0, 0, 0),
      })
      // Reference page renders ONLY the PII in pure red at its exact pixel position.
      pP.drawText(c.pii, {
        x: 100 + prefixW,
        y: 400,
        size: 14,
        font: fP,
        color: rgb(1, 0, 0),
      })
    }

    const fullBytes = new Uint8Array(await docFull.save())
    const piiOnlyBytes = new Uint8Array(await docPiiOnly.save())

    // Redact with bright green boxes (no text labels) so every covered pixel is measurable.
    const redacted = await redactFile(fullBytes, (t) => redact(t), {
      fileName: "pixel-stress.pdf",
      pdfStyle: { fillColor: "#00ff00", showLabels: false, scale: 2 },
    })
    expect(redacted.verified).toBe(false)
    expect(redacted.verification.state).toBe("unverified")
    expect(redacted.verificationLeaks).toEqual([])

    const taskRef = pdfjs.getDocument({ data: piiOnlyBytes.slice(), verbosity: 0 })
    const taskOut = pdfjs.getDocument({ data: redacted.bytes.slice(), verbosity: 0 })
    try {
      const refDoc = await taskRef.promise
      const outDoc = await taskOut.promise
      for (let i = 0; i < cases.length; i++) {
        const refPage = await refDoc.getPage(i + 1)
        const outPage = await outDoc.getPage(i + 1)
        const vpRef = refPage.getViewport({ scale: 2 })
        const vpOut = outPage.getViewport({ scale: 2 })
        const cRef = createCanvas(Math.ceil(vpRef.width), Math.ceil(vpRef.height))
        const cOut = createCanvas(Math.ceil(vpOut.width), Math.ceil(vpOut.height))
        await refPage.render({
          canvasContext: cRef.getContext("2d") as unknown as CanvasRenderingContext2D,
          viewport: vpRef,
          canvas: cRef as unknown as HTMLCanvasElement,
        }).promise
        await outPage.render({
          canvasContext: cOut.getContext("2d") as unknown as CanvasRenderingContext2D,
          viewport: vpOut,
          canvas: cOut as unknown as HTMLCanvasElement,
        }).promise

        const imgRef = cRef.getContext("2d").getImageData(0, 0, cRef.width, cRef.height).data
        const imgOut = cOut.getContext("2d").getImageData(0, 0, cOut.width, cOut.height).data
        let totalPiiPixels = 0
        let leakedPixels = 0
        const len = Math.min(imgRef.length, imgOut.length)
        for (let px = 0; px < len; px += 4) {
          const r1 = imgRef[px] ?? 0
          const g1 = imgRef[px + 1] ?? 0
          const b1 = imgRef[px + 2] ?? 0
          if (r1 > 150 && g1 < 100 && b1 < 100) {
            totalPiiPixels += 1
            const r2 = imgOut[px] ?? 0
            const g2 = imgOut[px + 1] ?? 0
            const b2 = imgOut[px + 2] ?? 0
            if (!(g2 > 200 && r2 < 50 && b2 < 50)) {
              leakedPixels += 1
            }
          }
        }
        expect(totalPiiPixels, `${cases[i]?.label} must render PII pixels`).toBeGreaterThan(200)
        expect(leakedPixels, `${cases[i]?.label} had uncovered PII pixels`).toBe(0)
      }
    } finally {
      await taskRef.destroy()
      await taskOut.destroy()
    }
  }, 15_000)

  it("redacts AcroForm interactive PDF fields and strips them completely", async () => {
    const doc = await PDFDocument.create()
    const page = doc.addPage([595, 842])
    const form = doc.getForm()
    const field = form.createTextField("patient.pnr")
    field.setText(TEST_PNR)
    field.addToPage(page, { x: 50, y: 700, width: 220, height: 28 })

    const bytes = new Uint8Array(await doc.save())
    const res = await redactFile(bytes, (t) => redact(t), {
      fileName: "acroform.pdf",
      pdfStyle: { scale: 1.5 },
    })

    expect(res.verified).toBe(false)
    expect(res.verification.state).toBe("unverified")
    expect(res.verificationLeaks).toEqual([])
    expect(res.redactedPages).toEqual([1])
    const after = await extractFileText(res.bytes)
    expect(after.text).not.toContain(TEST_PNR)
  })

  it("redacts DOCX clickable mailto hyperlinks in _rels and w:instrText field instructions", async () => {
    const docx = zipSync({
      "[Content_Types].xml": enc.encode(
        '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>',
      ),
      "word/document.xml": enc.encode(`<?xml version="1.0"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <w:body>
    <w:p>
      <w:r><w:instrText xml:space="preserve"> HYPERLINK "mailto:${TEST_EMAIL}" </w:instrText></w:r>
      <w:hyperlink r:id="rId1"><w:r><w:t>${TEST_EMAIL}</w:t></w:r></w:hyperlink>
    </w:p>
  </w:body>
</w:document>`),
      "word/_rels/document.xml.rels": enc.encode(`<?xml version="1.0"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="mailto:${TEST_EMAIL}" TargetMode="External"/>
</Relationships>`),
    })

    const res = await redactFile(docx, (t) => redact(t), { fileName: "mailto.docx" })
    expect(res.verified).toBe(false)
    expect(res.verification.state).toBe("unverified")
    expect(res.verificationLeaks).toEqual([])
    expect(res.metadataCleared).toContain("word/document.xml:w:instrText")
    expect(res.metadataCleared).toContain("word/_rels/document.xml.rels:Target")
  })

  it("redacts XLSX sheet tab names (valid Excel syntax) and _rels external hyperlinks", async () => {
    const xlsx = zipSync({
      "[Content_Types].xml": enc.encode(
        '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>',
      ),
      "xl/workbook.xml": enc.encode(
        `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheets><sheet name="Kund ${TEST_PNR}" sheetId="1" r:id="rId1"/><sheet name="Kopia ${TEST_PNR}" sheetId="2" r:id="rId2"/></sheets></workbook>`,
      ),
      "xl/worksheets/sheet1.xml": enc.encode(
        `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Pnr &amp; tel: ${TEST_PNR} &lt;${TEST_PHONE}&gt;</t></is></c></row></sheetData></worksheet>`,
      ),
      "xl/worksheets/_rels/sheet1.xml.rels": enc.encode(
        `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="mailto:${TEST_EMAIL}" TargetMode="External"/></Relationships>`,
      ),
    })

    const res = await redactFile(xlsx, (t) => redact(t), { fileName: "tabs.xlsx" })
    expect(res.verified).toBe(false)
    expect(res.verification.state).toBe("unverified")
    expect(res.verificationLeaks).toEqual([])
    expect(res.metadataCleared).toContain("xl/workbook.xml:sheetName")
    expect(res.metadataCleared).toContain("xl/worksheets/_rels/sheet1.xml.rels:Target")

    // Verify sanitized Excel sheet names contain no forbidden `[ ]` characters and <= 31 chars.
    const outArchive = unzipSync(res.bytes)
    const wbXml = dec.decode(outArchive["xl/workbook.xml"])
    const names = [...wbXml.matchAll(/\bname="([^"]+)"/g)].map((m) => m[1] ?? "")
    expect(names).toHaveLength(2)
    for (const name of names) {
      expect(name.length).toBeLessThanOrEqual(31)
      expect(name).not.toMatch(/[\\/?*[\]:]/)
      expect(name).not.toContain(TEST_PNR)
    }
  })

  it("handles randomized XML run splits across 40 trials with zero leaks and exact restore", async () => {
    const sentence = `Kund & ombud: ${TEST_PNR}, tel ${TEST_PHONE}, mejl <${TEST_EMAIL}>.`
    // Deterministic PRNG so randomized shuffle runs stay reproducible.
    let seed = 0x5eed1234
    const nextRand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0
      return seed / 0x100000000
    }

    for (let trial = 0; trial < 40; trial++) {
      const cutCount = 2 + Math.floor(nextRand() * 10)
      const cuts = new Set<number>([0, sentence.length])
      for (let c = 0; c < cutCount; c++) {
        cuts.add(1 + Math.floor(nextRand() * (sentence.length - 1)))
      }
      const sorted = [...cuts].sort((a, b) => a - b)
      const runs: string[] = []
      for (let i = 0; i < sorted.length - 1; i++) {
        const piece = sentence
          .slice(sorted[i], sorted[i + 1])
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
        runs.push(`<w:r><w:t xml:space="preserve">${piece}</w:t></w:r>`)
      }

      const docx = zipSync({
        "word/document.xml": enc.encode(
          `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p>${runs.join("")}</w:p></w:body></w:document>`,
        ),
      })

      const res = await redactFile(docx, (t) => redact(t), { fileName: `trial-${trial}.docx` })
      expect(res.verified).toBe(false)
      expect(res.verification.state, `trial ${trial} leaked`).toBe("unverified")
      expect(res.totalRedactions, `trial ${trial} missed a span`).toBe(3)

      const restored = await restoreFile(res.bytes, (tok) => res.map[tok] ?? tok, {
        fileName: `trial-${trial}.docx`,
      })
      const restoredText = (await extractFileText(restored.bytes)).text
      expect(restoredText, `trial ${trial} restore mismatch`).toBe(sentence)
    }
  })

  it("rejects corrupt PDFs and zip bombs cleanly without OOM", async () => {
    await expect(
      redactFile(enc.encode("%PDF-1.7\ncorrupted-body"), (t) => redact(t), {
        fileName: "broken.pdf",
      }),
    ).rejects.toThrow(/invalid pdf/i)

    // Craft a ZIP with >2,000 entries to verify zip-bomb entry cap triggers immediately.
    const manyEntries: Record<string, Uint8Array> = {}
    for (let i = 0; i < 2_050; i++) {
      manyEntries[`f${i}.txt`] = enc.encode("x")
    }
    const bombZip = zipSync(manyEntries, { level: 9 })
    expect(() => unzipSafely(bombZip)).toThrow(/max allowed entry count/i)

    // Craft a high-ratio zip bomb (12 MiB zeros compressed to ~12 KiB, >200:1 ratio).
    const zeros = new Uint8Array(12 * 1024 * 1024)
    const ratioBombZip = zipSync({ "word/document.xml": zeros }, { level: 9 })
    expect(ratioBombZip.byteLength).toBeLessThan(64 * 1024)
    expect(() => unzipSafely(ratioBombZip)).toThrow(/max (?:compression|decompression) ratio/i)
  })

  it("handles a 24-page mixed PII/clean PDF quickly with zero leaks and clean vector pages preserved", async () => {
    const doc = await PDFDocument.create()
    const font = await doc.embedFont(StandardFonts.Helvetica)
    for (let i = 0; i < 24; i++) {
      const p = doc.addPage([595, 842])
      if (i % 3 === 0) {
        p.drawText(`Sida ${i + 1}: ${TEST_PNR} och ${TEST_EMAIL}`, {
          x: 50,
          y: 740,
          size: 12,
          font,
          color: rgb(0, 0, 0),
        })
      } else {
        p.drawText(`Sida ${i + 1}: Allmanna villkor utan personuppgifter.`, {
          x: 50,
          y: 740,
          size: 12,
          font,
          color: rgb(0, 0, 0),
        })
      }
    }

    const bytes = new Uint8Array(await doc.save())
    const res = await redactFile(bytes, (t) => redact(t), {
      fileName: "mixed-24.pdf",
      pdfStyle: { scale: 1.5 },
    })

    expect(res.totalPages).toBe(24)
    expect(res.redactedPages).toEqual([1, 4, 7, 10, 13, 16, 19, 22])
    expect(res.totalRedactions).toBe(16)
    expect(res.verified).toBe(false)
    expect(res.verification.state).toBe("unverified")
    expect(res.verificationLeaks).toEqual([])

    const after = await extractFileText(res.bytes)
    expect(after.text).not.toContain(TEST_PNR)
    expect(after.text).not.toContain(TEST_EMAIL)
    expect(after.text).toContain("Sida 2: Allmanna villkor utan personuppgifter.")
  })
})

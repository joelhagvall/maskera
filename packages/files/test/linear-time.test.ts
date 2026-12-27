import { redact } from "@maskera/core"
import { strFromU8, unzipSync, zipSync } from "fflate"
import { PDFDocument, PDFName } from "pdf-lib"
import { describe, expect, it } from "vitest"
import { extractFileText, redactFile } from "../src/index"
import {
  extractXmlTextContainers,
  redactXmlAttributes,
  redactXmlLeafElements,
  scrubXmlElementAttrs,
} from "../src/xml"

const passthrough = (text: string) => ({
  text,
  redactions: [],
  map: {},
  restore: (s: string) => s,
})

/** Quadratic scanners need 20 s at 400 KB, linear ones a few ms. */
const SIZES = [25_000, 100_000, 400_000]

/** Grows the input so a quadratic or cubic regression fails early instead of hanging. */
async function expectLinear(unit: string, run: (xml: string) => unknown) {
  for (const size of SIZES) {
    const xml = unit.repeat(Math.ceil(size / unit.length))
    const started = performance.now()
    await run(xml)
    const elapsed = performance.now() - started
    expect(elapsed, `${size} chars of ${unit}`).toBeLessThan(500)
  }
}

describe("XML scanners stay linear on unclosed markup", () => {
  it("extractXmlTextContainers with text tags that never close", () =>
    expectLinear("<w:t>", (xml) => extractXmlTextContainers(`<w:p>${xml}`, "w:p", ["w:t"])))

  it("scrubXmlElementAttrs with tags that never close", () =>
    expectLinear("<a", (xml) => scrubXmlElementAttrs(xml, "a", ["x"])))

  it("redactXmlAttributes with tags that never close", () =>
    expectLinear("<a", (xml) =>
      redactXmlAttributes(`${xml} x=`, [{ tag: "a", attr: "x" }], passthrough),
    ))

  it("redactXmlLeafElements with tags that never close", async () => {
    await expectLinear("<a ", (xml) => redactXmlLeafElements(xml, passthrough))
    await expectLinear("<a ", (xml) => redactXmlLeafElements(xml, passthrough, /^a$/))
  })
})

describe("whole files stay linear on malformed parts", () => {
  it("XLSX workbook with sheet tags that never close", async () => {
    const enc = new TextEncoder()
    await expectLinear("<sheet ", (xml) =>
      redactFile(
        zipSync({
          "[Content_Types].xml": enc.encode("<Types/>"),
          "xl/workbook.xml": enc.encode(`<workbook><sheets>${xml}`),
          "xl/worksheets/sheet1.xml": enc.encode("<worksheet><sheetData/></worksheet>"),
        }),
        passthrough,
        { fileName: "a.xlsx", verify: false },
      ),
    )
  })

  // Real detectors and verification, so every scanner on the shipped path runs.
  it.each([
    ["values outside any cell", "<v>1234567890</v>"],
    ["cells that share one formula and close tag", "<c><c><v>1234567890</v>", "<f></c>"],
    ["value tags that never close", "<v 1234567890"],
    ["cells that never close", "<c><c><v>1234567890</v>"],
    ["cached strings that never close", '<c t="str" 1234567890'],
    ["formulas that never close", "<f 1234567890"],
  ])("XLSX worksheet with %s", async (_name, unit, end = "") => {
    const enc = new TextEncoder()
    await expectLinear(unit, (xml) =>
      redactFile(
        zipSync({
          "[Content_Types].xml": enc.encode("<Types/>"),
          "xl/workbook.xml": enc.encode('<workbook><sheets><sheet name="A"/></sheets></workbook>'),
          "xl/worksheets/sheet1.xml": enc.encode(`<worksheet><sheetData>${xml}${end}`),
        }),
        (text) => redact(text),
        { fileName: "a.xlsx", verify: true },
      ).catch(() => undefined),
    )
  })

  it("DOCX verification with tags that never close", async () => {
    const enc = new TextEncoder()
    await expectLinear('<w:bookmarkStart w:name="1234567890', (xml) =>
      redactFile(
        zipSync({
          "[Content_Types].xml": enc.encode("<Types/>"),
          "word/document.xml": enc.encode(`<w:document><w:body>${xml}`),
        }),
        (text) => redact(text),
        { fileName: "a.docx", verify: true },
      ),
    )
  })

  it("XLSX numeric cells are still masked and cached strings still read", async () => {
    const enc = new TextEncoder()
    const file = zipSync({
      "[Content_Types].xml": enc.encode("<Types/>"),
      "xl/workbook.xml": enc.encode('<workbook><sheets><sheet name="A"/></sheets></workbook>'),
      "xl/worksheets/sheet1.xml": enc.encode(
        '<worksheet><sheetData><row r="1"><c r="A1"><v>199001012385</v></c>' +
          '<c r="B1"><v>42</v></c><c r="C1" t="str"><f>A2</f><v>anna.testsson@example.com</v></c>' +
          "</row></sheetData></worksheet>",
      ),
    })
    const before = await extractFileText(file, { fileName: "a.xlsx" })
    expect(before.text).toContain("anna.testsson@example.com")
    const { bytes } = await redactFile(file, (text) => redact(text), {
      fileName: "a.xlsx",
      verify: true,
    })
    const sheet = strFromU8(unzipSync(bytes)["xl/worksheets/sheet1.xml"] as Uint8Array)
    expect(sheet).not.toContain("199001012385")
    expect(sheet).not.toContain("anna.testsson@example.com")
    expect(sheet).toContain("<v>42</v>")
  })

  it("PDF XMP metadata keeps its values behind comments and hyphen runs", async () => {
    const doc = await PDFDocument.create()
    doc.addPage()
    const xmp = [
      '<x:xmpmeta xmlns:x="adobe:ns:meta/"><!-- hidden --><dc:creator>Anna Testsson</dc:creator>',
      `<rdf:li note="Provgatan 1">${"a-".repeat(100_000)}</rdf:li></x:xmpmeta>`,
      "<!--".repeat(50_000),
    ].join("")
    const stream = doc.context.stream(new TextEncoder().encode(xmp), {
      Type: "Metadata",
      Subtype: "XML",
    })
    doc.catalog.set(PDFName.of("Metadata"), doc.context.register(stream))
    const bytes = await doc.save()

    const started = performance.now()
    const { metadata } = await extractFileText(bytes, { fileName: "a.pdf" })
    expect(performance.now() - started).toBeLessThan(1_500)
    const values = JSON.stringify(metadata)
    expect(values).toContain("Anna Testsson")
    expect(values).toContain("Provgatan 1")
    expect(values).not.toContain("hidden")
  })
})

describe("redactXmlLeafElements matches the reference regex", () => {
  const leafRe = /<([A-Za-z_][\w:.-]*)(?:\s[^>/]*)?>([^<]+)<\/\1>/g
  const parts = ["<a>", "<a ", "<b>", "</a>", "</b>", "<", ">", "/", "a", " ", "&amp;"]

  it("on 5,000 seeded fragments of broken and valid markup", async () => {
    let seed = 0x5eed_0001
    const next = (max: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return Math.floor((seed / 0x1_0000_0000) * max)
    }
    let withLeaves = 0
    for (let i = 0; i < 5_000; i++) {
      let xml = ""
      for (let k = 3 + next(14); k > 0; k--) xml += parts[next(parts.length)]
      const expected = [...xml.matchAll(leafRe)]
        .map((m) => (m[2] as string).replaceAll("&amp;", "&"))
        .filter((text) => text.trim())
      let seen: string[] = []
      await redactXmlLeafElements(xml, (text) => {
        seen = text.split("\n\n")
        return { text, redactions: [] }
      })
      expect(seen, xml).toEqual([...new Set(expected)])
      if (expected.length > 0) withLeaves++
    }
    expect(withLeaves).toBeGreaterThan(200)
  })
})

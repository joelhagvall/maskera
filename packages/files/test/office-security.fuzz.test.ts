import { redact, restore } from "@maskera/core"
import { unzipSync, zipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { extractFileText, redactFile, restoreFile, verifyRedactedFile } from "../src/index"
import { escapeXml } from "../src/xml"

function createRng(seed: number) {
  let s = seed >>> 0
  return {
    next(): number {
      s = (s + 0x6d2b79f5) | 0
      let t = Math.imul(s ^ (s >>> 15), 1 | s)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 0x100000000
    },
    int(min: number, max: number): number {
      return min + Math.floor(this.next() * (max - min + 1))
    },
    pick<T>(items: readonly T[]): T {
      return items[this.int(0, items.length - 1)] as T
    },
  }
}

const enc = new TextEncoder()
const dec = new TextDecoder()

// Official Skatteverket, PTS, and RFC 2606 synthetic test identifiers.
const PNRS = ["19900101-2385", "19850601-2387", "19781101-2397", "19991201-2391"]
const PHONES = ["070-174 06 58", "070-174 06 05", "+46 70 174 06 58"]
const EMAILS = ["anna.testsson@example.com", "erik.lind@example.org", "maria.ek@example.net"]
const DOLLAR_TRAPS = ["$&", "$1", "$2", "$`", "$'", "$$", "$&$1"]

describe("@maskera/files Round-2 adversarial Office security fuzzing (2,000+ cases)", () => {
  it("prevents $-pattern PII re-injection and single-quote attribute bypasses in DOCX (1,000 cases)", async () => {
    const rng = createRng(0x2026_0001)

    for (let i = 0; i < 1_000; i++) {
      const pnr = rng.pick(PNRS)
      const phone = rng.pick(PHONES)
      const email = rng.pick(EMAILS)
      const trap = rng.pick(DOLLAR_TRAPS)
      const q = i % 2 === 0 ? "'" : '"'
      const author = `Anna Testsson ${i}`
      const customSecret = `HemligKund${i}`

      const attrTrap = q === "'" ? escapeXml(trap) : trap.replace(/"/g, "&quot;")
      const docx = zipSync({
        "[Content_Types].xml": enc.encode(
          '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>',
        ),
        "word/document.xml": enc.encode(
          `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>
      <w:ins w:id="1" w:author=${q}${author}${q}>
        <w:r><w:t>Kund ${pnr} ring ${phone}</w:t></w:r>
      </w:ins>
      <w:r><w:instrText>HYPERLINK "mailto:${email}?ref=${escapeXml(trap)}"</w:instrText></w:r>
    </w:p>
  </w:body>
</w:document>`,
        ),
        "word/_rels/document.xml.rels": enc.encode(
          `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target=${q}mailto:${email}?note=${attrTrap}${q} TargetMode=${q}External${q}/>
</Relationships>`,
        ),
        "docProps/custom.xml": enc.encode(
          `<?xml version="1.0" encoding="UTF-8"?>
<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/custom-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">
  <property fmtid="{D5CDD505-2E9C-101B-9397-08002B2CF9AE}" pid="2" name="Client"><vt:lpwstr>${customSecret}</vt:lpwstr></property>
</Properties>`,
        ),
      })

      const res = await redactFile(docx, (t) => redact(t), { fileName: `sec-${i}.docx` })
      expect(res.verified).toBe(false)
      expect(res.verification.state).toBe("unverified")
      expect(res.verificationLeaks).toEqual([])

      const allXml = Object.values(unzipSync(res.bytes))
        .map((buf) => dec.decode(buf))
        .join("\n")
      expect(allXml).not.toContain(pnr)
      expect(allXml).not.toContain(phone)
      expect(allXml).not.toContain(email)
      expect(allXml).not.toContain(author)
      expect(allXml).not.toContain(customSecret)

      const leakCheck = await verifyRedactedFile(res.bytes, "docx", [
        pnr,
        phone,
        email,
        author,
        customSecret,
      ])
      expect(leakCheck.verified).toBe(false)
      expect(leakCheck.verification.state).toBe("unverified")
    }
  })

  it("prevents $-pattern injection and single-quote attribute bypasses in XLSX sheet names, formulas, and rels (800 cases)", async () => {
    const rng = createRng(0x2026_0002)

    for (let i = 0; i < 800; i++) {
      const pnr = rng.pick(PNRS)
      const email = rng.pick(EMAILS)
      const trap = rng.pick(DOLLAR_TRAPS)
      const q = i % 2 === 0 ? "'" : '"'

      const attrTrap = q === "'" ? escapeXml(trap) : trap.replace(/"/g, "&quot;")
      const xlsx = zipSync({
        "[Content_Types].xml": enc.encode(
          '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>',
        ),
        "xl/workbook.xml": enc.encode(
          `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheets><sheet name=${q}${attrTrap} ${pnr}${q} sheetId="1"/></sheets></workbook>`,
        ),
        "xl/worksheets/sheet1.xml": enc.encode(
          `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t=${q}str${q}><f>"x"</f><v>Kontakt ${email}</v></c></row></sheetData></worksheet>`,
        ),
        "xl/worksheets/_rels/sheet1.xml.rels": enc.encode(
          `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target=${q}mailto:${email}?t=${attrTrap}${q} TargetMode=${q}External${q}/></Relationships>`,
        ),
      })

      const res = await redactFile(xlsx, (t) => redact(t), { fileName: `sec-${i}.xlsx` })
      expect(res.verified).toBe(false)
      expect(res.verification.state).toBe("unverified")
      expect(res.verificationLeaks).toEqual([])

      const allXml = Object.values(unzipSync(res.bytes))
        .map((buf) => dec.decode(buf))
        .join("\n")
      expect(allXml).not.toContain(pnr)
      expect(allXml).not.toContain(email)
    }
  })

  it("restores Swedish-letter placeholders (Å/Ä/Ö) across text, DOCX, and XLSX (200 cases)", async () => {
    const map: Record<string, string> = {
      "[LÄGENHETSNUMMER_1]": "lgh 1204",
      "[HÄLSODATA_1]": "Astma",
      "[ÖVRIGT_2]": "Kod-42",
    }
    const tokens = Object.keys(map)

    for (let i = 0; i < 200; i++) {
      const token = tokens[i % tokens.length] as string
      const original = map[token] as string

      // Plain text
      const txtRestored = await restoreFile(enc.encode(`Fält: ${token}`), (t) => restore(t, map), {
        fileName: "sv.txt",
      })
      expect(txtRestored.restoredCount).toBe(1)
      expect(dec.decode(txtRestored.bytes)).toBe(`Fält: ${original}`)

      // DOCX
      const docx = zipSync({
        "[Content_Types].xml": enc.encode(
          '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>',
        ),
        "word/document.xml": enc.encode(
          `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Fält: ${token}</w:t></w:r></w:p></w:body></w:document>`,
        ),
      })
      const docxRestored = await restoreFile(docx, (t) => restore(t, map), { fileName: "sv.docx" })
      expect(docxRestored.restoredCount).toBe(1)
      const docxText = await extractFileText(docxRestored.bytes, { fileName: "sv.docx" })
      expect(docxText.text).toContain(original)

      // XLSX
      const xlsx = zipSync({
        "[Content_Types].xml": enc.encode(
          '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>',
        ),
        "xl/workbook.xml": enc.encode(
          '<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheets><sheet name="S1" sheetId="1"/></sheets></workbook>',
        ),
        "xl/sharedStrings.xml": enc.encode(
          `<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="1" uniqueCount="1"><si><t>Fält: ${token}</t></si></sst>`,
        ),
      })
      const xlsxRestored = await restoreFile(xlsx, (t) => restore(t, map), { fileName: "sv.xlsx" })
      expect(xlsxRestored.restoredCount).toBe(1)
      const xlsxText = await extractFileText(xlsxRestored.bytes, { fileName: "sv.xlsx" })
      expect(xlsxText.text).toContain(original)
    }
  })
})

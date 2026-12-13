import { redact, restore } from "@maskera/core"
import { unzipSync, zipSync } from "fflate"
import { describe, expect, it } from "vitest"
import {
  detectFileFormat,
  extractFileText,
  redactFile,
  restoreFile,
  verifyRedactedFile,
} from "../src/index"
import {
  applyXmlContainerReplacements,
  escapeXml,
  extractXmlTextContainers,
  scrubXmlMetadata,
  unescapeXml,
  unzipSafely,
} from "../src/xml"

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
      const idx = this.int(0, items.length - 1)
      return items[idx] as T
    },
    bool(p = 0.5): boolean {
      return this.next() < p
    },
  }
}

const enc = new TextEncoder()
const dec = new TextDecoder()

// Official Skatteverket, PTS, and RFC 2606 synthetic test identifiers.
const SYNTHETIC_PNRS = [
  "19900101-2385",
  "19850601-2387",
  "19781101-2397",
  "19991201-2391",
  "20020301-2398",
]
const SYNTHETIC_PHONES = ["070-174 06 58", "070-174 06 05", "+46 70 174 06 58", "08-465 004 10"]
const SYNTHETIC_EMAILS = [
  "anna.testsson@example.com",
  "erik.lind@example.org",
  "maria.ek@example.net",
  "karl.svensson@example.test",
]
const HOSTILE_FRAGMENTS = [
  "",
  " ",
  "  leading & trailing  ",
  '<tag attr="x">',
  "a & b < c > d 'e' \"f\"",
  "$1 $& $$ $` $'",
  "[PERSONNUMMER_1] [EPOST_9]",
  "åäö ÅÄÖ € §",
  "&#x41; &#65; &amp;lt; &quot;",
  "&#99999999; &#x110000; &#xFFFFFFFF; &#0;",
  "line1\nline2\tcol",
  "null\u0000ctrl\u0007bell\u000bvt",
]

function randomString(rng: ReturnType<typeof createRng>, maxLen: number): string {
  const alphabet = "abcXYZ123456789åäöÅÄÖ&<>\"'[];#x$ \t\n\r\u0000\u0007"
  const len = rng.int(0, maxLen)
  let out = ""
  for (let i = 0; i < len; i++) {
    out += alphabet[rng.int(0, alphabet.length - 1)]
  }
  return out
}

function splitIntoRandomRuns(
  rng: ReturnType<typeof createRng>,
  text: string,
  maxRuns: number,
): string[] {
  if (text.length <= 1) return [text]
  const cuts = new Set<number>()
  const numCuts = rng.int(0, Math.min(maxRuns - 1, text.length - 1))
  for (let i = 0; i < numCuts; i++) {
    cuts.add(rng.int(1, text.length - 1))
  }
  const sorted = [0, ...[...cuts].sort((a, b) => a - b), text.length]
  const parts: string[] = []
  for (let i = 0; i < sorted.length - 1; i++) {
    parts.push(text.slice(sorted[i], sorted[i + 1]))
  }
  return parts
}

describe("@maskera/files property & fuzz invariants (12,000+ cases)", () => {
  it("unescapeXml and escapeXml are total and roundtrip legal XML 1.0 text (4,000 cases)", () => {
    const rng = createRng(0xf11e_0001)
    const stripIllegalXml10 = (s: string) =>
      [...s]
        .filter((ch) => {
          const c = ch.charCodeAt(0)
          return c >= 0x20 || c === 0x09 || c === 0x0a || c === 0x0d
        })
        .join("")

    for (let i = 0; i < 4_000; i++) {
      const sample =
        i < HOSTILE_FRAGMENTS.length
          ? (HOSTILE_FRAGMENTS[i] as string)
          : rng.pick(HOSTILE_FRAGMENTS) + randomString(rng, 40)

      // unescapeXml must never throw even on out-of-range numeric character references.
      const unescaped = unescapeXml(sample)
      expect(typeof unescaped).toBe("string")

      // escapeXml -> unescapeXml is exact for all legal XML 1.0 characters.
      const escaped = escapeXml(sample)
      const hasIllegalControl = [...escaped].some((ch) => {
        const c = ch.charCodeAt(0)
        return c < 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d
      })
      expect(hasIllegalControl).toBe(false)
      expect(unescapeXml(escaped)).toBe(stripIllegalXml10(sample))
    }
  })

  it("XML container extraction and split-run replacement preserve exact text without leaking secrets (3,000 cases)", () => {
    const rng = createRng(0xf11e_0002)

    for (let i = 0; i < 3_000; i++) {
      const pnr = rng.pick(SYNTHETIC_PNRS)
      const email = rng.pick(SYNTHETIC_EMAILS)
      const prefix = rng.pick(["Kund ", "Ärende & <ref>: ", "  ", "ÅÄÖ "])
      const middle = rng.pick([" har ", " / ", " & ", " -> "])
      const suffix = rng.pick([".", " klar", "  ", ""])
      const fullText = `${prefix}${pnr}${middle}${email}${suffix}`

      const runs = splitIntoRandomRuns(rng, fullText, 8)
      const runXml = runs.map((part) => `<w:r><w:t>${escapeXml(part)}</w:t></w:r>`).join("")
      const xml = `<w:document><w:body><w:p>${runXml}</w:p></w:body></w:document>`

      const containers = extractXmlTextContainers(xml, "w:p", ["w:t"])
      expect(containers).toHaveLength(1)
      expect(containers[0]?.text).toBe(fullText)

      const redacted = redact(fullText)
      const spans = redacted.redactions.map((r) => ({
        start: r.start,
        end: r.end,
        replacement: r.replacement,
      }))
      const rewritten = applyXmlContainerReplacements(xml, containers, new Map([[0, spans]]))

      expect(rewritten).not.toContain(pnr)
      expect(rewritten).not.toContain(email)

      const afterContainers = extractXmlTextContainers(rewritten, "w:p", ["w:t"])
      expect(afterContainers[0]?.text).toBe(redacted.text)

      // Metadata scrubbing never leaks the author/title text.
      const metaXml = `<cp:coreProperties><dc:creator>${escapeXml(email)}</dc:creator><dc:title>${escapeXml(pnr)}</dc:title></cp:coreProperties>`
      const scrubbed = scrubXmlMetadata(metaXml, ["dc:creator", "dc:title"])
      expect(scrubbed.xml).not.toContain(email)
      expect(scrubbed.xml).not.toContain(pnr)
      expect(scrubbed.cleared.sort()).toEqual(["dc:creator", "dc:title"])
    }
  })

  it("detectFileFormat is total across random binary payloads and spoofed extensions (2,500 cases)", () => {
    const rng = createRng(0xf11e_0003)
    const exts = ["a.txt", "a.pdf", "a.docx", "a.xlsx", "a.bin", "a.md", "noext", ""]
    const mimes = [
      undefined,
      "text/plain",
      "application/pdf",
      "application/octet-stream",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ]

    for (let i = 0; i < 2_500; i++) {
      const len = rng.int(0, 64)
      const bytes = new Uint8Array(len)
      for (let j = 0; j < len; j++) {
        bytes[j] = rng.int(0, 255)
      }
      const res = detectFileFormat(bytes, rng.pick(exts), rng.pick(mimes))
      expect(["text", "pdf", "docx", "xlsx", "binary"]).toContain(res.format)
      expect(typeof res.mimeType).toBe("string")
    }
  })

  it("rejects every path-traversal and null-byte ZIP archive entry (500 cases)", () => {
    const rng = createRng(0xf11e_0004)
    const badPaths = [
      "../evil.xml",
      "word/../../etc/passwd",
      "/abs/path.xml",
      "\\windows\\evil.xml",
      "word/doc\u0000.xml",
      "a/b/../../../c",
    ]
    for (let i = 0; i < 500; i++) {
      const bad = rng.pick(badPaths)
      const archive = zipSync({ [bad]: enc.encode("x") })
      expect(() => unzipSafely(archive)).toThrow(/unsafe entry path/i)
    }
  })

  it("text, DOCX, and XLSX redaction verifies zero leaks and roundtrips cleanly (2,000 cases)", async () => {
    const rng = createRng(0xf11e_0005)

    // 1,600 randomized UTF-8 text files: redact -> verify -> restore === original
    for (let i = 0; i < 1_600; i++) {
      const pnr = rng.pick(SYNTHETIC_PNRS)
      const phone = rng.pick(SYNTHETIC_PHONES)
      const email = rng.pick(SYNTHETIC_EMAILS)
      const filler = rng.pick(["Hej", "Faktura & moms", "Ärende <123>", "$1 $& $$"])
      const rawText = `${filler} ${pnr} ring ${phone} mejla ${email}`
      const bytes = enc.encode(rawText)

      const res = await redactFile(bytes, (t) => redact(t), { fileName: `doc-${i}.txt` })
      expect(res.format).toBe("text")
      expect(res.verified).toBe(false)
      expect(res.verification.state).toBe("unverified")
      expect(res.verificationLeaks).toEqual([])
      expect(res.redactedText).not.toContain(pnr)
      expect(res.redactedText).not.toContain(phone)
      expect(res.redactedText).not.toContain(email)

      const restored = await restoreFile(res.bytes, (t) => restore(t, res.map), {
        fileName: `doc-${i}.txt`,
      })
      expect(dec.decode(restored.bytes)).toBe(rawText)
    }

    // 200 randomized DOCX files with PII split across runs + comments + metadata
    for (let i = 0; i < 200; i++) {
      const pnr = rng.pick(SYNTHETIC_PNRS)
      const phone = rng.pick(SYNTHETIC_PHONES)
      const email = rng.pick(SYNTHETIC_EMAILS)
      const bodyText = `Kund ${pnr} tel ${phone} epost ${email}`
      const runs = splitIntoRandomRuns(rng, bodyText, 7)
        .map((part) => `<w:r><w:t>${escapeXml(part)}</w:t></w:r>`)
        .join("")

      const docx = zipSync({
        "[Content_Types].xml": enc.encode(
          '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>',
        ),
        "word/document.xml": enc.encode(
          `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p>${runs}</w:p></w:body></w:document>`,
        ),
        "docProps/core.xml": enc.encode(
          `<?xml version="1.0" encoding="UTF-8"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:creator>${escapeXml(email)}</dc:creator></cp:coreProperties>`,
        ),
      })

      const res = await redactFile(docx, (t) => redact(t), { fileName: `f-${i}.docx` })
      expect(res.format).toBe("docx")
      expect(res.verified).toBe(false)
      expect(res.verification.state).toBe("unverified")
      expect(res.verificationLeaks).toEqual([])

      // Verify zero raw secrets survive anywhere in any XML part inside the output ZIP.
      const outParts = unzipSync(res.bytes)
      const allXml = Object.values(outParts)
        .map((buf) => dec.decode(buf))
        .join("\n")
      expect(allXml).not.toContain(pnr)
      expect(allXml).not.toContain(phone)
      expect(allXml).not.toContain(email)

      const restored = await restoreFile(res.bytes, (t) => restore(t, res.map), {
        fileName: `f-${i}.docx`,
      })
      const extracted = await extractFileText(restored.bytes, { fileName: `f-${i}.docx` })
      expect(extracted.text).toContain(pnr)
      expect(extracted.text).toContain(phone)
      expect(extracted.text).toContain(email)
    }

    // 200 randomized XLSX files with split sharedStrings + inline strings + metadata
    for (let i = 0; i < 200; i++) {
      const pnr = rng.pick(SYNTHETIC_PNRS)
      const email = rng.pick(SYNTHETIC_EMAILS)
      const pnrRuns = splitIntoRandomRuns(rng, `Pnr ${pnr}`, 4)
        .map((part) => `<r><t>${escapeXml(part)}</t></r>`)
        .join("")

      const xlsx = zipSync({
        "[Content_Types].xml": enc.encode(
          '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>',
        ),
        "xl/workbook.xml": enc.encode(
          '<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheets><sheet name="S1" sheetId="1"/></sheets></workbook>',
        ),
        "xl/sharedStrings.xml": enc.encode(
          `<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="1" uniqueCount="1"><si>${pnrRuns}</si></sst>`,
        ),
        "xl/worksheets/sheet1.xml": enc.encode(
          `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>${escapeXml(email)}</t></is></c></row></sheetData></worksheet>`,
        ),
        "docProps/core.xml": enc.encode(
          `<?xml version="1.0" encoding="UTF-8"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:creator>${escapeXml(email)}</dc:creator></cp:coreProperties>`,
        ),
      })

      const res = await redactFile(xlsx, (t) => redact(t), { fileName: `s-${i}.xlsx` })
      expect(res.format).toBe("xlsx")
      expect(res.verified).toBe(false)
      expect(res.verification.state).toBe("unverified")
      expect(res.verificationLeaks).toEqual([])

      const check = await verifyRedactedFile(res.bytes, "xlsx", [pnr, email])
      expect(check.verified).toBe(false)
      expect(check.verification.state).toBe("unverified")
      expect(check.leaks).toEqual([])

      const restored = await restoreFile(res.bytes, (t) => restore(t, res.map), {
        fileName: `s-${i}.xlsx`,
      })
      const extracted = await extractFileText(restored.bytes, { fileName: `s-${i}.xlsx` })
      expect(extracted.text).toContain(pnr)
      expect(extracted.text).toContain(email)
    }
  })
})

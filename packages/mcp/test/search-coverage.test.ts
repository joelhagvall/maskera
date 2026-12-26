import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { strToU8, zipSync } from "fflate"
import { PDFDocument, PDFHexString, StandardFonts } from "pdf-lib"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createMaskeraEngine } from "../src/engine"
import { createFileGuard } from "../src/files"
import { readSearchText } from "../src/searchText"
import { createMaskeraMcpServer } from "../src/server"

const TEST_EMAIL = "anna.testsson@example.com"
const NEEDLE = "Handläggare Granskad"
const MIB = 1024 * 1024

/** Bytes without NUL that do not compress, as in a photo stream. */
function filler(size: number): Uint8Array {
  const bytes = new Uint8Array(size)
  let seed = 7
  for (let i = 0; i < size; i++) {
    seed ^= seed << 13
    seed ^= seed >>> 17
    seed ^= seed << 5
    bytes[i] = 1 + ((seed >>> 8) % 255)
  }
  return bytes
}

function docx(text: string, padding = 0): Uint8Array {
  return zipSync({
    "[Content_Types].xml": strToU8(
      '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="bin" ContentType="application/octet-stream"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    ),
    "_rels/.rels": strToU8(
      '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    ),
    "word/document.xml": strToU8(
      `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`,
    ),
    ...(padding ? { "word/media/image1.jpeg": filler(padding) } : {}),
  })
}

async function pdf(text: string, padding = 0): Promise<Uint8Array> {
  const doc = await PDFDocument.create()
  const font = await doc.embedFont(StandardFonts.Helvetica)
  doc.addPage([595, 842]).drawText(text.padEnd(130, "."), { x: 40, y: 780, size: 6, font })
  if (padding) await doc.attach(filler(padding), "foto.bin")
  // Written as plain objects, like most PDFs, so the first kilobyte has no NUL.
  return new Uint8Array(await doc.save({ useObjectStreams: false }))
}

/** Without NUL and compressed parts, so it is also valid UTF-8. */
function asciiPdf(text: string): string {
  const content = `BT /F1 12 Tf 40 700 Td <${Buffer.from(text, "latin1").toString("hex")}> Tj ET`
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
  ]
  const body = objects.map((object, i) => `${i + 1} 0 obj\n${object}\nendobj\n`).join("")
  return `%PDF-1.4\n${body}trailer\n<< /Root 1 0 R /Size 6 >>\n%%EOF`
}

/** Asks for a password: the stored check value matches no empty password. */
async function lockedPdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create()
  doc.addPage([595, 842])
  const value = PDFHexString.of("ab".repeat(32))
  doc.context.trailerInfo.Encrypt = doc.context.register(
    doc.context.obj({ Filter: "Standard", V: 1, R: 2, Length: 40, P: -4, O: value, U: value }),
  )
  doc.context.trailerInfo.ID = doc.context.obj([value, value])
  return new Uint8Array(await doc.save({ useObjectStreams: false }))
}

function padded(head: Uint8Array | string, size: number): Uint8Array {
  const bytes = filler(size)
  bytes.set(typeof head === "string" ? strToU8(head) : head)
  return bytes
}

const OLE = Uint8Array.of(0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0)
const LOCKED_OFFICE = Buffer.concat([OLE, Buffer.from("EncryptedPackage", "utf16le")])

describe("maskera_search_files coverage", () => {
  let root: string
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "maskera-mcp-coverage-"))
  })
  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  async function search(query = NEEDLE) {
    const server = createMaskeraMcpServer({
      engine: createMaskeraEngine({ defaultMode: "rules" }),
      allowedRoots: [root],
    })
    const response = await server.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "maskera_search_files", arguments: { query } },
    })
    const result = response?.result as { structuredContent?: Record<string, unknown> } | undefined
    return result?.structuredContent ?? {}
  }

  it.each([
    ["a DOCX over 64 KiB", "avtal.docx", async () => docx(NEEDLE, 100_000)],
    ["a DOCX over 2 MiB", "bilaga.docx", async () => docx(NEEDLE, 3 * MIB)],
    ["a PDF over 2 MiB", "avtal.pdf", async () => pdf(NEEDLE, 3 * MIB)],
  ])("finds text in %s", async (_, name, build) => {
    writeFileSync(join(root, name), await build())
    const result = await search()
    expect(result.matches).toHaveLength(1)
    expect(result).not.toHaveProperty("unsearched_files")
  })

  it("searches text with a stray control character", async () => {
    writeFileSync(join(root, "export.txt"), `\u0001${"rad\n".repeat(20_000)}${NEEDLE}`)
    expect((await search()).matches).toHaveLength(1)
  })

  it.each([
    ["a CSV named .xlsx", "lista.xlsx", `namn;roll\n${NEEDLE}`],
    ["text named .pdf", "brev.pdf", NEEDLE],
    ["a note that starts like a lock file", "~$anteckning.txt", NEEDLE],
    ["notes that start with a PDF header", "pdf.md", `%PDF-1.7 är en rubrik\n${NEEDLE}`],
    ["a control character and a PDF header", "logg.txt", `\u0001 %PDF- ${NEEDLE}`],
  ])("still searches %s", async (_, name, text) => {
    writeFileSync(join(root, name), text)
    const result = await search()
    expect(result.matches).toHaveLength(1)
    expect(result).not.toHaveProperty("unsearched_files")
  })

  it.each([370, 1010])(
    "reads a PDF after %i bytes of text, without a .pdf name",
    async (length) => {
      const body = Buffer.concat([
        Buffer.from("h".repeat(length)),
        await pdf(NEEDLE),
        Buffer.alloc(1),
      ])
      writeFileSync(join(root, "svar.http"), body)
      expect((await search()).matches).toHaveLength(1)
    },
  )

  it("reads documents whose names look like Office and macOS helper files", async () => {
    writeFileSync(join(root, "~$avtal.docx"), docx(NEEDLE))
    writeFileSync(join(root, "._avtal.pdf"), await pdf(NEEDLE))
    writeFileSync(join(root, "~$brev.pdf"), NEEDLE)
    writeFileSync(join(root, "._lista.xlsx"), NEEDLE)
    expect((await search()).matches).toHaveLength(4)
  })

  it.each([
    ["before.pdf", `${NEEDLE}\n`, ""],
    ["after.pdf", "", `\n${NEEDLE}\n`],
    ["after.md", "", `\n${NEEDLE}\n`],
    ["control.txt", `\u0001${NEEDLE}\n`, ""],
  ])("finds text outside the PDF in %s", async (name, before, after) => {
    writeFileSync(join(root, name), `${before}${asciiPdf("Inne i dokumentet")}${after}`)
    expect((await search()).matches).toHaveLength(1)
    expect((await search("Inne i")).matches).toHaveLength(1)
  })

  it.each([
    ["\u00ff\u00fe", "bom.bin"],
    ["\u00d0\u00cf\u0011\u00e0", "ole.pdf"],
  ])("reads a PDF after the first bytes of another format (%j)", async (start, name) => {
    writeFileSync(join(root, name), Buffer.from(`${start}${asciiPdf(NEEDLE)}`, "latin1"))
    expect((await search()).matches).toHaveLength(1)
  })

  it("reads a large DOCX under another name", async () => {
    writeFileSync(join(root, "avtal.docx.bak"), docx(NEEDLE, 100_000))
    expect((await search()).matches).toHaveLength(1)
  })

  it("searches every small UTF-8 file, whatever its name and first bytes", async () => {
    const starts = [
      "",
      "%PDF-1.4\n",
      "PK\u0003\u0004",
      "PK word/",
      "\ufeff",
      "\u0001",
      "\u001b[0m",
      "{\\rtf1",
    ]
    const names = ["txt", "pdf", "docx", "xlsx", "bin", "png", "zip", "csv"]
    for (const [i, start] of starts.entries()) {
      for (const name of names) {
        for (const size of [0, 1500, 70_000]) {
          writeFileSync(
            join(root, `${i}-${size}.${name}`),
            `${start}${"å\n".repeat(size / 2)}${NEEDLE}`,
          )
        }
      }
    }
    const paths = new Set<string>()
    const found = await createFileGuard([root]).searchFiles(NEEDLE, { maxMatches: 200 })
    for (const match of found.matches) paths.add(match.path)
    const missed: string[] = []
    for (const i of starts.keys()) {
      for (const name of names) {
        for (const size of [0, 1500, 70_000]) {
          if (!paths.has(`${i}-${size}.${name}`)) missed.push(`${i}-${size}.${name}`)
        }
      }
    }
    expect(missed).toEqual([])
  })

  it("lets other work in between Office files that are read together", async () => {
    const order: string[] = []
    const filesPackage = {
      detectFileFormat: () => ({ format: "docx" }),
      extractFileText: async () => {
        order.push("file")
        setImmediate(() => order.push("other work"))
        return { text: "" }
      },
    } as unknown as typeof import("@maskera/files")
    writeFileSync(join(root, "avtal.docx"), docx(NEEDLE))
    const read = () => readSearchText(join(root, "avtal.docx"), 1000, async () => filesPackage)
    await Promise.all([read(), read(), read()])
    expect(order.slice(0, 5)).toEqual(["file", "other work", "file", "other work", "file"])
  })

  it("lists documents before large logs", async () => {
    for (let i = 0; i < 21; i++) writeFileSync(join(root, `a${i}.log`), "rad\n".repeat(600_000))
    writeFileSync(join(root, "z.pdf"), await lockedPdf())
    const listed = (await search()).unsearched_files
    expect(listed).toHaveLength(20)
    expect(listed).toContainEqual({ path: "z.pdf", reason: "password_protected" })
  })

  it("searches source code that mentions a PDF header as text", async () => {
    writeFileSync(join(root, "detect.ts"), `const header = "%PDF-"\n// ${NEEDLE}\n`)
    expect((await search()).matches).toHaveLength(1)
  })

  it.each([
    ["a PDF over 25 MiB", "arkiv.pdf", async () => padded("%PDF-1.7\n", 26 * MIB), "too_large"],
    ["a DOCX over 25 MiB", "arkiv.docx", async () => docx(NEEDLE, 26 * MIB), "too_large"],
    ["text over 2 MiB", "logg.txt", async () => strToU8("rad\n".repeat(600_000)), "too_large"],
    ["a locked PDF", "akt.pdf", lockedPdf, "password_protected"],
    ["a locked DOCX", "akt.docx", async () => padded(LOCKED_OFFICE, 4096), "password_protected"],
    [
      "a locked XLSX over 64 KiB",
      "a.xlsx",
      async () => padded(LOCKED_OFFICE, 90_000),
      "password_protected",
    ],
    ["an old DOC renamed to DOCX", "gammal.docx", async () => padded(OLE, 4096), "unreadable"],
    ["a damaged PDF", "trasig.pdf", async () => padded("%PDF-1.7\n", 4096), "unreadable"],
    ["a damaged PDF over 64 KiB", "t.pdf", async () => padded("%PDF-1.7\n", 90_000), "unreadable"],
    [
      "a cut-off DOCX",
      "halv.docx",
      async () => docx(NEEDLE, 90_000).slice(0, 80_000),
      "unreadable",
    ],
    ["Latin-1 text", "brev.txt", async () => Buffer.from("Handläggare", "latin1"), "not_utf8"],
    [
      "Latin-1 text with Ctrl-Z",
      "a.txt",
      async () => Buffer.from("Hö\u001a", "latin1"),
      "not_utf8",
    ],
    ["Latin-1 text named PDF", "a.pdf", async () => Buffer.from("Hö", "latin1"), "not_utf8"],
    ["UTF-16 text named XLSX", "a.xlsx", async () => Buffer.from("\ufeffH", "utf16le"), "not_utf8"],
    ["a large CSV named XLSX", "b.xlsx", async () => strToU8("a;b\n".repeat(600_000)), "too_large"],
    ["UTF-16 text", "brev.csv", async () => Buffer.from("\ufeffHandl", "utf16le"), "not_utf8"],
  ] as const)("names %s it could not search", async (_, name, build, reason) => {
    writeFileSync(join(root, name), await build())
    writeFileSync(join(root, "vanlig.txt"), NEEDLE)
    const result = await search()
    expect(result.matches).toHaveLength(1)
    expect(result.scanned_files).toBe(1)
    expect(result.unsearched_files).toEqual([{ path: name, reason }])
    expect(result.warnings).toEqual([
      expect.stringMatching(/^1 file\(s\) could not be fully searched/),
    ])
  })

  it("does not list files that never hold searchable text", async () => {
    writeFileSync(join(root, "foto.jpg"), padded(Uint8Array.of(0xff, 0xd8, 0xff, 0xe0), 90_000))
    writeFileSync(join(root, "film.mp4"), padded(Uint8Array.of(0, 0, 0, 0x18), 26 * MIB))
    writeFileSync(join(root, "data.bin"), filler(90_000))
    writeFileSync(join(root, "~$avtal.docx"), new Uint8Array(162))
    writeFileSync(join(root, "._avtal.docx"), padded(Uint8Array.of(0, 5, 0x16, 7), 4096))
    writeFileSync(join(root, "liten.bin"), filler(5000))
    writeFileSync(join(root, "paket.zip"), zipSync({ "a.txt": strToU8("hej") }))
    const result = await search()
    expect(result.scanned_files).toBe(0)
    expect(result).not.toHaveProperty("unsearched_files")
    expect(result).not.toHaveProperty("warnings")
  })

  it("masks the paths and lists at most 20 files while counting all", async () => {
    const broken = padded("%PDF-1.7\n", 2000)
    for (let i = 0; i < 24; i++) writeFileSync(join(root, `trasig-${i}.pdf`), broken)
    writeFileSync(join(root, `${TEST_EMAIL}.pdf`), broken)
    const result = await search()
    expect(result.unsearched_files).toHaveLength(20)
    expect(JSON.stringify(result)).not.toContain(TEST_EMAIL)
    expect(result.warnings).toEqual([
      expect.stringMatching(/^25 file\(s\) could not be fully searched/),
    ])
  })

  it("says the search was cut short when folders lie below the depth limit", async () => {
    const deep = join(root, "1/2/3/4/5/6/7")
    mkdirSync(deep, { recursive: true })
    writeFileSync(join(deep, "djup.txt"), NEEDLE)
    expect(await search()).toMatchObject({ matches: [], truncated: true })
    rmSync(join(deep, "djup.txt"))
    expect(await search()).toMatchObject({ truncated: false })
  })
})

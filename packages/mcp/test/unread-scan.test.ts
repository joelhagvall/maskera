import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PDFDocument, StandardFonts } from "pdf-lib"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createMaskeraEngine } from "../src/engine"
import { createMaskeraMcpServer } from "../src/server"

const TEST_EMAIL = "anna.testsson@example.com"
const PARAGRAPH = "Beslutet kan överklagas inom tre veckor från den dag du fick del av det. "
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
)

async function pdfWith(pages: Array<{ text?: string; scan?: boolean }>): Promise<Uint8Array> {
  const doc = await PDFDocument.create()
  const font = await doc.embedFont(StandardFonts.Helvetica)
  const png = await doc.embedPng(TINY_PNG)
  for (const { text, scan } of pages) {
    const page = doc.addPage([595, 842])
    if (scan) page.drawImage(png, { x: 0, y: 0, width: 595, height: 842 })
    if (text) page.drawText(text, { x: 40, y: 780, size: 8, font, maxWidth: 500 })
  }
  return new Uint8Array(await doc.save())
}

describe("maskera_search_files on PDFs it cannot fully search", () => {
  let root: string
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "maskera-mcp-unsearched-"))
  })
  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  async function search(args: Record<string, unknown>) {
    const server = createMaskeraMcpServer({
      engine: createMaskeraEngine({ defaultMode: "rules" }),
      allowedRoots: [root],
    })
    const response = await server.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "maskera_search_files", arguments: args },
    })
    const result = response?.result as { structuredContent?: Record<string, unknown> } | undefined
    return result?.structuredContent ?? {}
  }

  it("says nothing when every page has text", async () => {
    writeFileSync(join(root, "beslut.txt"), PARAGRAPH)
    writeFileSync(join(root, "beslut.pdf"), await pdfWith([{ text: PARAGRAPH.repeat(2) }]))
    const result = await search({ query: "saknas" })
    expect(result).toMatchObject({ scanned_files: 2, matches: [] })
    expect(result).not.toHaveProperty("possibly_unsearched_pdfs")
    expect(result).not.toHaveProperty("warnings")
  })

  it("names a PDF with scanned pages, with or without a match in its text", async () => {
    const pages = [{ scan: true }, { scan: true, text: "Inkom" }, { text: PARAGRAPH.repeat(2) }]
    writeFileSync(join(root, "akt.pdf"), await pdfWith(pages))
    for (const [query, matches] of [
      ["saknas", 0],
      ["Inkom", 1],
    ] as const) {
      const result = await search({ query })
      expect(result.matches).toHaveLength(matches)
      expect(result.possibly_unsearched_pdfs).toEqual([{ path: "akt.pdf", pages: 2 }])
      expect(result.warnings).toEqual([
        expect.stringMatching(/^1 PDF file.*not searched.*ocr: true/),
      ])
    }
  })

  it("lists the PDF with the most unsearched pages first", async () => {
    const endsEmpty = await pdfWith([{ text: PARAGRAPH.repeat(2) }, {}])
    for (let i = 0; i < 22; i++) writeFileSync(join(root, `avtal-${i}.pdf`), endsEmpty)
    writeFileSync(join(root, "skannad.pdf"), await pdfWith(Array(12).fill({ scan: true })))
    const result = await search({ query: "saknas" })
    expect(result.possibly_unsearched_pdfs).toContainEqual({ path: "skannad.pdf", pages: 12 })
  })

  it("masks the paths and lists at most 20 files while counting all", async () => {
    const scan = await pdfWith([{ scan: true }])
    writeFileSync(join(root, `${TEST_EMAIL}.pdf`), scan)
    for (let i = 0; i < 24; i++) writeFileSync(join(root, `skannad-${i}.pdf`), scan)
    const result = await search({ query: "saknas" })
    expect(result.possibly_unsearched_pdfs).toHaveLength(20)
    expect(JSON.stringify(result.possibly_unsearched_pdfs)).toContain("[EPOST_1]")
    expect(JSON.stringify(result)).not.toContain(TEST_EMAIL)
    expect(result.warnings).toEqual([expect.stringMatching(/^25 PDF file/)])
  })
})

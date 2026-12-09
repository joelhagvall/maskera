import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { extractFileText } from "@maskera/files"
import { zipSync } from "fflate"
import { PDFDocument, rgb, StandardFonts } from "pdf-lib"
import { afterEach, describe, expect, it } from "vitest"
import { createMaskeraEngine } from "../src/engine"
import { createMaskeraMcpServer } from "../src/server"

const here = dirname(fileURLToPath(import.meta.url))
const distCli = resolve(here, "../dist/cli.js")

const TEST_PNR = "19900101-2385"
const TEST_PHONE = "070-174 06 58"
const TEST_EMAIL = "anna.testsson@example.com"
const TEST_AUTHOR = "Anna Testsson"

async function makeTestPdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create()
  const font = await doc.embedFont(StandardFonts.Helvetica)
  doc.setAuthor(TEST_AUTHOR)
  doc.setTitle(`Journal ${TEST_PNR}`)
  const page = doc.addPage([595, 842])
  page.drawText(`Patientnummer: ${TEST_PNR}`, {
    x: 50,
    y: 740,
    size: 12,
    font,
    color: rgb(0, 0, 0),
  })
  page.drawText(`Telefon: ${TEST_PHONE}`, { x: 50, y: 715, size: 12, font, color: rgb(0, 0, 0) })
  page.drawText(`E-post: ${TEST_EMAIL}`, { x: 50, y: 690, size: 12, font, color: rgb(0, 0, 0) })
  return new Uint8Array(await doc.save())
}

function makeTestDocx(): Uint8Array {
  const enc = new TextEncoder()
  return zipSync({
    "[Content_Types].xml": enc.encode(
      '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>',
    ),
    "word/document.xml": enc.encode(`<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:t>Avtal for ${TEST_PNR} med kontakt ${TEST_EMAIL}</w:t></w:r></w:p>
  </w:body>
</w:document>`),
  })
}

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()
    if (fn) await fn()
  }
})

describe("@maskera/mcp PDF & Office documents", () => {
  it("reads, searches, and redacts PDF and DOCX files through MCP tools", async () => {
    const root = mkdtempSync(join(tmpdir(), "maskera-mcp-docs-"))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))

    const pdfPath = join(root, "journal.pdf")
    const docxPath = join(root, "avtal.docx")
    const outPdfPath = join(root, "journal.masked.pdf")
    writeFileSync(pdfPath, await makeTestPdf())
    writeFileSync(docxPath, makeTestDocx())

    const engine = createMaskeraEngine({ defaultMode: "rules" })
    const server = createMaskeraMcpServer({ engine, allowedRoots: [root] })

    const callTool = async (id: number, name: string, args: Record<string, unknown>) => {
      const resp = await server.handleMessage({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name, arguments: args },
      })
      const result = resp?.result as {
        isError?: boolean
        content: Array<{ text: string }>
        structuredContent?: Record<string, unknown>
      }
      return result
    }

    // 1. maskera_read_file on PDF
    const readPdf = await callTool(1, "maskera_read_file", {
      path: "journal.pdf",
      session_id: "doc1",
    })
    expect(readPdf.isError).toBeUndefined()
    const readPdfData = readPdf.structuredContent as {
      format: string
      redacted: string
      total_pages: number
      total_redactions: number
      metadata_fields: string[]
    }
    expect(readPdfData.format).toBe("pdf")
    expect(readPdfData.total_pages).toBe(1)
    expect(readPdfData.total_redactions).toBe(3)
    expect(readPdfData.redacted).not.toContain(TEST_PNR)
    expect(readPdfData.redacted).not.toContain(TEST_PHONE)
    expect(readPdfData.redacted).not.toContain(TEST_EMAIL)
    expect(readPdfData.redacted).toContain("[PERSONNUMMER_1]")
    expect(readPdfData.metadata_fields).toContain("Author")
    // Raw author value must never appear in metadata_fields
    expect(JSON.stringify(readPdfData)).not.toContain(TEST_AUTHOR)

    // 2. maskera_read_file on DOCX
    const readDocx = await callTool(2, "maskera_read_file", {
      path: "avtal.docx",
      session_id: "doc1",
    })
    expect(readDocx.isError).toBeUndefined()
    const readDocxData = readDocx.structuredContent as { format: string; redacted: string }
    expect(readDocxData.format).toBe("docx")
    expect(readDocxData.redacted).toContain("[PERSONNUMMER_1]")
    expect(readDocxData.redacted).not.toContain(TEST_PNR)

    // 3. maskera_search_files finds matches inside PDF and DOCX and redacts matched lines
    const searchRes = await callTool(3, "maskera_search_files", {
      query: "Patientnummer",
      session_id: "doc1",
    })
    expect(searchRes.isError).toBeUndefined()
    const searchData = searchRes.structuredContent as {
      matches: Array<{ path: string; line: number; text: string }>
    }
    expect(searchData.matches.some((m) => m.path === "journal.pdf")).toBe(true)
    expect(JSON.stringify(searchData)).not.toContain(TEST_PNR)

    // 4. maskera_redact_file burns PDF cleanly to disk
    const redactRes = await callTool(4, "maskera_redact_file", {
      input_path: "journal.pdf",
      output_path: "journal.masked.pdf",
      session_id: "doc1",
    })
    expect(redactRes.isError).toBeUndefined()
    const redactData = redactRes.structuredContent as {
      format: string
      verified: boolean
      total_redactions: number
      redacted_pages: number[]
      metadata_cleared: string[]
    }
    expect(redactData.format).toBe("pdf")
    expect(redactData.verified).toBe(true)
    expect(redactData.total_redactions).toBe(3)
    expect(redactData.redacted_pages).toEqual([1])
    expect(redactData.metadata_cleared).toContain("Author")

    const afterPdf = await extractFileText(new Uint8Array(readFileSync(outPdfPath)))
    expect(afterPdf.text).not.toContain(TEST_PNR)
    expect(afterPdf.text).not.toContain(TEST_PHONE)
    expect(afterPdf.text).not.toContain(TEST_EMAIL)
    expect(afterPdf.metadata.Author).toBeUndefined()

    // 5. readOnly server hides and blocks maskera_redact_file
    const roServer = createMaskeraMcpServer({ engine, allowedRoots: [root], readOnly: true })
    const roResp = await roServer.handleMessage({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/list",
    })
    const roResult = roResp?.result as { tools?: Array<{ name: string }> } | undefined
    const roTools = (roResult?.tools ?? []).map((t) => t.name)
    expect(roTools).not.toContain("maskera_redact_file")
  }, 20_000)

  it("executes all three /docs/mcp#exempel workflows under --no-raw-restore", async () => {
    const root = mkdtempSync(join(tmpdir(), "maskera-mcp-exempel-"))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))

    const casesDir = join(root, "arenden")
    const { mkdirSync } = await import("node:fs")
    mkdirSync(casesDir, { recursive: true })
    writeFileSync(join(root, "avtal.docx"), makeTestDocx())
    writeFileSync(
      join(casesDir, "logg.txt"),
      `2026-11-01: Handläggare kontaktade ${TEST_EMAIL} (${TEST_PNR}) om ärendet.\n`,
    )

    // Clinical PDF containing both structured PII and custom term "Projekt Norr"
    const doc = await PDFDocument.create()
    const font = await doc.embedFont(StandardFonts.Helvetica)
    doc.setAuthor(TEST_AUTHOR)
    const page = doc.addPage([595, 842])
    page.drawText(`Patientnummer: ${TEST_PNR}`, { x: 50, y: 740, size: 12, font })
    page.drawText("Referens: Projekt Norr", { x: 50, y: 715, size: 12, font })
    writeFileSync(join(root, "journal.pdf"), new Uint8Array(await doc.save()))

    const engine = createMaskeraEngine({ defaultMode: "rules" })
    const server = createMaskeraMcpServer({
      engine,
      allowedRoots: [root],
      noRawRestore: true,
    })

    const callTool = async (id: number, name: string, args: Record<string, unknown>) => {
      const resp = await server.handleMessage({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name, arguments: args },
      })
      return resp?.result as {
        isError?: boolean
        content: Array<{ text: string }>
        structuredContent?: Record<string, unknown>
      }
    }

    // Workflow 1: Read avtal.docx -> write restored utkast.md even with --no-raw-restore
    const readRes = await callTool(1, "maskera_read_file", { path: "avtal.docx" })
    expect(readRes.isError).toBeUndefined()
    const readData = readRes.structuredContent as { session_id: string; redacted: string }
    expect(readData.redacted).toContain("[PERSONNUMMER_1]")
    expect(readData.redacted).not.toContain(TEST_PNR)
    expect(readData.redacted).not.toContain(TEST_EMAIL)

    const writeRes = await callTool(2, "maskera_write_file", {
      path: "utkast.md",
      session_id: readData.session_id,
      text: "Punkt 4: Gäller [PERSONNUMMER_1], kontakt [EPOST_1].\n",
    })
    expect(writeRes.isError).toBeUndefined()
    expect(JSON.stringify(writeRes)).not.toContain(TEST_PNR)
    expect(JSON.stringify(writeRes)).not.toContain(TEST_EMAIL)
    const draftOnDisk = readFileSync(join(root, "utkast.md"), "utf8")
    expect(draftOnDisk).toContain(TEST_PNR)
    expect(draftOnDisk).toContain(TEST_EMAIL)

    // Workflow 2: Search arenden/ by placeholder [PERSONNUMMER_1] from the session
    const searchRes = await callTool(3, "maskera_search_files", {
      path: "arenden",
      query: "[PERSONNUMMER_1]",
      session_id: readData.session_id,
    })
    expect(searchRes.isError).toBeUndefined()
    const searchData = searchRes.structuredContent as {
      matches: Array<{ path: string; redacted_line: string }>
    }
    expect(searchData.matches.length).toBeGreaterThan(0)
    expect(searchData.matches[0]?.redacted_line).toContain("[PERSONNUMMER_1]")
    expect(JSON.stringify(searchData)).not.toContain(TEST_PNR)
    expect(JSON.stringify(searchData)).not.toContain(TEST_EMAIL)

    // Workflow 3: Redact journal.pdf with profile: "clinical" and custom_terms: ["Projekt Norr"]
    const redactRes = await callTool(4, "maskera_redact_file", {
      input_path: "journal.pdf",
      output_path: "journal-maskerad.pdf",
      profile: "clinical",
      custom_terms: ["Projekt Norr"],
    })
    expect(redactRes.isError).toBeUndefined()
    const redactData = redactRes.structuredContent as {
      verified: boolean
      total_redactions: number
    }
    expect(redactData.verified).toBe(true)
    expect(redactData.total_redactions).toBeGreaterThanOrEqual(2)
    const outPdf = await extractFileText(
      new Uint8Array(readFileSync(join(root, "journal-maskerad.pdf"))),
    )
    expect(outPdf.text).not.toContain(TEST_PNR)
    expect(outPdf.text).not.toContain("Projekt Norr")
    expect(outPdf.metadata.Author).toBeUndefined()
  }, 20_000)

  it("supports CLI redact and guard --file on real PDF files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "maskera-cli-pdf-"))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))

    const inPdf = join(dir, "input.pdf")
    const outPdf = join(dir, "output.pdf")
    writeFileSync(inPdf, await makeTestPdf())

    // guard --file detects PII in PDF and exits 2 without leaking raw PII
    const guardCheck = spawnSync(
      process.execPath,
      [distCli, "guard", "--rules-only", "--file", inPdf],
      { encoding: "utf8" },
    )
    expect(guardCheck.status).toBe(2)
    expect(guardCheck.stderr).not.toContain(TEST_PNR)
    expect(guardCheck.stderr).not.toContain(TEST_PHONE)

    // redact subcommand produces verified redacted PDF on disk
    const redactRun = spawnSync(
      process.execPath,
      [distCli, "redact", inPdf, "-o", outPdf, "--rules-only", "--json"],
      { encoding: "utf8" },
    )
    expect(redactRun.status).toBe(0)
    const parsed = JSON.parse(redactRun.stdout) as {
      format: string
      verified: boolean
      totalRedactions: number
    }
    expect(parsed.format).toBe("pdf")
    expect(parsed.verified).toBe(true)
    expect(parsed.totalRedactions).toBe(3)

    // Running guard --file on the redacted PDF must now pass with exit 0!
    const afterGuard = spawnSync(
      process.execPath,
      [distCli, "guard", "--rules-only", "--file", outPdf],
      { encoding: "utf8" },
    )
    expect(afterGuard.status).toBe(0)
  }, 15_000)

  it("keeps pdf-lib lazy-loaded in dist/cli.js so CLI cold start never parses PDF internals eagerly", () => {
    const cliSource = readFileSync(distCli, "utf8")
    expect(cliSource).not.toMatch(/\bfrom\s*["']pdf-lib["']/)
    expect(cliSource).toMatch(/import\(["']pdf-lib["']\)/)
  })
})

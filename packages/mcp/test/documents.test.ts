import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { extractFileText } from "@maskera/files"
import { zipSync } from "fflate"
import { PDFDocument, rgb, StandardFonts } from "pdf-lib"
import { afterEach, describe, expect, it } from "vitest"
import { createMaskeraEngine } from "../src/engine"
import { startMaskeraProxy } from "../src/proxy"
import { createMaskeraMcpServer } from "../src/server"

const here = dirname(fileURLToPath(import.meta.url))
const distCli = resolve(here, "../dist/cli.js")

const TEST_PNR = "19900101-2385"
const TEST_PHONE = "070-174 06 58"
const TEST_EMAIL = "anna.testsson@example.com"
const TEST_AUTHOR = "Anna Testsson"

const TINY_PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
  0xde, 0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00,
  0x00, 0x03, 0x01, 0x01, 0x00, 0x18, 0xdd, 0x8d, 0xb0, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e,
  0x44, 0xae, 0x42, 0x60, 0x82,
])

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

async function makeScannedPdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create()
  const png = await doc.embedPng(TINY_PNG)
  const page = doc.addPage([595, 842])
  page.drawImage(png, { x: 0, y: 0, width: 595, height: 842 })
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

  it("redacts base64 PDF document attachments in proxy and still blocks scanned PDFs under blockBinary", async () => {
    const receivedBodies: string[] = []
    const upstreamServer = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on("data", (c) => chunks.push(c))
      req.on("end", () => {
        receivedBodies.push(Buffer.concat(chunks).toString("utf8"))
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ id: "msg_pdf", content: [{ type: "text", text: "ok" }] }))
      })
    })
    await new Promise<void>((r) => upstreamServer.listen(0, "127.0.0.1", r))
    const addr = upstreamServer.address()
    if (!addr || typeof addr === "string") throw new Error("Failed to bind mock upstream")
    const upstreamUrl = `http://127.0.0.1:${addr.port}`
    cleanups.push(() => new Promise<void>((r) => upstreamServer.close(() => r())))

    const proxy = await startMaskeraProxy({
      port: 0,
      upstream: upstreamUrl,
      defaultMode: "rules",
      blockBinary: true,
    })
    cleanups.push(() => proxy.close())

    // 1. Real text PDF attachment should be redacted in place and forwarded cleanly (HTTP 200)
    const pdfBytes = await makeTestPdf()
    const pdfRes = await fetch(`${proxy.url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "claude-sonnet-4-6",
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "Sammanfatta bilagan" },
              {
                type: "document",
                title: "journal.pdf",
                source: {
                  type: "base64",
                  media_type: "application/pdf",
                  data: Buffer.from(pdfBytes).toString("base64"),
                },
              },
            ],
          },
        ],
      }),
    })
    expect(pdfRes.status).toBe(200)
    expect(receivedBodies).toHaveLength(1)
    const forwarded = JSON.parse(receivedBodies[0] ?? "{}") as {
      messages: Array<{ content: Array<{ source?: { data?: string } }> }>
    }
    const forwardedB64 = forwarded.messages[0]?.content[1]?.source?.data ?? ""
    const forwardedPdf = new Uint8Array(Buffer.from(forwardedB64, "base64"))
    const upstreamExtracted = await extractFileText(forwardedPdf)
    expect(upstreamExtracted.text).not.toContain(TEST_PNR)
    expect(upstreamExtracted.text).not.toContain(TEST_PHONE)
    expect(upstreamExtracted.text).not.toContain(TEST_EMAIL)
    expect(upstreamExtracted.metadata.Author).toBeUndefined()

    // 2. Scanned image-only PDF must still fail closed with 415 under blockBinary
    const scannedPdf = await makeScannedPdf()
    const scannedRes = await fetch(`${proxy.url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "claude-sonnet-4-6",
        messages: [
          {
            role: "user",
            content: [
              {
                type: "document",
                source: {
                  type: "base64",
                  media_type: "application/pdf",
                  data: Buffer.from(scannedPdf).toString("base64"),
                },
              },
            ],
          },
        ],
      }),
    })
    expect(scannedRes.status).toBe(415)
    expect(receivedBodies).toHaveLength(1)
  })

  it("supports CLI redact and guard --file on real PDF files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "maskera-cli-pdf-"))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))

    const inPdf = join(dir, "input.pdf")
    const outPdf = join(dir, "output.pdf")
    writeFileSync(inPdf, await makeTestPdf())

    // guard --file detects PII in PDF and exits 2 without leaking raw PII
    const guardCheck = spawnSync(
      process.execPath,
      [distCli, "guard", "--rules-only", "--no-proxy", "--file", inPdf],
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
      [distCli, "guard", "--rules-only", "--no-proxy", "--file", outPdf],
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

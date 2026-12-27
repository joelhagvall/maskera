import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { zipSync } from "fflate"
import { PDFDocument, rgb, StandardFonts } from "pdf-lib"
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs"
import { afterEach, describe, expect, it, vi } from "vitest"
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

async function makeStampedScanPdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create()
  const font = await doc.embedFont(StandardFonts.Helvetica)
  const png = await doc.embedPng(TINY_PNG)
  for (const stamp of ["", `Inkom ${TEST_EMAIL}`]) {
    const page = doc.addPage([595, 842])
    page.drawImage(png, { x: 0, y: 0, width: 595, height: 842 })
    if (stamp) page.drawText(stamp, { x: 50, y: 800, size: 10, font })
  }
  return new Uint8Array(await doc.save())
}

/** Counts the pdf.js call that decodes every image on a page. */
async function spyOnPageDecoding() {
  const task = getDocument({ data: await makeScannedPdf(), verbosity: 0 })
  const page = await (await task.promise).getPage(1)
  const spy = vi.spyOn(Object.getPrototypeOf(page) as typeof page, "getOperatorList")
  await task.destroy()
  cleanups.push(() => spy.mockRestore())
  return spy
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
  it("reads masked text and refuses binary exports through MCP tools", async () => {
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

    // 4. maskera_redact_file must not write private PDF bytes
    const redactRes = await callTool(4, "maskera_redact_file", {
      input_path: "journal.pdf",
      output_path: "journal.masked.pdf",
      session_id: "doc1",
    })
    expect(redactRes.isError).toBe(true)
    expect(existsSync(outPdfPath)).toBe(false)
    for (const input_path of ["avtal.docx", "journal.pdf"]) {
      const result = await callTool(5, "maskera_redact_file", {
        input_path,
        output_path: "draft.txt",
      })
      expect(result.isError).toBe(true)
      expect(existsSync(join(root, "draft.txt"))).toBe(false)
    }
    writeFileSync(join(root, "sample.txt"), TEST_EMAIL)
    const draft = await callTool(6, "maskera_redact_file", {
      input_path: "sample.txt",
      output_path: "draft.txt",
    })
    expect(draft.structuredContent).toMatchObject({ verified: false, format: "text" })
    const saved = readFileSync(join(root, "draft.txt"), "utf8")
    expect(saved).toContain("Unverified")
    expect(saved).not.toContain(TEST_EMAIL)
    expect(saved).toContain("[EPOST_")
    writeFileSync(join(root, "sample.txt"), "no matches")
    const empty = await callTool(7, "maskera_redact_file", {
      input_path: "sample.txt",
      output_path: "empty.txt",
    })
    expect(empty.isError).toBe(true)
    expect(existsSync(join(root, "empty.txt"))).toBe(false)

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
      allowRawRestore: false,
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
    expect(redactRes.isError).toBe(true)
    expect(existsSync(join(root, "journal-maskerad.pdf"))).toBe(false)
  }, 20_000)

  it("blocks text and scanned PDF attachments without upstream traffic", async () => {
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

    // 1. A text layer cannot authorize PDF forwarding.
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
    expect(pdfRes.status).toBe(415)
    expect(receivedBodies).toHaveLength(0)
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
    expect(receivedBodies).toHaveLength(0)
  })

  it("searches scanned PDFs without decoding page images, while read and guard still flag them", async () => {
    const root = mkdtempSync(join(tmpdir(), "maskera-mcp-scan-search-"))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    writeFileSync(join(root, "skannad.pdf"), await makeStampedScanPdf())

    const server = createMaskeraMcpServer({
      engine: createMaskeraEngine({ defaultMode: "rules" }),
      allowedRoots: [root],
    })
    const callTool = async (name: string, args: Record<string, unknown>) => {
      const resp = await server.handleMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      })
      const result = resp?.result as { structuredContent?: Record<string, unknown> } | undefined
      return result?.structuredContent
    }
    const decoding = await spyOnPageDecoding()

    const read = await callTool("maskera_read_file", { path: "skannad.pdf" })
    expect(read).toMatchObject({
      scanned_pages: [1, 2],
      warnings: [expect.stringMatching(/1, 2 appear to be scanned/)],
    })
    expect(decoding).toHaveBeenCalledTimes(2)

    decoding.mockClear()
    const search = await callTool("maskera_search_files", { query: "Inkom" })
    expect(search).toMatchObject({
      scanned_files: 1,
      matches: [{ path: "skannad.pdf", line: 1, redacted_line: "Inkom [EPOST_1]" }],
    })
    expect(decoding).not.toHaveBeenCalled()

    const guard = spawnSync(
      process.execPath,
      [distCli, "guard", "--rules-only", "--no-proxy", "--file", join(root, "skannad.pdf")],
      { encoding: "utf8" },
    )
    expect(guard.status).toBe(2)
    expect(guard.stderr).toMatch(/1, 2 appear to be scanned/)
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
      [distCli, "guard", "--rules-only", "--no-proxy", "--file", inPdf],
      { encoding: "utf8" },
    )
    expect(guardCheck.status).toBe(2)
    expect(guardCheck.stderr).not.toContain(TEST_PNR)
    expect(guardCheck.stderr).not.toContain(TEST_PHONE)

    for (const args of [
      ["redact", inPdf],
      ["guard", "--file", inPdf, "--redact"],
    ]) {
      const blocked = spawnSync(
        process.execPath,
        [distCli, ...args, "-o", outPdf, "--rules-only"],
        { encoding: "utf8" },
      )
      expect(blocked.status).not.toBe(0)
      expect(blocked.stderr).toMatch(/unverified/i)
      expect(existsSync(outPdf)).toBe(false)
    }
    const input = join(dir, "input.txt")
    const output = join(dir, "draft.txt")
    const run = () =>
      spawnSync(
        process.execPath,
        [distCli, "redact", input, "-o", output, "--rules-only", "--json"],
        { encoding: "utf8" },
      )
    writeFileSync(input, "Example")
    const noMatches = spawnSync(
      process.execPath,
      [distCli, "guard", "--file", input, "--rules-only", "--no-proxy"],
      { encoding: "utf8" },
    )
    expect(noMatches.status).toBe(2)
    expect(noMatches.stdout).toBe("")
    expect(noMatches.stderr).toMatch(/unverified/i)
    writeFileSync(input, TEST_EMAIL)
    const stdoutDraft = spawnSync(
      process.execPath,
      [distCli, "guard", "--file", input, "--redact", "--rules-only", "--no-proxy"],
      { encoding: "utf8" },
    )
    expect(stdoutDraft.status).not.toBe(0)
    expect(stdoutDraft.stdout).toBe("")
    expect(stdoutDraft.stderr).toContain("--out")
    const local = run()
    expect(local.status).toBe(0)
    expect(JSON.parse(local.stdout)).toMatchObject({ verified: false, format: "text" })
    expect(readFileSync(output, "utf8")).toContain("Unverified")
    expect(readFileSync(output, "utf8")).not.toContain(TEST_EMAIL)
    expect(run().status).not.toBe(0)
  }, 15_000)

  it("keeps pdf-lib lazy-loaded in dist/cli.js so CLI cold start never parses PDF internals eagerly", () => {
    const cliSource = readFileSync(distCli, "utf8")
    expect(cliSource).not.toMatch(/\bfrom\s*["']pdf-lib["']/)
    const distDir = dirname(distCli)
    const jsFiles = readdirSync(distDir).filter((f) => f.endsWith(".js"))
    const allChunks = jsFiles.map((f) => readFileSync(join(distDir, f), "utf8"))
    for (const chunk of allChunks) {
      expect(chunk).not.toMatch(/\bfrom\s*["']pdf-lib["']/)
    }
    expect(allChunks.some((chunk) => /import\(["']pdf-lib["']\)/.test(chunk))).toBe(true)
  })
})

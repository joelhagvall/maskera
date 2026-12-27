import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { zipSync } from "fflate"
import { PDFDocument } from "pdf-lib"
import { afterEach, describe, expect, it } from "vitest"
import { createMaskeraEngine } from "../src/engine"
import { renderInspectorHtml } from "../src/inspector"
import { redactLlmRequestBody, startMaskeraProxy } from "../src/proxy"
import { createMaskeraMcpServer } from "../src/server"

const TEST_PNR = "19900101-2385"
const TEST_EMAIL = "anna.testsson@example.com"
const enc = new TextEncoder()

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()
    if (fn) await fn()
  }
})

describe("@maskera/mcp fail-closed & XSS regression tests", () => {
  it("fails closed (never returns raw base64) when redacting a base64 UTF-8 attachment throws", async () => {
    const b64 = Buffer.from(`Patient: ${TEST_PNR}, ${TEST_EMAIL}`, "utf8").toString("base64")
    const body = {
      model: "claude-sonnet-4-6",
      messages: [
        {
          role: "user",
          content: [
            {
              type: "document",
              source: {
                type: "base64",
                media_type: "text/plain",
                data: b64,
              },
            },
          ],
        },
      ],
    }

    await expect(
      redactLlmRequestBody(body, async () => {
        throw new Error("Simulated ONNX runtime failure")
      }),
    ).rejects.toThrow(/Simulated ONNX runtime failure/)
  })

  it("blocks binary attachments across transport shapes before redaction", async () => {
    const bytes = Buffer.from("%PDF-1.7\nexample").toString("base64")
    const controls = String.fromCharCode(1, 2, 3)
    const blocks = [
      { type: "input_file", file_data: Buffer.from(controls).toString("base64") },
      { type: "document", source: { type: "text", data: controls } },
      { type: "document", source: { type: "content", content: String.fromCharCode(0x81) } },
      {
        type: "document",
        source: { type: "content", content: [{ type: "text", text: controls }] },
      },
      { type: "input_file", file_data: bytes },
      { type: "input_file", file_data: "data:text/plain;base64," + bytes },
      { type: "input_file", file_id: "sample" },
      { type: "computer_screenshot", image_url: "data:image/png;base64," + bytes },
      { type: "file", file: { file_data: bytes } },
      { type: "image_url", image_url: { url: "data:image/png;base64," + bytes } },
      { type: "document", source: { type: "base64", media_type: "application/pdf", data: bytes } },
    ]
    for (const block of blocks) {
      const messages = [{ role: "user", content: [block] }]
      for (const body of [
        { messages },
        { input: [{ role: "user", content: [block] }] },
        { requests: [{ params: { messages } }] },
        { input: [{ type: "computer_call_output", output: block }] },
        { prompt: { id: "sample", variables: { attachment: block } } },
      ]) {
        await expect(redactLlmRequestBody(body, async (s) => s)).rejects.toThrow(/unverified/i)
      }
    }
  })

  it("treats readable text consistently across document formats and masks prompt variables", async () => {
    const data = Buffer.from("sample\tfield\r\n").toString("base64")
    for (const block of [
      { type: "document", source: { type: "text", data: "sample" } },
      { type: "document", source: { type: "content", content: "sample" } },
      {
        type: "document",
        source: { type: "content", content: [{ type: "text", text: "sample" }] },
      },
      { type: "input_file", file_data: data },
      { type: "document", source: { type: "base64", media_type: "text/plain", data } },
    ]) {
      const body = { prompt: { variables: { attachment: block } } }
      expect(await redactLlmRequestBody(body, async (text) => text)).toEqual(body)
      const redacted = await redactLlmRequestBody(body, async () => "[MASKED]")
      expect(JSON.stringify(redacted)).not.toContain("sample")
      expect(JSON.stringify(redacted)).not.toContain(data)
    }
    const prompt = { id: "sample", variables: { query: "sample" } }
    expect(await redactLlmRequestBody({ prompt }, async () => "[MASKED]")).toEqual({
      prompt: { id: "sample", variables: { query: "[MASKED]" } },
    })
  })

  it("refuses base64 DOCX even without a redaction callback", async () => {
    const docx = zipSync({
      "[Content_Types].xml": enc.encode(
        '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>',
      ),
      "word/document.xml": enc.encode(
        `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${TEST_PNR}</w:t></w:r></w:p></w:body></w:document>`,
      ),
    })

    const body = {
      model: "claude-sonnet-4-6",
      messages: [
        {
          role: "user",
          content: [
            {
              type: "document",
              title: "secret.docx",
              source: {
                type: "base64",
                media_type:
                  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                data: Buffer.from(docx).toString("base64"),
              },
            },
          ],
        },
      ],
    }

    await expect(redactLlmRequestBody(body, async (t) => t)).rejects.toThrow(/unverified/i)
  })

  it("returns HTTP 415 with 0 upstream bytes when proxy encounters a corrupt DOCX attachment with default blockBinary=false", async () => {
    let upstreamHits = 0
    const upstream = createServer((_req, res) => {
      upstreamHits += 1
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ ok: true }))
    })
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r))
    const addr = upstream.address()
    if (!addr || typeof addr === "string") throw new Error("Failed to bind mock upstream")
    cleanups.push(() => new Promise<void>((r) => upstream.close(() => r())))

    const proxy = await startMaskeraProxy({
      port: 0,
      upstream: `http://127.0.0.1:${addr.port}`,
      defaultMode: "rules",
      blockBinary: false,
    })
    cleanups.push(() => proxy.close())

    // Valid ZIP header with truncated central directory claiming to be DOCX
    const corruptDocx = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]).toString(
      "base64",
    )
    const res = await fetch(`${proxy.url}/v1/messages`, {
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
                title: "corrupt.docx",
                source: {
                  type: "base64",
                  media_type:
                    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                  data: corruptDocx,
                },
              },
            ],
          },
        ],
      }),
    })

    expect(res.status).toBe(415)
    expect(upstreamHits).toBe(0)
  })

  it("escapes counts, status, and durationMs in inspector HTML template", () => {
    const html = renderInspectorHtml({
      url: "http://127.0.0.1:4190",
      defaultMode: "auto",
      restoreResponses: true,
    })
    expect(html).toContain("esc(v)")
    expect(html).toContain("esc(it.status)")
    expect(html).toContain("esc(it.durationMs)")
  })

  it("blocks scanned image-only PDFs and corrupt fake.docx in maskera_redact_file without writing output", async () => {
    const dir = mkdtempSync(join(tmpdir(), "maskera-mcp-scanned-"))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))

    // Real scanned image-only PDF (1x1 PNG XObject, 0 text layer)
    const tinyPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC",
      "base64",
    )
    const doc = await PDFDocument.create()
    const img = await doc.embedPng(tinyPng)
    const page = doc.addPage([595, 842])
    page.drawImage(img, { x: 40, y: 400, width: 400, height: 250 })
    writeFileSync(join(dir, "scanned.pdf"), await doc.save())
    writeFileSync(join(dir, "fake.docx"), `Plain text disguised as docx ${TEST_PNR}`)

    const server = createMaskeraMcpServer({
      allowedRoots: [dir],
      engine: createMaskeraEngine({ defaultMode: "rules" }),
    })
    await server.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "t", version: "1" },
      },
    })
    await server.handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" })

    const scannedRes = await server.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "maskera_redact_file",
        arguments: { input_path: "scanned.pdf", output_path: "scanned.masked.pdf" },
      },
    })
    const scannedResult = scannedRes?.result as {
      isError?: boolean
      content?: Array<{ text?: string }>
    }
    expect(scannedResult?.isError).toBe(true)
    expect(scannedResult?.content?.[0]?.text ?? "").toMatch(/unverified/i)
    expect(existsSync(join(dir, "scanned.masked.pdf"))).toBe(false)

    const fakeRes = await server.handleMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "maskera_redact_file",
        arguments: { input_path: "fake.docx", output_path: "fake.masked.docx" },
      },
    })
    const fakeResult = fakeRes?.result as { isError?: boolean }
    expect(fakeResult?.isError).toBe(true)
    expect(existsSync(join(dir, "fake.masked.docx"))).toBe(false)
  })

  it("never leaks vault secrets through FileGuard errors when resolveInputPath expands placeholders", async () => {
    const dir = mkdtempSync(join(tmpdir(), "maskera-mcp-oracle-"))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    writeFileSync(join(dir, "secret.txt"), `Kund: Anna Lindqvist, pnr ${TEST_PNR}\n`, "utf8")

    const server = createMaskeraMcpServer({
      allowedRoots: [dir],
      allowRawRestore: false,
      readOnly: true,
      engine: createMaskeraEngine({ defaultMode: "rules" }),
    })
    await server.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "oracle-test", version: "1" },
      },
    })
    await server.handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" })

    const readRes = await server.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "maskera_read_file", arguments: { path: "secret.txt" } },
    })
    const readText =
      (readRes?.result as { content?: Array<{ text?: string }> })?.content?.[0]?.text ?? ""
    const readJson = JSON.parse(readText) as { session_id: string }

    // Attempt 1-call exfiltration oracle by passing [PERSONNUMMER_1] inside a nonexistent path.
    const probeRes = await server.handleMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "maskera_read_file",
        arguments: { path: "[PERSONNUMMER_1]_does_not_exist.txt", session_id: readJson.session_id },
      },
    })
    const probeResult = probeRes?.result as {
      isError?: boolean
      content?: Array<{ text?: string }>
    }
    const errText = probeResult?.content?.[0]?.text ?? ""
    expect(probeResult?.isError).toBe(true)
    expect(errText).not.toContain(TEST_PNR)
    expect(errText).toContain("[PERSONNUMMER_1]")
  })

  it("redacts UTF-16LE and Windows-1252 base64 text attachments in proxy and flags binary NUL payloads", async () => {
    const upstreamBodies: Array<Record<string, unknown>> = []
    const upstream = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on("data", (c: Buffer) => chunks.push(c))
      req.on("end", () => {
        upstreamBodies.push(
          JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>,
        )
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ id: "msg_ok", content: [{ type: "text", text: "ok" }] }))
      })
    })
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r))
    const upstreamPort = (upstream.address() as AddressInfo).port
    cleanups.push(() => new Promise<void>((r) => upstream.close(() => r())))

    const proxy = await startMaskeraProxy({
      port: 0,
      upstream: `http://127.0.0.1:${upstreamPort}`,
      defaultMode: "rules",
      blockBinary: true,
    })
    cleanups.push(() => proxy.close())

    // 1. UTF-16LE with BOM CSV (Excel Unicode Text)
    const utf16Csv = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from(`Namn;Pnr;Stad\nAnna;${TEST_PNR};Malmö`, "utf16le"),
    ]).toString("base64")
    const utf16Res = await fetch(`${proxy.url}/v1/messages`, {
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
                source: { type: "base64", media_type: "text/csv", data: utf16Csv },
              },
            ],
          },
        ],
      }),
    })
    expect(utf16Res.status).toBe(200)
    const utf16Msgs = upstreamBodies[0]?.messages as
      | Array<{ content: Array<{ source: { data: string } }> }>
      | undefined
    const forwardedUtf16B64 = utf16Msgs?.[0]?.content[0]?.source.data
    const forwardedUtf16Buf = Buffer.from(forwardedUtf16B64 ?? "", "base64")
    const forwardedUtf16Text = new TextDecoder("utf-16le").decode(forwardedUtf16Buf.subarray(2))
    expect(forwardedUtf16Text).not.toContain(TEST_PNR)
    expect(forwardedUtf16Text).toContain("[PERSONNUMMER_1]")

    // 2. Windows-1252 CSV with Swedish 0xF6 ('ö')
    const win1252Buf = Buffer.from(`Anna;${TEST_PNR};Malm\u00f6`, "latin1")
    const win1252Res = await fetch(`${proxy.url}/v1/messages`, {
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
                  media_type: "text/csv",
                  data: win1252Buf.toString("base64"),
                },
              },
            ],
          },
        ],
      }),
    })
    expect(win1252Res.status).toBe(200)
    const winMsgs = upstreamBodies[1]?.messages as
      | Array<{ content: Array<{ source: { data: string } }> }>
      | undefined
    const forwardedWinB64 = winMsgs?.[0]?.content[0]?.source.data
    const forwardedWinText = Buffer.from(forwardedWinB64 ?? "", "base64").toString("utf8")
    expect(forwardedWinText).not.toContain(TEST_PNR)
    expect(forwardedWinText).toContain("[PERSONNUMMER_1]")
    expect(forwardedWinText).toContain("Malmö")

    // 3. BOM-less binary NUL payload disguised as text/plain must be blocked when blockBinary=true
    const binaryFakeText = Buffer.from([0x41, 0x00, 0x42, 0x00, 0x00, 0x01]).toString("base64")
    const blockedRes = await fetch(`${proxy.url}/v1/messages`, {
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
                source: { type: "base64", media_type: "text/plain", data: binaryFakeText },
              },
            ],
          },
        ],
      }),
    })
    expect(blockedRes.status).toBe(415)
    expect(upstreamBodies.length).toBe(2)
  })
})

import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PDFDocument } from "pdf-lib"
import { afterEach, describe, expect, it } from "vitest"
import { createMaskeraEngine } from "../src/engine"
import { createMaskeraMcpServer } from "../src/server"

const TEST_PNR = "19900101-2385"

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()
    if (fn) await fn()
  }
})

describe("@maskera/mcp fail-closed regression tests", () => {
  it("blocks scanned image-only PDFs and corrupt fake.docx in maskera_redact_file without writing output", async () => {
    const dir = mkdtempSync(join(tmpdir(), "maskera-mcp-scanned-"))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))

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
    expect(scannedResult?.content?.[0]?.text ?? "").toMatch(/scanned|text layer|OCR/i)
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
})

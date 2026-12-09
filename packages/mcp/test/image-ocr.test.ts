import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { extractFileText, extractImageMetadata } from "@maskera/files"
import { createCanvas } from "@napi-rs/canvas"
import { afterEach, describe, expect, it } from "vitest"
import { createMaskeraEngine } from "../src/engine.js"
import { getSharedOcrProvider } from "../src/ocr.js"
import { createMaskeraMcpServer } from "../src/server.js"

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()
    await fn?.()
  }
})

function makeScreenshotPng(lines: readonly string[]): Uint8Array {
  const canvas = createCanvas(760, 60 + lines.length * 28)
  const ctx = canvas.getContext("2d")
  ctx.fillStyle = "#ffffff"
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.fillStyle = "#18181b"
  ctx.font = "14px Helvetica, Arial, sans-serif"
  let y = 36
  for (const line of lines) {
    ctx.fillText(line, 24, y)
    y += 26
  }
  return new Uint8Array(canvas.toBuffer("image/png"))
}

describe("@maskera/mcp local image OCR redaction", () => {
  it("reads and redacts PNG screenshots via maskera_read_file and maskera_redact_file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "maskera-mcp-img-"))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))

    const png = makeScreenshotPng([
      "Personnummer: 19900101-2385",
      "Telefon: 070-174 06 58",
      "E-post: anna.testsson@example.com",
    ])
    const inputPath = join(dir, "screenshot.png")
    const outputPath = join(dir, "screenshot.masked.png")
    writeFileSync(inputPath, png)

    const engine = createMaskeraEngine({ defaultMode: "rules" })
    const server = createMaskeraMcpServer({ allowedRoots: [dir], engine })

    const readRes = await server.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "maskera_read_file", arguments: { path: inputPath } },
    })
    const readText = (readRes?.result as { content?: Array<{ text?: string }> })?.content?.[0]?.text
    const readPayload = JSON.parse(readText ?? "{}") as {
      format: string
      redacted: string
      total_redactions: number
    }
    expect(readPayload.format).toBe("image")
    expect(readPayload.total_redactions).toBeGreaterThanOrEqual(2)
    expect(readPayload.redacted).not.toContain("19900101-2385")
    expect(readPayload.redacted).toContain("[PERSONNUMMER_1]")

    const redactRes = await server.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "maskera_redact_file",
        arguments: { input_path: inputPath, output_path: outputPath },
      },
    })
    const redactText = (redactRes?.result as { content?: Array<{ text?: string }> })?.content?.[0]
      ?.text
    const redactPayload = JSON.parse(redactText ?? "{}") as {
      format: string
      verified: boolean
      total_redactions: number
    }
    expect(redactPayload.format).toBe("image")
    expect(redactPayload.verified).toBe(true)
    expect(redactPayload.total_redactions).toBeGreaterThanOrEqual(2)

    const maskedBytes = new Uint8Array(readFileSync(outputPath))
    expect(extractImageMetadata(maskedBytes)).toEqual({})
    const reRead = await extractFileText(maskedBytes, {
      fileName: outputPath,
      ocrProvider: getSharedOcrProvider(),
    })
    expect(reRead.text).not.toContain("19900101-2385")
    expect(reRead.text).not.toContain("070-174 06 58")
  }, 30_000)

  it("exits cleanly without hanging after CLI redact and guard on PNG screenshots", async () => {
    const dir = mkdtempSync(join(tmpdir(), "maskera-mcp-cli-ocr-"))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))

    const cliDist = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "cli.js")
    expect(existsSync(cliDist)).toBe(true)

    const shotPath = join(dir, "shot.png")
    const outPath = join(dir, "shot.masked.png")
    writeFileSync(shotPath, makeScreenshotPng(["Personnummer: 19900101-2385"]))

    const redactRun = spawnSync(
      process.execPath,
      [cliDist, "redact", shotPath, "--rules-only", "--out", outPath],
      { encoding: "utf8", timeout: 10_000 },
    )
    expect(redactRun.signal).toBeNull()
    expect(redactRun.status).toBe(0)
    expect(redactRun.stdout).toContain("verified=true")
    expect(existsSync(outPath)).toBe(true)

    const guardRun = spawnSync(
      process.execPath,
      [cliDist, "guard", "--file", shotPath, "--rules-only"],
      { encoding: "utf8", timeout: 10_000 },
    )
    expect(guardRun.signal).toBeNull()
    expect(guardRun.status).toBe(2)
    expect(guardRun.stderr).toContain("Blocked: detected")
  }, 30_000)

  it("advertises image in MCP outputSchema for file tools", async () => {
    const server = createMaskeraMcpServer({
      engine: createMaskeraEngine({ defaultMode: "rules" }),
      allowedRoots: [tmpdir()],
    })
    const listRes = await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" })
    const tools =
      (
        listRes?.result as
          | {
              tools?: Array<{
                name: string
                outputSchema?: { properties?: { format?: { enum?: string[] } } }
              }>
            }
          | undefined
      )?.tools ?? []
    for (const toolName of ["maskera_read_file", "maskera_redact_file"]) {
      const tool = tools.find((t) => t.name === toolName)
      expect(tool?.outputSchema?.properties?.format?.enum).toContain("image")
    }
  })
})

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { extractFileText, extractImageMetadata } from "@maskera/files"
import { createCanvas } from "@napi-rs/canvas"
import { afterEach, describe, expect, it } from "vitest"
import { createMaskeraEngine } from "../src/engine.js"
import { getSharedOcrProvider } from "../src/ocr.js"
import { startMaskeraProxy } from "../src/proxy.js"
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

  it("redacts inline base64 screenshots in proxy when ocr: true and restores placeholders in reply", async () => {
    const receivedBodies: string[] = []
    const upstream = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on("data", (c) => chunks.push(c))
      req.on("end", () => {
        receivedBodies.push(Buffer.concat(chunks).toString("utf8"))
        res.writeHead(200, { "content-type": "application/json" })
        res.end(
          JSON.stringify({
            id: "msg_ocr_1",
            type: "message",
            role: "assistant",
            content: [{ type: "text", text: "Jag ser personnummer [PERSONNUMMER_1]." }],
          }),
        )
      })
    })
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve))
    const addr = upstream.address()
    const upstreamUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`
    cleanups.push(() => new Promise<void>((resolve) => upstream.close(() => resolve())))

    const proxy = await startMaskeraProxy({
      port: 0,
      upstream: upstreamUrl,
      defaultMode: "rules",
      ocr: true,
      blockBinary: true,
    })
    cleanups.push(() => proxy.close())

    const screenshot = makeScreenshotPng(["Personnummer: 19900101-2385", "Telefon: 070-174 06 58"])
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
                type: "image",
                source: {
                  type: "base64",
                  media_type: "image/png",
                  data: Buffer.from(screenshot).toString("base64"),
                },
              },
            ],
          },
        ],
      }),
    })
    expect(res.status).toBe(200)
    expect(res.headers.get("x-maskera-warning")).toBeNull()
    const reply = (await res.json()) as { content: Array<{ text: string }> }
    // Restored locally from the vault entry created during image OCR!
    expect(reply.content[0]?.text).toContain("19900101-2385")

    const upstreamReq = JSON.parse(receivedBodies[0] ?? "{}") as {
      messages: Array<{ content: Array<{ source: { data: string; media_type: string } }> }>
    }
    const forwardedPng = new Uint8Array(
      Buffer.from(upstreamReq.messages[0]?.content[0]?.source.data ?? "", "base64"),
    )
    const reExtracted = await extractFileText(forwardedPng, {
      fileName: "forwarded.png",
      ocrProvider: getSharedOcrProvider(),
    })
    expect(reExtracted.text).not.toContain("19900101-2385")
    expect(reExtracted.text).not.toContain("070-174 06 58")
  }, 30_000)
})

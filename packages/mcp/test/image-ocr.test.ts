import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { extractFileText, extractImageMetadata, redactFile } from "@maskera/files"
import { createCanvas } from "@napi-rs/canvas"
import { redact } from "maskera"
import { afterEach, describe, expect, it } from "vitest"
import { createMaskeraEngine } from "../src/engine.js"
import { getSharedOcrProviderAsync } from "../src/ocr.js"
import { redactLlmRequestBody, startMaskeraProxy } from "../src/proxy.js"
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
  it("reads PNG screenshots locally but refuses to write unverified pixels", async () => {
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
    expect(redactRes?.result).toMatchObject({ isError: true })
    expect(existsSync(outputPath)).toBe(false)

    // Keep an independent OCR check on private working bytes, even though no file was released.
    const ocr = await import("../src/ocr.js")
    const local = await redactFile(png, redact, {
      ocrProvider: await ocr.getSharedOcrProviderAsync(),
    })
    expect(local.verified).toBe(false)
    expect(local.totalRedactions).toBeGreaterThanOrEqual(2)
    const maskedBytes = local.bytes
    expect(extractImageMetadata(maskedBytes)).toEqual({})
    const reRead = await extractFileText(maskedBytes, {
      fileName: outputPath,
      ocrProvider: await getSharedOcrProviderAsync(),
    })
    expect(reRead.text).not.toContain("19900101-2385")
    expect(reRead.text).not.toContain("070-174 06 58")
  }, 30_000)

  it("keeps OCR previews private and blocks inline screenshots with ocr enabled", async () => {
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
    expect(res.status).toBe(415)
    expect(receivedBodies).toHaveLength(0)
    const ocr = await import("../src/ocr.js")
    const preview = await redactFile(screenshot, redact, {
      ocrProvider: await ocr.getSharedOcrProviderAsync(),
    })
    expect(preview.verified).toBe(false)
    const forwardedPng = preview.bytes
    const reExtracted = await extractFileText(forwardedPng, {
      fileName: "forwarded.png",
      ocrProvider: await getSharedOcrProviderAsync(),
    })
    expect(reExtracted.text).not.toContain("19900101-2385")
    expect(reExtracted.text).not.toContain("070-174 06 58")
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
    expect(redactRun.status).not.toBe(0)
    expect(redactRun.stderr).toContain("Unverified")
    expect(existsSync(outPath)).toBe(false)

    const guardRun = spawnSync(
      process.execPath,
      [cliDist, "guard", "--file", shotPath, "--rules-only", "--no-proxy"],
      { encoding: "utf8", timeout: 10_000 },
    )
    expect(guardRun.signal).toBeNull()
    expect(guardRun.status).toBe(2)
    expect(guardRun.stderr).toContain("Blocked: detected")
  }, 30_000)

  it("handles concurrent multimodal proxy --ocr requests and fails closed on corrupt/bomb images", async () => {
    const receivedBodies: Array<Record<string, unknown>> = []
    const upstream = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on("data", (c) => chunks.push(c as Buffer))
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>
        receivedBodies.push(body)
        res.writeHead(200, { "content-type": "application/json" })
        res.end(
          JSON.stringify({
            id: "msg_stress",
            type: "message",
            role: "assistant",
            content: [{ type: "text", text: "Mottaget [PERSONNUMMER_1] och [TELEFON_1]." }],
          }),
        )
      })
    })
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve()))
    cleanups.push(() => new Promise<void>((resolve) => upstream.close(() => resolve())))
    const upAddr = upstream.address()
    const upPort = typeof upAddr === "object" && upAddr ? upAddr.port : 0

    const proxy = await startMaskeraProxy({
      host: "127.0.0.1",
      port: 0,
      upstream: `http://127.0.0.1:${upPort}`,
      engine: createMaskeraEngine({ defaultMode: "rules" }),
      ocr: true,
      restoreResponses: true,
    })
    cleanups.push(() => proxy.close())

    const png1 = makeScreenshotPng(["Personnummer: 19900101-2385"])
    const png2 = makeScreenshotPng(["Telefon: 070-174 06 58"])
    const wrappedB64 = Buffer.from(png2)
      .toString("base64")
      .replace(/.{1,76}/g, "$&\n")

    // Fire 4 concurrent valid multimodal requests across Anthropic, OpenAI image_url (uppercase + wrapped), and input_image
    const reqs = [
      fetch(`${proxy.url}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-maskera-session": "stress-a" },
        body: JSON.stringify({
          model: "claude-sonnet-4-6",
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "Kolla 19900101-2385 och 070-174 06 58" },
                {
                  type: "image",
                  source: {
                    type: "base64",
                    media_type: "image/png",
                    data: Buffer.from(png1).toString("base64"),
                  },
                },
              ],
            },
          ],
        }),
      }),
      fetch(`${proxy.url}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-maskera-session": "stress-b" },
        body: JSON.stringify({
          model: "gpt-4o",
          messages: [
            {
              role: "user",
              content: [
                {
                  type: "image_url",
                  image_url: { url: `  DATA:IMAGE/PNG;BASE64,${wrappedB64}  ` },
                },
              ],
            },
          ],
        }),
      }),
      fetch(`${proxy.url}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-maskera-session": "stress-c" },
        body: JSON.stringify({
          model: "gpt-4o",
          input: [
            {
              role: "user",
              content: [
                {
                  type: "input_image",
                  image_url: `data:image/png;base64,${Buffer.from(png1).toString("base64")}`,
                },
              ],
            },
          ],
        }),
      }),
      fetch(`${proxy.url}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-maskera-session": "stress-d" },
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
                    data: Buffer.from(png2).toString("base64"),
                  },
                },
              ],
            },
          ],
        }),
      }),
    ]

    const responses = await Promise.all(reqs)
    for (const r of responses) {
      expect(r.status).toBe(415)
    }
    expect(receivedBodies).toHaveLength(0)

    // Decompression bomb PNG (IHDR 65535x65535) must fail closed with HTTP 415 and NEVER reach upstream
    const bombPng = new Uint8Array(33)
    bombPng.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
    const view = new DataView(bombPng.buffer)
    view.setUint32(8, 13, false)
    bombPng.set([0x49, 0x48, 0x44, 0x52], 12)
    view.setUint32(16, 65_535, false)
    view.setUint32(20, 65_535, false)

    const bombRes = await fetch(`${proxy.url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-maskera-session": "stress-bomb" },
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
                  data: Buffer.from(bombPng).toString("base64"),
                },
              },
            ],
          },
        ],
      }),
    })
    expect(bombRes.status).toBe(415)
    expect(receivedBodies).toHaveLength(0)

    // SVG disguised as image/png must ALSO fail closed with HTTP 415 under --ocr even without --block-binary
    const svgDisguised = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg"><text>19900101-2385</text></svg>',
    ).toString("base64")
    const svgRes = await fetch(`${proxy.url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-maskera-session": "stress-svg" },
      body: JSON.stringify({
        model: "claude-sonnet-4-6",
        messages: [
          {
            role: "user",
            content: [
              {
                type: "image",
                source: { type: "base64", media_type: "image/png", data: svgDisguised },
              },
            ],
          },
        ],
      }),
    })
    expect(svgRes.status).toBe(415)
    expect(receivedBodies).toHaveLength(0)
  }, 45_000)

  it("blocks images in batches, data URLs and input files and advertises text-only drafts", async () => {
    const pngBytes = makeScreenshotPng(["Personnummer: 19900101-2385"])
    const b64 = Buffer.from(pngBytes).toString("base64")
    const cases: Array<[string, Record<string, unknown>]> = [
      [
        "anthropic-batch",
        {
          requests: [
            {
              custom_id: "r1",
              params: {
                messages: [
                  {
                    role: "user",
                    content: [
                      {
                        type: "image",
                        source: { type: "base64", media_type: "image/png", data: b64 },
                      },
                    ],
                  },
                ],
              },
            },
          ],
        },
      ],
      [
        "parameterized-data-url",
        {
          messages: [
            {
              role: "user",
              content: [
                {
                  type: "image_url",
                  image_url: { url: `data:image/png;charset=utf-8;base64,${b64}` },
                },
              ],
            },
          ],
        },
      ],
      [
        "input-image-object-url",
        {
          input: [
            {
              role: "user",
              content: [
                { type: "input_image", image_url: { url: `data:image/png;base64,${b64}` } },
              ],
            },
          ],
        },
      ],
      [
        "input-file-image",
        {
          input: [
            {
              role: "user",
              content: [
                {
                  type: "input_file",
                  filename: "screen.png",
                  file_data: `data:image/png;base64,${b64}`,
                },
              ],
            },
          ],
        },
      ],
    ]

    for (const [label, body] of cases) {
      await expect(
        redactLlmRequestBody(body, async (s) => s),
        label,
      ).rejects.toThrow(/unverified/i)
    }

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
    expect(
      tools.find((t) => t.name === "maskera_read_file")?.outputSchema?.properties?.format?.enum,
    ).toContain("image")
    expect(
      tools.find((t) => t.name === "maskera_redact_file")?.outputSchema?.properties?.format?.enum,
    ).toEqual(["text"])
  })
})

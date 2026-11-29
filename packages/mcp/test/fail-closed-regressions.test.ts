import { createServer } from "node:http"
import { zipSync } from "fflate"
import { afterEach, describe, expect, it } from "vitest"
import { renderInspectorHtml } from "../src/inspector"
import { redactLlmRequestBody, startMaskeraProxy } from "../src/proxy"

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

  it("fails closed when base64 DOCX redaction throws or leaves unverified leaks even with blockBinary=false", async () => {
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

    // 1. Document redactor returns verified: false -> MUST throw (fail closed)
    await expect(
      redactLlmRequestBody(body, async (t) => t, {
        redactDocument: async (bytes) => ({
          bytes,
          format: "docx",
          mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          totalRedactions: 0,
          redactedPages: [],
          scannedPages: [],
          metadataCleared: [],
          verified: false,
          leaks: [TEST_PNR],
          warnings: [],
        }),
      }),
    ).rejects.toThrow(/verification failed/i)

    // 2. Document redactor throws -> MUST throw (fail closed)
    await expect(
      redactLlmRequestBody(body, async (t) => t, {
        redactDocument: async () => {
          throw new Error("corrupt model during docx redaction")
        },
      }),
    ).rejects.toThrow(/corrupt model/i)
  })

  it("returns HTTP 502 with 0 upstream bytes when proxy encounters a corrupt DOCX attachment with default blockBinary=false", async () => {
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

    expect(res.status).toBe(502)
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
})

import { redact } from "@maskera/core"
import { createCanvas } from "@napi-rs/canvas"
import { afterAll, describe, expect, it } from "vitest"
import { createTesseractOcrProvider, extractFileText, redactFile } from "../src/index"

// Own file so Vitest runs its OCR worker in parallel with image-ocr.stress.test.ts.
const sharedOcr = createTesseractOcrProvider()

afterAll(async () => {
  await sharedOcr.terminate?.()
})

function makeCanvasBytes(
  width: number,
  height: number,
  draw: (
    ctx: ReturnType<ReturnType<typeof createCanvas>["getContext"]>,
    w: number,
    h: number,
  ) => void,
  format: "png" | "jpeg" = "png",
): Uint8Array {
  const canvas = createCanvas(width, height)
  draw(canvas.getContext("2d"), width, height)
  const buf = format === "jpeg" ? canvas.toBuffer("image/jpeg", 40) : canvas.toBuffer("image/png")
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
}

describe("image OCR adversarial layout stress suite", () => {
  it("achieves 100% redaction and 0 post-burn leaks across 12 adversarial visual layouts", async () => {
    const cases: Array<{
      name: string
      fileName: string
      bytes: Uint8Array
      expected: string[]
    }> = [
      {
        name: "small-10px-light",
        fileName: "small-10px.png",
        bytes: makeCanvasBytes(900, 180, (ctx, w, h) => {
          ctx.fillStyle = "#ffffff"
          ctx.fillRect(0, 0, w, h)
          ctx.fillStyle = "#111111"
          ctx.font = "10px sans-serif"
          ctx.fillText(
            "PNR: 19900101-2385   Tel: 070-174 06 58   Mail: anna.testsson@example.com",
            20,
            60,
          )
        }),
        expected: ["19900101-2385", "070-174 06 58", "anna.testsson@example.com"],
      },
      {
        name: "low-contrast-gray",
        fileName: "low-contrast.png",
        bytes: makeCanvasBytes(900, 200, (ctx, w, h) => {
          ctx.fillStyle = "#ffffff"
          ctx.fillRect(0, 0, w, h)
          ctx.fillStyle = "#71717a"
          ctx.font = "15px sans-serif"
          ctx.fillText("PNR: 19900101-2385  E-post: anna.testsson@example.com", 24, 90)
        }),
        expected: ["19900101-2385", "anna.testsson@example.com"],
      },
      {
        name: "dark-muted-gray",
        fileName: "dark-muted.png",
        bytes: makeCanvasBytes(900, 200, (ctx, w, h) => {
          ctx.fillStyle = "#09090b"
          ctx.fillRect(0, 0, w, h)
          ctx.fillStyle = "#a1a1aa"
          ctx.font = "16px sans-serif"
          ctx.fillText(
            "PNR: 19900101-2385  Telefon: 070-174 06 58  anna.testsson@example.com",
            24,
            90,
          )
        }),
        expected: ["19900101-2385", "070-174 06 58", "anna.testsson@example.com"],
      },
      {
        name: "mixed-dark-header-light-body",
        fileName: "mixed-header.png",
        bytes: makeCanvasBytes(900, 320, (ctx, w, h) => {
          ctx.fillStyle = "#ffffff"
          ctx.fillRect(0, 0, w, h)
          ctx.fillStyle = "#18181b"
          ctx.fillRect(0, 0, w, 72)
          ctx.fillStyle = "#fafafa"
          ctx.font = "18px sans-serif"
          ctx.fillText("Header: anna.testsson@example.com", 24, 44)
          ctx.fillStyle = "#111111"
          ctx.fillText("Personnummer: 19900101-2385", 24, 150)
          ctx.fillText("Telefon: 070-174 06 58", 24, 210)
        }),
        expected: ["anna.testsson@example.com", "19900101-2385", "070-174 06 58"],
      },
      {
        name: "mixed-dark-sidebar-light-main",
        fileName: "mixed-sidebar.png",
        bytes: makeCanvasBytes(900, 320, (ctx, w, h) => {
          ctx.fillStyle = "#ffffff"
          ctx.fillRect(0, 0, w, h)
          ctx.fillStyle = "#18181b"
          ctx.fillRect(0, 0, 260, h)
          ctx.fillStyle = "#fafafa"
          ctx.font = "16px sans-serif"
          ctx.fillText("070-174 06 58", 20, 80)
          ctx.fillStyle = "#111111"
          ctx.font = "18px sans-serif"
          ctx.fillText("PNR: 19900101-2385", 300, 100)
          ctx.fillText("Mail: anna.testsson@example.com", 300, 160)
        }),
        expected: ["070-174 06 58", "19900101-2385", "anna.testsson@example.com"],
      },
      {
        name: "transparent-white-text",
        fileName: "transparent-white.png",
        bytes: makeCanvasBytes(900, 220, (ctx) => {
          ctx.fillStyle = "#ffffff"
          ctx.font = "20px sans-serif"
          ctx.fillText("Personnummer: 19900101-2385", 30, 80)
          ctx.fillText("Mobil: 070-174 06 58", 30, 140)
        }),
        expected: ["19900101-2385", "070-174 06 58"],
      },
      {
        name: "colored-badge-bg",
        fileName: "colored-badges.png",
        bytes: makeCanvasBytes(900, 240, (ctx, w, h) => {
          ctx.fillStyle = "#ffffff"
          ctx.fillRect(0, 0, w, h)
          ctx.fillStyle = "#fef08a"
          ctx.fillRect(20, 40, 500, 44)
          ctx.fillStyle = "#713f12"
          ctx.font = "16px sans-serif"
          ctx.fillText("E-post: anna.testsson@example.com", 32, 68)
          ctx.fillStyle = "#dbeafe"
          ctx.fillRect(20, 110, 380, 44)
          ctx.fillStyle = "#1e3a8a"
          ctx.fillText("PNR: 19900101-2385", 32, 138)
        }),
        expected: ["anna.testsson@example.com", "19900101-2385"],
      },
      {
        name: "skewed-3deg-photo",
        fileName: "skewed-photo.png",
        bytes: makeCanvasBytes(900, 260, (ctx, w, h) => {
          ctx.fillStyle = "#f4f4f5"
          ctx.fillRect(0, 0, w, h)
          ctx.save()
          ctx.translate(60, 40)
          ctx.rotate((3 * Math.PI) / 180)
          ctx.fillStyle = "#18181b"
          ctx.font = "20px sans-serif"
          ctx.fillText("Patient: 19900101-2385", 0, 50)
          ctx.fillText("Telefon: 070-174 06 58", 0, 110)
          ctx.restore()
        }),
        expected: ["19900101-2385", "070-174 06 58"],
      },
      {
        name: "jpeg-q40-artifacts",
        fileName: "compressed.jpg",
        bytes: makeCanvasBytes(
          900,
          220,
          (ctx, w, h) => {
            ctx.fillStyle = "#ffffff"
            ctx.fillRect(0, 0, w, h)
            ctx.fillStyle = "#111111"
            ctx.font = "18px sans-serif"
            ctx.fillText("PNR: 19900101-2385   Tel: 070-174 06 58", 24, 90)
          },
          "jpeg",
        ),
        expected: ["19900101-2385", "070-174 06 58"],
      },
      {
        name: "multi-column-table",
        fileName: "table.png",
        bytes: makeCanvasBytes(960, 280, (ctx, w, h) => {
          ctx.fillStyle = "#ffffff"
          ctx.fillRect(0, 0, w, h)
          ctx.fillStyle = "#111111"
          ctx.font = "16px sans-serif"
          ctx.fillText("Personnummer", 24, 50)
          ctx.fillText("Telefon", 340, 50)
          ctx.fillText("E-post", 600, 50)
          ctx.fillText("19900101-2385", 24, 110)
          ctx.fillText("070-174 06 58", 340, 110)
          ctx.fillText("anna.testsson@example.com", 600, 110)
        }),
        expected: ["19900101-2385", "070-174 06 58", "anna.testsson@example.com"],
      },
      {
        name: "centenarian-plus-pnr-and-mono",
        fileName: "centenarian.png",
        bytes: makeCanvasBytes(900, 200, (ctx, w, h) => {
          ctx.fillStyle = "#ffffff"
          ctx.fillRect(0, 0, w, h)
          ctx.fillStyle = "#111111"
          ctx.font = "18px monospace"
          ctx.fillText("19000101+9801   202100-4748", 24, 90)
        }),
        expected: ["19000101+9801", "202100-4748"],
      },
      {
        name: "dense-40-line-scroll-capture",
        fileName: "dense-40.png",
        bytes: makeCanvasBytes(900, 1100, (ctx, w, h) => {
          ctx.fillStyle = "#ffffff"
          ctx.fillRect(0, 0, w, h)
          ctx.fillStyle = "#111111"
          ctx.font = "15px sans-serif"
          for (let i = 0; i < 38; i++) {
            ctx.fillText(`Rad ${i + 1}: vanlig anteckning utan personuppgifter`, 24, 30 + i * 26)
          }
          ctx.fillText("Rad 39: PNR 19900101-2385 och tel 070-174 06 58", 24, 30 + 38 * 26)
          ctx.fillText("Rad 40: kontakt anna.testsson@example.com", 24, 30 + 39 * 26)
        }),
        expected: ["19900101-2385", "070-174 06 58", "anna.testsson@example.com"],
      },
    ]

    for (const tc of cases) {
      const res = await redactFile(tc.bytes, (t) => redact(t), {
        fileName: tc.fileName,
        ocrProvider: sharedOcr,
        verify: true,
      })
      expect(res.verified).toBe(false)
      expect(res.verification.state, `${tc.name} failed post-redaction verification`).toBe(
        "unverified",
      )
      const post = await extractFileText(res.bytes, {
        fileName: "out.png",
        ocrProvider: sharedOcr,
      })
      for (const expected of tc.expected) {
        const compactExpected = expected.replace(/\s+/g, "")
        expect(
          res.redactions.some((r) => r.value.replace(/\s+/g, "") === compactExpected),
          `${tc.name} missed expected PII: ${expected} (extracted: ${res.extractedText})`,
        ).toBe(true)
        expect(
          post.text.replace(/\s+/g, ""),
          `${tc.name} leaked PII after pixel burn: ${expected}`,
        ).not.toContain(compactExpected)
      }
    }
  }, 60_000)
})

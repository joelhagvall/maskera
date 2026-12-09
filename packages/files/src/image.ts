import type { Redaction } from "@maskera/core"
import type {
  Canvas2DLike,
  DecodedImageLike,
  ExtractedFile,
  ImageCanvasProvider,
  ImageRedactionBoxInfo,
  ImageRedactionStyle,
  ManualRedactionBox,
  OcrProvider,
  OcrResult,
  OcrWord,
  TextRedactor,
} from "./types"
import { countByLabel } from "./xml"

export const MAX_IMAGE_DIMENSION = 12_000
export const MAX_IMAGE_PIXELS = 40_000_000
const MAX_METADATA_CHUNKS = 4_096
const MAX_OCR_PIXELS = 9_000_000
const OCR_UPSCALE_THRESHOLD = 1_500
const DARK_MODE_LUMA_THRESHOLD = 110
const TESSERACT_PGM_CAPABLE = Symbol("maskera.tesseractPgmCapable")

export function supportsPgmOcr(provider: OcrProvider | undefined): boolean {
  return Boolean(
    provider && (provider as unknown as Record<symbol, unknown>)[TESSERACT_PGM_CAPABLE],
  )
}

interface Canvas2DContextLike {
  fillStyle: string
  strokeStyle?: string
  font: string
  textAlign: string
  textBaseline: string
  imageSmoothingEnabled?: boolean
  fillRect(x: number, y: number, w: number, h: number): void
  fillText(text: string, x: number, y: number, maxWidth?: number): void
  drawImage(image: unknown, dx: number, dy: number, dw?: number, dh?: number): void
  getImageData(sx: number, sy: number, sw: number, sh: number): ImageData
  putImageData(imageData: ImageData, dx: number, dy: number): void
  measureText?(text: string): { width: number }
  save(): void
  restore(): void
  beginPath?(): void
  rect?(x: number, y: number, w: number, h: number): void
  clip?(): void
}

export interface PixelRedactionBox {
  x0: number
  y0: number
  x1: number
  y1: number
  label: string
  replacement: string
  manual?: boolean
}

export interface TrackedOcrWord {
  start: number
  end: number
  text: string
  word: OcrWord
}

export interface TesseractOcrOptions {
  /** Tesseract language string. Default `"swe+eng"` (handles Swedish å/ä/ö and `@` in emails). */
  lang?: string
  /** Directory or URL base containing `<lang>.traineddata.gz`. */
  langPath?: string
  /** Optional local URL/path to Tesseract worker script (required under MV3 CSP). */
  workerPath?: string
  /** Optional local URL/path to Tesseract WASM core directory or script. */
  corePath?: string
  /** Set `false` in MV3 extensions where blob workers cannot resolve extension URLs. */
  workerBlobURL?: boolean
  /** Cache strategy passed to tesseract.js (`"none"` by default for strict determinism). */
  cacheMethod?: "write" | "readOnly" | "refresh" | "none"
  /** Max concurrent Tesseract workers spawned lazily on parallel load (default: up to 4 in Node, 1 in browsers). */
  maxWorkers?: number
}

const matchBytes = (b: Uint8Array, off: number, seq: readonly number[]) =>
  seq.every((v, i) => b[off + i] === v)

export const isPng = (b: Uint8Array) =>
  b.byteLength >= 24 && matchBytes(b, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

export const isJpeg = (b: Uint8Array) => b.byteLength >= 16 && matchBytes(b, 0, [0xff, 0xd8, 0xff])

export const isWebp = (b: Uint8Array) =>
  b.byteLength >= 16 &&
  matchBytes(b, 0, [0x52, 0x49, 0x46, 0x46]) &&
  matchBytes(b, 8, [0x57, 0x45, 0x42, 0x50])

export const isGif = (b: Uint8Array) =>
  b.byteLength >= 14 &&
  matchBytes(b, 0, [0x47, 0x49, 0x46, 0x38]) &&
  (b[4] === 0x37 || b[4] === 0x39) &&
  b[5] === 0x61

export const isBmp = (b: Uint8Array) => b.byteLength >= 26 && b[0] === 0x42 && b[1] === 0x4d

/**
 * Parses pixel dimensions directly from raw PNG/JPEG/WebP/GIF/BMP headers
 * BEFORE calling a native/browser image decoder, preventing decompression bombs
 * (e.g. a 100-byte PNG declaring 65535x65535 pixels) from allocating gigabytes.
 */
export function inspectImageHeaderDimensions(
  bytes: Uint8Array,
): { width: number; height: number } | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)

  if (isPng(bytes) && bytes.byteLength >= 24) {
    // IHDR chunk starts at byte 8: length(4) + "IHDR"(4) + width(4) + height(4)
    if (bytes[12] === 0x49 && bytes[13] === 0x48 && bytes[14] === 0x44 && bytes[15] === 0x52) {
      return {
        width: view.getUint32(16, false),
        height: view.getUint32(20, false),
      }
    }
    return null
  }

  if (isGif(bytes) && bytes.byteLength >= 10) {
    return {
      width: view.getUint16(6, true),
      height: view.getUint16(8, true),
    }
  }

  if (isBmp(bytes)) {
    const dibSize = view.getUint32(14, true)
    if (dibSize >= 40 && bytes.byteLength >= 26) {
      return {
        width: Math.abs(view.getInt32(18, true)),
        height: Math.abs(view.getInt32(22, true)),
      }
    }
    if (dibSize === 12 && bytes.byteLength >= 22) {
      return {
        width: view.getUint16(18, true),
        height: view.getUint16(20, true),
      }
    }
    return null
  }

  if (isWebp(bytes) && bytes.byteLength >= 30) {
    const fourcc = fourccAt(bytes, 12)
    if (fourcc === "VP8X" && bytes.byteLength >= 30) {
      const w = 1 + ((bytes[24] ?? 0) | ((bytes[25] ?? 0) << 8) | ((bytes[26] ?? 0) << 16))
      const h = 1 + ((bytes[27] ?? 0) | ((bytes[28] ?? 0) << 8) | ((bytes[29] ?? 0) << 16))
      return { width: w, height: h }
    }
    if (fourcc === "VP8 " && bytes.byteLength >= 30) {
      return {
        width: view.getUint16(26, true) & 0x3fff,
        height: view.getUint16(28, true) & 0x3fff,
      }
    }
    if (fourcc === "VP8L" && bytes.byteLength >= 25 && bytes[20] === 0x2f) {
      const bits = view.getUint32(21, true)
      return {
        width: (bits & 0x3fff) + 1,
        height: ((bits >>> 14) & 0x3fff) + 1,
      }
    }
    return null
  }

  if (isJpeg(bytes)) {
    let offset = 2
    let segments = 0
    while (offset + 4 <= bytes.byteLength && segments < MAX_METADATA_CHUNKS) {
      segments += 1
      if (bytes[offset] !== 0xff) break
      while (offset < bytes.byteLength && bytes[offset] === 0xff) offset += 1
      if (offset >= bytes.byteLength) break
      const marker = bytes[offset] ?? 0
      offset += 1
      if (marker === 0xd9 || marker === 0xda) break
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue
      if (offset + 2 > bytes.byteLength) break
      const segLen = ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0)
      if (segLen < 2 || offset + segLen > bytes.byteLength) break
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      if (isSof && segLen >= 7) {
        return {
          height: ((bytes[offset + 3] ?? 0) << 8) | (bytes[offset + 4] ?? 0),
          width: ((bytes[offset + 5] ?? 0) << 8) | (bytes[offset + 6] ?? 0),
        }
      }
      offset += segLen
    }
  }

  return null
}

function decodeLatin1(bytes: Uint8Array): string {
  return new TextDecoder("latin1").decode(bytes)
}

function decodeUtf8Lossy(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes)
}

function extractPrintableAsciiRuns(bytes: Uint8Array, maxChars = 4_000): string {
  const runs: string[] = []
  let current = ""
  let total = 0
  for (let i = 0; i < bytes.byteLength && total < maxChars; i++) {
    const b = bytes[i] ?? 0
    if ((b >= 0x20 && b <= 0x7e) || b >= 0xc0) {
      current += String.fromCharCode(b)
    } else {
      if (current.trim().length >= 4) {
        runs.push(current.trim())
        total += current.length
      }
      current = ""
    }
  }
  if (current.trim().length >= 4 && total < maxChars) {
    runs.push(current.trim())
  }
  return runs.join(" ")
}

/**
 * Safely inspects image container metadata chunks (PNG tEXt/iTXt/zTXt/eXIf,
 * JPEG COM/APP1 EXIF/XMP, WebP EXIF/XMP, GIF comments) without external
 * dependencies. Used both to report scrubbed metadata and to verify zero
 * residual metadata survives in redacted PNG outputs.
 */
const fourccAt = (b: Uint8Array, o: number) =>
  String.fromCharCode(b[o] ?? 0, b[o + 1] ?? 0, b[o + 2] ?? 0, b[o + 3] ?? 0)

export function extractImageMetadata(bytes: Uint8Array): Record<string, string> {
  const meta: Record<string, string> = {}

  if (isPng(bytes)) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    let offset = 8
    let chunks = 0
    while (offset + 12 <= bytes.byteLength && chunks < MAX_METADATA_CHUNKS) {
      chunks += 1
      const length = view.getUint32(offset, false)
      const type = fourccAt(bytes, offset + 4)
      const dataStart = offset + 8
      const dataEnd = dataStart + length
      if (dataEnd + 4 > bytes.byteLength) break
      const data = bytes.subarray(dataStart, dataEnd)

      if (type === "tEXt") {
        const nul = data.indexOf(0)
        if (nul > 0) {
          const key = decodeLatin1(data.subarray(0, nul)).trim()
          if (key) meta[`PNG:${key}`] = decodeLatin1(data.subarray(nul + 1)).trim()
        }
      } else if (type === "iTXt") {
        const nul = data.indexOf(0)
        if (nul > 0) {
          const key = decodeLatin1(data.subarray(0, nul)).trim()
          const langNul = data.indexOf(0, nul + 3)
          const transNul = langNul >= 0 ? data.indexOf(0, langNul + 1) : -1
          if (key && transNul >= 0) {
            meta[`PNG:${key}`] =
              (data[nul + 1] ?? 0) === 0 ? decodeUtf8Lossy(data.subarray(transNul + 1)).trim() : ""
          }
        }
      } else if (type === "zTXt") {
        const nul = data.indexOf(0)
        if (nul > 0) {
          const key = decodeLatin1(data.subarray(0, nul)).trim()
          if (key) meta[`PNG:${key}`] = "[compressed]"
        }
      } else if (type === "eXIf") {
        meta["PNG:eXIf"] = extractPrintableAsciiRuns(data)
      } else if (type === "IEND") {
        break
      }

      offset = dataEnd + 4
    }
    return meta
  }

  if (isJpeg(bytes)) {
    let offset = 2
    let segments = 0
    while (offset + 4 <= bytes.byteLength && segments < MAX_METADATA_CHUNKS) {
      segments += 1
      if (bytes[offset] !== 0xff) break
      while (offset < bytes.byteLength && bytes[offset] === 0xff) offset += 1
      if (offset >= bytes.byteLength) break
      const marker = bytes[offset++] ?? 0
      if (marker === 0xd9 || marker === 0xda) break
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue
      if (offset + 2 > bytes.byteLength) break
      const segLen = ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0)
      if (segLen < 2 || offset + segLen > bytes.byteLength) break
      const payload = bytes.subarray(offset + 2, offset + segLen)

      if (marker === 0xfe) {
        const comment = decodeUtf8Lossy(payload).trim()
        if (comment) meta["JPEG:COM"] = comment
      } else if (marker === 0xe1) {
        const header = decodeLatin1(payload.subarray(0, Math.min(29, payload.byteLength)))
        if (header.startsWith("Exif\0\0")) {
          meta["JPEG:EXIF"] = extractPrintableAsciiRuns(payload.subarray(6))
        } else if (header.startsWith("http://ns.adobe.com/xap/1.0/")) {
          meta["JPEG:XMP"] = decodeUtf8Lossy(payload.subarray(29)).trim().slice(0, 4_000)
        } else {
          meta["JPEG:APP1"] = extractPrintableAsciiRuns(payload)
        }
      } else if (marker === 0xed) {
        meta["JPEG:IPTC"] = extractPrintableAsciiRuns(payload)
      }

      offset += segLen
    }
    return meta
  }

  if (isWebp(bytes)) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    let offset = 12
    let chunks = 0
    while (offset + 8 <= bytes.byteLength && chunks < MAX_METADATA_CHUNKS) {
      chunks += 1
      const fourcc = fourccAt(bytes, offset)
      const size = view.getUint32(offset + 4, true)
      const dataStart = offset + 8
      const dataEnd = dataStart + size
      if (dataEnd > bytes.byteLength) break
      const data = bytes.subarray(dataStart, dataEnd)
      if (fourcc === "EXIF") meta["WEBP:EXIF"] = extractPrintableAsciiRuns(data)
      else if (fourcc === "XMP ") meta["WEBP:XMP"] = decodeUtf8Lossy(data).trim().slice(0, 4_000)
      offset = dataEnd + (size % 2)
    }
    return meta
  }

  if (isGif(bytes)) {
    for (let i = 13; i + 2 < bytes.byteLength; i++) {
      if (bytes[i] === 0x21 && bytes[i + 1] === 0xfe) {
        const parts: Uint8Array[] = []
        let pos = i + 2
        let subBlocks = 0
        while (pos < bytes.byteLength && subBlocks++ < 256) {
          const len = bytes[pos++] ?? 0
          if (len === 0 || pos + len > bytes.byteLength) break
          parts.push(bytes.subarray(pos, pos + len))
          pos += len
        }
        if (parts.length > 0) {
          const combined = new Uint8Array(parts.reduce((s, p) => s + p.byteLength, 0))
          let cursor = 0
          for (const p of parts) {
            combined.set(p, cursor)
            cursor += p.byteLength
          }
          const comment = decodeUtf8Lossy(combined).trim()
          if (comment) meta["GIF:Comment"] = comment
        }
        break
      }
    }
  }

  return meta
}

function assertValidImageDimensions(width: number, height: number): void {
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0 ||
    width > MAX_IMAGE_DIMENSION ||
    height > MAX_IMAGE_DIMENSION ||
    width * height > MAX_IMAGE_PIXELS
  ) {
    throw new Error(
      `Unsupported image dimensions (${width}x${height}; max ${MAX_IMAGE_DIMENSION}px side and ${MAX_IMAGE_PIXELS} pixels).`,
    )
  }
}

async function decodeBlobWithImageBitmap(blob: Blob): Promise<DecodedImageLike> {
  const bitmap = await createImageBitmap(blob)
  return {
    width: bitmap.width,
    height: bitmap.height,
    drawTo(ctx: unknown, dx: number, dy: number, dw: number, dh: number) {
      ;(ctx as Canvas2DContextLike).drawImage(bitmap, dx, dy, dw, dh)
    },
    close() {
      bitmap.close()
    },
  }
}

function bytesToBlob(bytes: Uint8Array, mimeType: string): Blob {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return new Blob([copy], { type: mimeType })
}

async function htmlCanvasBytes(
  canvas: Canvas2DLike,
  mime: string,
  quality?: number,
): Promise<Uint8Array> {
  const blob = await new Promise<Blob>((resolve, reject) => {
    ;(canvas as HTMLCanvasElement).toBlob(
      (b) => (b ? resolve(b) : reject(new Error(`Failed to encode canvas to ${mime}.`))),
      mime,
      quality,
    )
  })
  return new Uint8Array(await blob.arrayBuffer())
}

export async function resolveDefaultImageCanvasProvider(): Promise<ImageCanvasProvider> {
  const fromBlob = async (blob: Blob) => new Uint8Array(await blob.arrayBuffer())
  if (typeof document !== "undefined" && typeof document.createElement === "function") {
    return {
      createCanvas(width: number, height: number): Canvas2DLike {
        const canvas = document.createElement("canvas")
        canvas.width = width
        canvas.height = height
        return canvas
      },
      toPngBytes: (canvas) => htmlCanvasBytes(canvas, "image/png"),
      toJpegBytes: (canvas, q = 0.92) => htmlCanvasBytes(canvas, "image/jpeg", q),
      async decodeImage(bytes: Uint8Array, mimeType: string): Promise<DecodedImageLike> {
        const blob = bytesToBlob(bytes, mimeType)
        if (typeof createImageBitmap === "function") return decodeBlobWithImageBitmap(blob)
        const url = URL.createObjectURL(blob)
        try {
          const img = await new Promise<HTMLImageElement>((resolve, reject) => {
            const el = new Image()
            el.onload = () => resolve(el)
            el.onerror = () => reject(new Error("Failed to decode image in browser."))
            el.src = url
          })
          return {
            width: img.naturalWidth || img.width,
            height: img.naturalHeight || img.height,
            drawTo: (ctx, dx, dy, dw, dh) =>
              (ctx as Canvas2DContextLike).drawImage(img, dx, dy, dw, dh),
          }
        } finally {
          URL.revokeObjectURL(url)
        }
      },
    }
  }

  if (typeof OffscreenCanvas !== "undefined" && typeof createImageBitmap === "function") {
    return {
      createCanvas: (w, h) => new OffscreenCanvas(w, h),
      toPngBytes: async (c) =>
        fromBlob(await (c as OffscreenCanvas).convertToBlob({ type: "image/png" })),
      toJpegBytes: async (c, quality = 0.92) =>
        fromBlob(await (c as OffscreenCanvas).convertToBlob({ type: "image/jpeg", quality })),
      decodeImage: (bytes, mimeType) => decodeBlobWithImageBitmap(bytesToBlob(bytes, mimeType)),
    }
  }

  const canvasPkg = "@napi-rs/canvas"
  const mod = (await import(/* @vite-ignore */ canvasPkg)) as {
    createCanvas: (
      w: number,
      h: number,
    ) => Canvas2DLike & { toBuffer(mime: string, quality?: number): Uint8Array }
    loadImage: (src: Uint8Array) => Promise<{ width: number; height: number }>
  }
  type NapiCanvas = Canvas2DLike & { toBuffer(m: string, q?: number): Uint8Array }
  return {
    createCanvas: (w, h) => mod.createCanvas(w, h),
    toPngBytes: (c) => new Uint8Array((c as NapiCanvas).toBuffer("image/png")),
    toJpegBytes: (c, q = 0.92) =>
      new Uint8Array(
        (c as NapiCanvas).toBuffer("image/jpeg", Math.max(1, Math.min(100, Math.round(q * 100)))),
      ),
    async decodeImage(bytes: Uint8Array): Promise<DecodedImageLike> {
      const img = await mod.loadImage(bytes)
      return {
        width: img.width,
        height: img.height,
        drawTo: (ctx, dx, dy, dw, dh) =>
          (ctx as Canvas2DContextLike).drawImage(img, dx, dy, dw, dh),
      }
    },
  }
}

/**
 * Prepares a temporary OCR canvas with automatic 2x upscaling for small 1x UI
 * screenshots, alpha-aware compositing (so white text on transparent PNGs stays
 * readable), dark-mode RGB inversion, and chromatic pastel-highlight flattening
 * (turning colored UI badges like `#fef08a` / `#dbeafe` white without altering
 * neutral anti-aliased glyph edges). Never mutates the original image.
 */
export async function prepareCanvasForOcr(
  drawSource: (ctx: unknown, width: number, height: number) => void,
  origWidth: number,
  origHeight: number,
  canvasProvider: ImageCanvasProvider,
  options?: {
    allowUpscale?: boolean
    preferPgm?: boolean
    sourceCanvas?: Canvas2DLike
  },
): Promise<{
  pngBytes: Uint8Array
  mimeType: string
  ocrWidth: number
  ocrHeight: number
  scale: number
}> {
  const maxSide = Math.max(origWidth, origHeight)
  const minSide = Math.min(origWidth, origHeight)
  const origPixels = Math.max(1, origWidth * origHeight)
  const areaScaleCap = Math.sqrt(MAX_OCR_PIXELS / origPixels)
  const sideScaleCap = MAX_IMAGE_DIMENSION / Math.max(1, maxSide)
  const allowUpscale = options?.allowUpscale !== false
  let scale = 1
  if (allowUpscale && minSide < OCR_UPSCALE_THRESHOLD && origPixels < MAX_OCR_PIXELS) {
    scale = Math.min(2, areaScaleCap, sideScaleCap)
  } else if (origPixels > MAX_OCR_PIXELS) {
    scale = Math.min(areaScaleCap, sideScaleCap)
  }
  const ocrWidth = Math.max(1, Math.round(origWidth * scale))
  const ocrHeight = Math.max(1, Math.round(origHeight * scale))
  const reuseSource =
    Boolean(options?.preferPgm) &&
    Boolean(options?.sourceCanvas) &&
    ocrWidth === origWidth &&
    ocrHeight === origHeight
  const canvas = reuseSource
    ? (options?.sourceCanvas as Canvas2DLike)
    : canvasProvider.createCanvas(ocrWidth, ocrHeight)
  const ctx = canvas.getContext("2d") as Canvas2DContextLike | null
  if (!ctx) {
    throw new Error("Could not acquire 2D canvas context for OCR preprocessing.")
  }

  if (!reuseSource) {
    ctx.imageSmoothingEnabled = true
    drawSource(ctx, ocrWidth, ocrHeight)
  }

  if (typeof ctx.getImageData === "function" && typeof ctx.putImageData === "function") {
    const imgData = ctx.getImageData(0, 0, ocrWidth, ocrHeight)
    const data = imgData.data
    const pixelCount = ocrWidth * ocrHeight
    const stride = Math.max(1, Math.floor(pixelCount / 4_000))

    let transparentSamples = 0
    let opaqueSamples = 0
    let opaqueLumaSum = 0
    let lumaBgLight = 0
    let lumaBgDark = 0
    let totalSamples = 0
    for (let p = 0; p < pixelCount; p += stride) {
      const idx = p * 4
      const aByte = data[idx + 3] ?? 255
      const r = data[idx] ?? 255
      const g = data[idx + 1] ?? 255
      const b = data[idx + 2] ?? 255
      const luma = 0.299 * r + 0.587 * g + 0.114 * b
      const a = aByte / 255
      const inv = 1 - a
      totalSamples += 1
      if (aByte < 128) transparentSamples += 1
      else {
        opaqueLumaSum += luma
        opaqueSamples += 1
      }
      lumaBgLight += luma * a + 255 * inv
      lumaBgDark += luma * a + 17 * inv
    }

    const useDarkBackdrop =
      totalSamples > 0 &&
      transparentSamples / totalSamples > 0.15 &&
      opaqueSamples > 0 &&
      opaqueLumaSum / opaqueSamples > 170
    const bg = useDarkBackdrop ? 17 : 255
    const invert =
      totalSamples > 0 &&
      (useDarkBackdrop ? lumaBgDark : lumaBgLight) / totalSamples < DARK_MODE_LUMA_THRESHOLD

    const pnmKind = options?.preferPgm ? (pixelCount <= 4_000_000 ? 6 : 5) : 0
    const pnmHead = pnmKind
      ? new TextEncoder().encode(`P${pnmKind}\n${ocrWidth} ${ocrHeight}\n255\n`)
      : null
    const pnm = pnmHead
      ? new Uint8Array(pnmHead.byteLength + pixelCount * (pnmKind === 6 ? 3 : 1))
      : null
    if (pnm && pnmHead) pnm.set(pnmHead, 0)
    let outIdx = pnmHead ? pnmHead.byteLength : 0

    for (let i = 0; i < data.length; i += 4) {
      const aByte = data[i + 3] ?? 255
      let r = data[i] ?? 255
      let g = data[i + 1] ?? 255
      let b = data[i + 2] ?? 255
      if (aByte < 255) {
        const a = aByte / 255
        const inv = 1 - a
        r = (r * a + bg * inv + 0.5) | 0
        g = (g * a + bg * inv + 0.5) | 0
        b = (b * a + bg * inv + 0.5) | 0
      }
      if (invert) {
        r = 255 - r
        g = 255 - g
        b = 255 - b
      }
      const maxC = Math.max(r, g, b)
      const minC = Math.min(r, g, b)
      if (maxC - minC > 20 && (r * 77 + g * 150 + b * 29 + 128) >> 8 >= 200) {
        r = g = b = 255
      }
      if (pnmKind === 6 && pnm) {
        pnm[outIdx++] = r
        pnm[outIdx++] = g
        pnm[outIdx++] = b
      } else if (pnmKind === 5 && pnm) {
        pnm[outIdx++] = (r * 77 + g * 150 + b * 29 + 128) >> 8
      } else {
        data[i] = r
        data[i + 1] = g
        data[i + 2] = b
        data[i + 3] = 255
      }
    }
    if (pnm) {
      return {
        pngBytes: pnm,
        mimeType: pnmKind === 6 ? "image/x-portable-pixmap" : "image/x-portable-graymap",
        ocrWidth,
        ocrHeight,
        scale,
      }
    }
    ctx.putImageData(imgData, 0, 0)
  }

  const pngBytes = await canvasProvider.toPngBytes(canvas)
  return { pngBytes, mimeType: "image/png", ocrWidth, ocrHeight, scale }
}

/**
 * Scales OCR word bounding boxes from OCR-canvas pixel space back into the
 * original image's pixel coordinate space, clamping safely inside bounds.
 */
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))

export function scaleOcrWords(
  words: readonly OcrWord[],
  scale: number,
  origWidth: number,
  origHeight: number,
): OcrWord[] {
  const inv = scale > 0 ? 1 / scale : 1
  const out: OcrWord[] = []
  for (const w of words) {
    const text = w.text.trim()
    if (!text) continue
    const x0 = clamp(w.bbox.x0 * inv, 0, origWidth)
    const y0 = clamp(w.bbox.y0 * inv, 0, origHeight)
    const x1 = clamp(w.bbox.x1 * inv, x0, origWidth)
    const y1 = clamp(w.bbox.y1 * inv, y0, origHeight)
    if (x1 <= x0 || y1 <= y0) continue
    out.push({
      text,
      bbox: { x0, y0, x1, y1 },
      ...(w.lineIndex !== undefined ? { lineIndex: w.lineIndex } : {}),
      ...(w.confidence !== undefined ? { confidence: w.confidence } : {}),
    })
  }
  return out
}

/**
 * Builds deterministic reading-order text and exact UTF-16 character span maps
 * from OCR words so Maskera's rules + NER spans map directly onto word boxes.
 */
export function buildOcrTextAndWords(words: readonly OcrWord[]): {
  text: string
  tracked: TrackedOcrWord[]
} {
  const nonEmpty = words.filter((w) => w.text.trim().length > 0)
  if (nonEmpty.length === 0) return { text: "", tracked: [] }

  const hasExplicitLines = nonEmpty.every((w) => typeof w.lineIndex === "number")
  let lines: OcrWord[][]

  if (hasExplicitLines) {
    const byLine = new Map<number, OcrWord[]>()
    for (const w of nonEmpty) {
      const idx = w.lineIndex ?? 0
      const arr = byLine.get(idx) ?? []
      arr.push(w)
      byLine.set(idx, arr)
    }
    lines = [...byLine.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, arr]) => arr.sort((a, b) => a.bbox.x0 - b.bbox.x0))
  } else {
    const sorted = [...nonEmpty].sort((a, b) => {
      const cyA = (a.bbox.y0 + a.bbox.y1) / 2
      const cyB = (b.bbox.y0 + b.bbox.y1) / 2
      const minH = Math.min(a.bbox.y1 - a.bbox.y0, b.bbox.y1 - b.bbox.y0)
      if (Math.abs(cyA - cyB) > Math.max(4, minH * 0.55)) {
        return cyA - cyB
      }
      return a.bbox.x0 - b.bbox.x0
    })
    lines = []
    for (const w of sorted) {
      const lastLine = lines[lines.length - 1]
      const prev = lastLine?.[lastLine.length - 1]
      if (lastLine && prev) {
        const hPrev = Math.max(1, prev.bbox.y1 - prev.bbox.y0)
        const hCur = Math.max(1, w.bbox.y1 - w.bbox.y0)
        const cyPrev = (prev.bbox.y0 + prev.bbox.y1) / 2
        const cyCur = (w.bbox.y0 + w.bbox.y1) / 2
        if (Math.abs(cyCur - cyPrev) <= Math.max(4, Math.min(hPrev, hCur) * 0.6)) {
          lastLine.push(w)
          continue
        }
      }
      lines.push([w])
    }
    for (const line of lines) {
      line.sort((a, b) => a.bbox.x0 - b.bbox.x0)
    }
  }

  let text = ""
  const tracked: TrackedOcrWord[] = []

  for (let li = 0; li < lines.length; li++) {
    const line = lines[li]
    if (!line || line.length === 0) continue
    if (li > 0) text += "\n"
    for (let wi = 0; wi < line.length; wi++) {
      const word = line[wi]
      if (!word) continue
      const token = word.text.trim()
      if (!token) continue
      if (wi > 0) text += " "
      const start = text.length
      text += token
      const end = text.length
      tracked.push({ start, end, text: token, word })
    }
  }

  return { text, tracked }
}

function mergePixelBoxes(boxes: readonly PixelRedactionBox[]): PixelRedactionBox[] {
  if (boxes.length <= 1) return [...boxes]
  const sorted = [...boxes].sort((a, b) => {
    const cyA = (a.y0 + a.y1) / 2
    const cyB = (b.y0 + b.y1) / 2
    const minH = Math.min(a.y1 - a.y0, b.y1 - b.y0)
    if (Math.abs(cyA - cyB) > Math.max(4, minH * 0.5)) {
      return cyA - cyB
    }
    return a.x0 - b.x0
  })

  const merged: PixelRedactionBox[] = []
  for (const box of sorted) {
    const prev = merged[merged.length - 1]
    if (prev && !prev.manual && !box.manual) {
      const hPrev = prev.y1 - prev.y0
      const hCur = box.y1 - box.y0
      const yOverlap = Math.min(prev.y1, box.y1) - Math.max(prev.y0, box.y0)
      const minH = Math.min(hPrev, hCur)
      const xGap = box.x0 - prev.x1
      const sameReplacement = prev.replacement === box.replacement
      if (
        minH > 0 &&
        yOverlap > minH * 0.45 &&
        (sameReplacement ? xGap <= Math.max(hPrev, hCur) * 1.6 : xGap < 0)
      ) {
        if (!sameReplacement) {
          const prevW = prev.x1 - prev.x0
          const curW = box.x1 - box.x0
          if (box.label === "EPOST" || (prev.label !== "EPOST" && curW > prevW)) {
            prev.label = box.label
            prev.replacement = box.replacement
          }
        }
        prev.x0 = Math.min(prev.x0, box.x0)
        prev.y0 = Math.min(prev.y0, box.y0)
        prev.x1 = Math.max(prev.x1, box.x1)
        prev.y1 = Math.max(prev.y1, box.y1)
        continue
      }
    }
    merged.push({ ...box })
  }
  return merged
}

/**
 * Maps Maskera text redaction spans onto conservative pixel-space bounding
 * boxes over the OCR word layout, slicing partial-word hits and merging
 * multi-word hits on the same line.
 */
export function computePixelRedactionBoxes(
  tracked: readonly TrackedOcrWord[],
  redactions: ReadonlyArray<{ start: number; end: number; label: string; replacement: string }>,
  width: number,
  height: number,
): PixelRedactionBox[] {
  const raw: PixelRedactionBox[] = []
  for (const r of redactions) {
    for (const item of tracked) {
      if (item.end <= r.start || item.start >= r.end) continue
      const localStart = Math.max(0, r.start - item.start)
      const localEnd = Math.min(item.text.length, r.end - item.start)
      const len = Math.max(1, item.text.length)
      const startFrac = localStart / len
      const endFrac = localEnd / len

      const bw = Math.max(1, item.word.bbox.x1 - item.word.bbox.x0)
      const bh = Math.max(1, item.word.bbox.y1 - item.word.bbox.y0)
      const padX = Math.max(2, bh * 0.14)
      const padY = Math.max(2, bh * 0.16)

      const x0 = Math.max(0, item.word.bbox.x0 + bw * startFrac - padX)
      const x1 = Math.min(width, item.word.bbox.x0 + bw * endFrac + padX)
      const y0 = Math.max(0, item.word.bbox.y0 - padY)
      const y1 = Math.min(height, item.word.bbox.y1 + padY)

      if (x1 > x0 && y1 > y0) {
        raw.push({
          x0,
          y0,
          x1,
          y1,
          label: r.label,
          replacement: r.replacement,
        })
      }
    }
  }
  return mergePixelBoxes(raw)
}

/**
 * Converts normalized `[0, 1]` user-drawn paint-over rectangles into clamped
 * pixel-space redaction boxes.
 */
export function normalizeManualBoxesToPixels(
  manualRedactions: readonly ManualRedactionBox[] | undefined,
  width: number,
  height: number,
): PixelRedactionBox[] {
  if (!manualRedactions?.length) return []
  const out: PixelRedactionBox[] = []
  for (const box of manualRedactions) {
    if (!box || ![box.x, box.y, box.width, box.height].every((v) => Number.isFinite(v))) {
      continue
    }
    const nx0 = clamp(box.x, 0, 1)
    const ny0 = clamp(box.y, 0, 1)
    const x0 = nx0 * width
    const y0 = ny0 * height
    const x1 = clamp(box.x + box.width, nx0, 1) * width
    const y1 = clamp(box.y + box.height, ny0, 1) * height
    if (x1 - x0 < 1 || y1 - y0 < 1) continue
    const label = box.label?.trim() || "MANUELL"
    const replacement = label.startsWith("[") && label.endsWith("]") ? label : `[${label}]`
    out.push({ x0, y0, x1, y1, label, replacement, manual: true })
  }
  return out
}

/**
 * Draws permanent opaque redaction rectangles and legible placeholder labels
 * directly onto a 2D canvas context.
 */
export function drawPixelRedactionBoxes(
  ctx: unknown,
  boxes: readonly PixelRedactionBox[],
  style: ImageRedactionStyle = {},
): void {
  const c = ctx as Canvas2DContextLike
  const fillColor = style.fillColor ?? "#111111"
  const textColor = style.textColor ?? "#ffffff"
  const showLabels = style.showLabels !== false

  for (const box of boxes) {
    const w = Math.max(2, box.x1 - box.x0)
    const h = Math.max(2, box.y1 - box.y0)
    c.save()
    c.fillStyle = fillColor
    c.fillRect(box.x0, box.y0, w, h)

    if (showLabels && box.replacement && h >= 10 && w >= 20) {
      const fontSize = Math.max(9, Math.min(20, Math.floor(h * 0.68)))
      if (
        typeof c.beginPath === "function" &&
        typeof c.rect === "function" &&
        typeof c.clip === "function"
      ) {
        c.beginPath()
        c.rect(box.x0, box.y0, w, h)
        c.clip()
      }
      c.fillStyle = textColor
      c.font = `600 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif`
      c.textAlign = "center"
      c.textBaseline = "middle"
      c.fillText(box.replacement, box.x0 + w / 2, box.y0 + h / 2, Math.max(4, w - 6))
    }
    c.restore()
  }
}

async function openValidatedImage(
  bytes: Uint8Array,
  mimeType: string,
  canvasProviderOpt?: ImageCanvasProvider,
): Promise<{
  canvasProvider: ImageCanvasProvider
  metadata: Record<string, string>
  decoded: DecodedImageLike
}> {
  const canvasProvider = canvasProviderOpt ?? (await resolveDefaultImageCanvasProvider())
  if (!canvasProvider.decodeImage) {
    throw new Error("Image canvas provider does not implement decodeImage().")
  }
  const headerDims = inspectImageHeaderDimensions(bytes)
  if (headerDims) {
    assertValidImageDimensions(headerDims.width, headerDims.height)
  }
  const metadata = extractImageMetadata(bytes)
  const decoded = await canvasProvider.decodeImage(bytes, mimeType)
  try {
    assertValidImageDimensions(decoded.width, decoded.height)
  } catch (err) {
    decoded.close?.()
    throw err
  }
  return { canvasProvider, metadata, decoded }
}

async function recognizeDecodedImage(
  decoded: DecodedImageLike,
  canvasProvider: ImageCanvasProvider,
  ocrProvider: OcrProvider,
): Promise<OcrWord[]> {
  const prepared = await prepareCanvasForOcr(
    (ctx, w, h) => decoded.drawTo(ctx, 0, 0, w, h),
    decoded.width,
    decoded.height,
    canvasProvider,
    { preferPgm: supportsPgmOcr(ocrProvider) },
  )
  const rawOcr = await ocrProvider.recognize(prepared.pngBytes, {
    width: prepared.ocrWidth,
    height: prepared.ocrHeight,
    mimeType: prepared.mimeType,
  })
  return scaleOcrWords(rawOcr.words, prepared.scale, decoded.width, decoded.height)
}

export async function extractImage(
  bytes: Uint8Array,
  mimeType: string,
  options: {
    ocrProvider?: OcrProvider
    canvasProvider?: ImageCanvasProvider
  } = {},
): Promise<ExtractedFile> {
  if (!options.ocrProvider) {
    throw new Error(
      "Image OCR requires a local ocrProvider (pass `createTesseractOcrProvider()` or a custom OcrProvider).",
    )
  }

  const { canvasProvider, metadata, decoded } = await openValidatedImage(
    bytes,
    mimeType,
    options.canvasProvider,
  )
  try {
    const scaledWords = await recognizeDecodedImage(decoded, canvasProvider, options.ocrProvider)
    const { text: rawText } = buildOcrTextAndWords(scaledWords)
    const { normalized: text } = buildOcrNormalizedText(rawText)
    const warnings: string[] = []
    if (!text.trim()) {
      warnings.push("No readable text was detected by local OCR in this image.")
    }

    return {
      format: "image",
      mimeType,
      text,
      sections: [
        {
          id: "image-1",
          label: "Bild",
          text,
        },
      ],
      metadata,
      warnings,
      scannedPages: [],
      ocrApplied: true,
      imageWidth: decoded.width,
      imageHeight: decoded.height,
      ocrWords: scaledWords,
    }
  } finally {
    decoded.close?.()
  }
}

const STRIPPED_PNG_CHUNK_TYPES = new Set(["tEXt", "iTXt", "zTXt", "eXIf", "tIME"])

/**
 * Removes ancillary metadata chunks (`tEXt`, `iTXt`, `zTXt`, `eXIf`, `tIME`)
 * from an encoded PNG buffer. Needed because WebKit/CoreGraphics injects a
 * synthetic `eXIf` chunk into `canvas.toBlob("image/png")`.
 */
export function stripPngMetadataChunks(bytes: Uint8Array): Uint8Array {
  if (!isPng(bytes)) return bytes
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const kept: Uint8Array[] = [bytes.subarray(0, 8)]
  let offset = 8
  let chunks = 0
  let droppedAny = false

  while (offset + 12 <= bytes.byteLength && chunks < MAX_METADATA_CHUNKS) {
    chunks += 1
    const length = view.getUint32(offset, false)
    const total = 12 + length
    if (offset + total > bytes.byteLength) {
      return bytes
    }
    const type = fourccAt(bytes, offset + 4)
    if (STRIPPED_PNG_CHUNK_TYPES.has(type)) {
      droppedAny = true
    } else {
      kept.push(bytes.subarray(offset, offset + total))
    }
    offset += total
    if (type === "IEND") break
  }

  if (!droppedAny) return bytes
  const outLen = kept.reduce((sum, part) => sum + part.byteLength, 0)
  const out = new Uint8Array(outLen)
  let cursor = 0
  for (const part of kept) {
    out.set(part, cursor)
    cursor += part.byteLength
  }
  return out
}

// Tesseract frequently misreads `@` in sans-serif UI screenshots as `Q`, `&`, `©`, or `®`
// (sometimes with stray spaces like `anna.testsson & example.com`) and occasionally inserts
// a stray space inside a skewed 8-digit Swedish birth date (`199001 01-2385`).
// These OCR-only normalizers repair both while preserving exact character-index mapping
// back into the raw OCR word stream for pixel bounding-box placement.
const OCR_AT_GLITCH_RE =
  /(?<![A-Za-z0-9])([A-Za-z0-9][A-Za-z0-9._%+-]{0,63})( ?)([@&Q\u00a9\u00ae])( ?)([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*\.(?:se|com|nu|org|net|io|dev|eu|dk|no|fi|de|uk|info|ai|app|co|me|gov|edu))(?![A-Za-z0-9])/gi
const OCR_SPLIT_PNR_RE = /\b((?:19|20)\d{2,4}) (\d{2,4})([-+]\d{4})\b/g

function isValidOcrAtGlitch(glitched: string, domain: string): boolean {
  if (glitched === "q") return false
  if (glitched === "Q") return /^[a-z]/.test(domain)
  return true
}

export function buildOcrNormalizedText(text: string): { normalized: string; normToOrig: number[] } {
  const replaceAt = new Map<number, string>()
  const dropIndices = new Set<number>()

  OCR_AT_GLITCH_RE.lastIndex = 0
  let emailMatch: RegExpExecArray | null = OCR_AT_GLITCH_RE.exec(text)
  while (emailMatch !== null) {
    const local = emailMatch[1] ?? ""
    const sp1 = emailMatch[2] ?? ""
    const sep = emailMatch[3] ?? ""
    const sp2 = emailMatch[4] ?? ""
    const dom = emailMatch[5] ?? ""
    if (isValidOcrAtGlitch(sep, dom)) {
      const atPos = emailMatch.index + local.length + sp1.length
      if (sp1) dropIndices.add(emailMatch.index + local.length)
      if (text[atPos] !== "@") replaceAt.set(atPos, "@")
      if (sp2) dropIndices.add(atPos + 1)
    }
    emailMatch = OCR_AT_GLITCH_RE.exec(text)
  }

  OCR_SPLIT_PNR_RE.lastIndex = 0
  let pnrMatch: RegExpExecArray | null = OCR_SPLIT_PNR_RE.exec(text)
  while (pnrMatch !== null) {
    const part1 = pnrMatch[1] ?? ""
    const part2 = pnrMatch[2] ?? ""
    if (part1.length + part2.length === 8) {
      dropIndices.add(pnrMatch.index + part1.length)
    }
    pnrMatch = OCR_SPLIT_PNR_RE.exec(text)
  }

  if (dropIndices.size === 0 && replaceAt.size === 0) {
    return { normalized: text, normToOrig: [] }
  }

  let normalized = ""
  const normToOrig: number[] = []
  for (let i = 0; i < text.length; i++) {
    if (dropIndices.has(i)) continue
    normToOrig.push(i)
    normalized += replaceAt.get(i) ?? text[i]
  }
  normToOrig.push(text.length)
  return { normalized, normToOrig }
}

function withOcrEmailNormalization(redactFn: TextRedactor): TextRedactor {
  return async (text: string) => {
    const { normalized, normToOrig } = buildOcrNormalizedText(text)
    if (normalized === text) return redactFn(text)
    const res = await redactFn(normalized)
    if (res.redactions.length === 0) return { ...res, text }
    const remapped = res.redactions.map((r) => ({
      ...r,
      start: normToOrig[r.start] ?? r.start,
      end: normToOrig[r.end] ?? r.end,
    }))
    return { ...res, redactions: remapped }
  }
}

export async function redactImage(
  bytes: Uint8Array,
  mimeType: string,
  redactFn: TextRedactor,
  options: {
    ocrProvider?: OcrProvider
    canvasProvider?: ImageCanvasProvider
    imageStyle?: ImageRedactionStyle
    manualRedactions?: readonly ManualRedactionBox[]
    precomputedOcr?: {
      words: readonly OcrWord[]
      imageWidth: number
      imageHeight: number
    }
  } = {},
): Promise<{
  bytes: Uint8Array
  mimeType: string
  extractedText: string
  redactedText: string
  totalRedactions: number
  counts: Record<string, number>
  redactions: Redaction[]
  map: Record<string, string>
  metadataCleared: string[]
  metadataValues: string[]
  warnings: string[]
  scannedPages: number[]
  ocrApplied: boolean
  imageWidth: number
  imageHeight: number
  redactionBoxes: ImageRedactionBoxInfo[]
}> {
  const hasPrecomputed = Boolean(options.precomputedOcr)
  if (!hasPrecomputed && !options.ocrProvider) {
    throw new Error(
      "Image redaction requires a local ocrProvider (pass `createTesseractOcrProvider()` or a custom OcrProvider).",
    )
  }

  const { canvasProvider, metadata, decoded } = await openValidatedImage(
    bytes,
    mimeType,
    options.canvasProvider,
  )
  try {
    let scaledWords: OcrWord[]
    if (options.precomputedOcr) {
      const sx =
        options.precomputedOcr.imageWidth > 0
          ? decoded.width / options.precomputedOcr.imageWidth
          : 1
      const sy =
        options.precomputedOcr.imageHeight > 0
          ? decoded.height / options.precomputedOcr.imageHeight
          : 1
      scaledWords = options.precomputedOcr.words.map((w) => ({
        ...w,
        bbox: {
          x0: w.bbox.x0 * sx,
          y0: w.bbox.y0 * sy,
          x1: w.bbox.x1 * sx,
          y1: w.bbox.y1 * sy,
        },
      }))
    } else {
      scaledWords = await recognizeDecodedImage(
        decoded,
        canvasProvider,
        options.ocrProvider as OcrProvider,
      )
    }

    const { text: extractedText, tracked } = buildOcrTextAndWords(scaledWords)
    const effectiveRedact = withOcrEmailNormalization(redactFn)
    const redacted = extractedText
      ? await effectiveRedact(extractedText)
      : { text: "", redactions: [], map: {}, restore: (v: string) => v }

    const ocrBoxes = computePixelRedactionBoxes(
      tracked,
      redacted.redactions,
      decoded.width,
      decoded.height,
    )
    const manualBoxes = normalizeManualBoxesToPixels(
      options.manualRedactions,
      decoded.width,
      decoded.height,
    )
    const allBoxes = [...ocrBoxes, ...manualBoxes]

    // Render original image onto a clean canvas to strip 100% of EXIF/XMP/tEXt
    // metadata and permanently burn all redaction boxes into output pixels.
    const outCanvas = canvasProvider.createCanvas(decoded.width, decoded.height)
    const outCtx = outCanvas.getContext("2d") as Canvas2DContextLike | null
    if (!outCtx) {
      throw new Error("Could not acquire 2D canvas context for image redaction.")
    }
    decoded.drawTo(outCtx, 0, 0, decoded.width, decoded.height)
    drawPixelRedactionBoxes(outCtx, allBoxes, options.imageStyle)

    const outBytes = stripPngMetadataChunks(await canvasProvider.toPngBytes(outCanvas))
    const normalizedBoxes: ImageRedactionBoxInfo[] = allBoxes.map((b) => ({
      x: b.x0 / decoded.width,
      y: b.y0 / decoded.height,
      width: (b.x1 - b.x0) / decoded.width,
      height: (b.y1 - b.y0) / decoded.height,
      label: b.label,
      replacement: b.replacement,
      ...(b.manual ? { manual: true } : {}),
    }))

    const counts = countByLabel(redacted.redactions)
    if (manualBoxes.length > 0) {
      counts.MANUELL = (counts.MANUELL ?? 0) + manualBoxes.length
    }

    const warnings: string[] = []
    if (!extractedText.trim() && manualBoxes.length === 0) {
      warnings.push("No readable text was detected by local OCR in this image.")
    }

    const metadataCleared = Object.keys(metadata)
    const metadataValues = Object.values(metadata).filter(
      (v) => v.length >= 3 && v !== "[compressed]",
    )

    return {
      bytes: outBytes,
      mimeType: "image/png",
      extractedText,
      redactedText: redacted.text,
      totalRedactions: redacted.redactions.length + manualBoxes.length,
      counts,
      redactions: redacted.redactions,
      map: redacted.map,
      metadataCleared,
      metadataValues,
      warnings,
      scannedPages: [],
      ocrApplied: true,
      imageWidth: decoded.width,
      imageHeight: decoded.height,
      redactionBoxes: normalizedBoxes,
    }
  } finally {
    decoded.close?.()
  }
}

interface TesseractWordLike {
  text?: string
  confidence?: number
  bbox?: { x0?: number; y0?: number; x1?: number; y1?: number }
}

interface TesseractLineLike {
  words?: TesseractWordLike[]
}

interface TesseractParagraphLike {
  lines?: TesseractLineLike[]
}

interface TesseractBlockLike {
  paragraphs?: TesseractParagraphLike[]
}

interface TesseractWorkerLike {
  recognize(
    image: Uint8Array,
    options?: Record<string, unknown>,
    output?: Record<string, boolean>,
  ): Promise<{
    data?: {
      text?: string
      blocks?: TesseractBlockLike[] | null
    }
  }>
  terminate(): Promise<unknown>
}

interface TesseractModuleLike {
  createWorker(
    langs?: string | string[],
    oem?: number,
    options?: Record<string, unknown>,
  ): Promise<TesseractWorkerLike>
}

let cachedNodeLangDirPromise: Promise<string | undefined> | null = null

async function resolveLocalNodeTesseractLangPath(lang: string): Promise<string | undefined> {
  if (typeof process === "undefined" || !process.versions?.node) return undefined
  if (cachedNodeLangDirPromise) return cachedNodeLangDirPromise

  cachedNodeLangDirPromise = (async () => {
    try {
      const [{ createRequire }, fs, os, path] = (await Promise.all(
        ["node:module", "node:fs", "node:os", "node:path"].map((m) => import(/* @vite-ignore */ m)),
      )) as [
        { createRequire: (url: string) => NodeRequire },
        typeof import("node:fs"),
        typeof import("node:os"),
        typeof import("node:path"),
      ]
      const req = createRequire(import.meta.url)
      const resolvedFiles: Array<{ code: string; src: string }> = []
      for (const code of lang
        .split("+")
        .map((s) => s.trim())
        .filter(Boolean)) {
        try {
          resolvedFiles.push({
            code,
            src: req.resolve(`@tesseract.js-data/${code}/4.0.0_best_int/${code}.traineddata.gz`),
          })
        } catch {}
      }
      if (resolvedFiles.length === 0) return undefined
      const dir = path.join(os.tmpdir(), "maskera-tesseract-lang-v1")
      fs.mkdirSync(dir, { recursive: true })
      for (const { code, src } of resolvedFiles) {
        const dest = path.join(dir, `${code}.traineddata.gz`)
        if (!fs.existsSync(dest)) fs.copyFileSync(src, dest)
      }
      return dir
    } catch {
      return undefined
    }
  })()

  return cachedNodeLangDirPromise
}

/**
 * Creates a lazy-loaded, 100% local Tesseract WASM OCR provider (`swe+eng` by
 * default) that works in both Node.js and browsers / MV3 offscreen documents.
 * Uses a single worker for single images and lazily expands up to `maxWorkers`
 * (default 4 in Node, 1 in browsers) when concurrent OCR calls arrive.
 */
export function createTesseractOcrProvider(options: TesseractOcrOptions = {}): OcrProvider {
  const lang = options.lang ?? "swe+eng"
  const isNode = typeof process !== "undefined" && Boolean(process.versions?.node)
  const maxWorkers = Math.max(1, Math.min(8, options.maxWorkers ?? (isNode ? 4 : 1)))

  interface Slot {
    w: Promise<TesseractWorkerLike> | null
    q: Promise<unknown>
    n: number
  }
  const slots: Slot[] = []

  const getWorker = (slot: Slot) => {
    if (!slot.w) {
      slot.w = (async () => {
        const mod = (await import("tesseract.js")) as unknown as TesseractModuleLike
        const langPath = options.langPath ?? (await resolveLocalNodeTesseractLangPath(lang))
        return mod.createWorker(lang, 1, {
          cacheMethod: options.cacheMethod ?? "none",
          errorHandler: () => undefined,
          ...(langPath ? { langPath } : {}),
          ...(options.workerPath ? { workerPath: options.workerPath } : {}),
          ...(options.corePath ? { corePath: options.corePath } : {}),
          ...(options.workerBlobURL !== undefined ? { workerBlobURL: options.workerBlobURL } : {}),
        })
      })().catch((err) => {
        slot.w = null
        throw err
      })
    }
    return slot.w
  }

  const pickSlot = (): Slot => {
    let best: Slot | undefined
    for (const s of slots) {
      if (s.n === 0) return s
      if (!best || s.n < best.n) best = s
    }
    if (slots.length < maxWorkers) {
      const s: Slot = { w: null, q: Promise.resolve(), n: 0 }
      slots.push(s)
      return s
    }
    return best as Slot
  }

  const provider: OcrProvider = {
    recognize(imageBytes: Uint8Array): Promise<OcrResult> {
      const slot = pickSlot()
      slot.n += 1
      const run = async (): Promise<OcrResult> => {
        const worker = await getWorker(slot)
        let response: Awaited<ReturnType<TesseractWorkerLike["recognize"]>>
        try {
          response = await worker.recognize(imageBytes, {}, { blocks: true })
        } catch (err) {
          slot.w = null
          void worker.terminate().catch(() => undefined)
          throw err
        }
        const data = response.data
        const words: OcrWord[] = []
        let lineIndex = 0
        for (const block of data?.blocks ?? []) {
          for (const para of block.paragraphs ?? []) {
            for (const line of para.lines ?? []) {
              let has = false
              for (const w of line.words ?? []) {
                const text = (w.text ?? "").trim()
                const b = w.bbox
                if (
                  !text ||
                  !b ||
                  typeof b.x0 !== "number" ||
                  typeof b.y0 !== "number" ||
                  typeof b.x1 !== "number" ||
                  typeof b.y1 !== "number"
                ) {
                  continue
                }
                words.push({
                  text,
                  bbox: { x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1 },
                  lineIndex,
                  ...(typeof w.confidence === "number" ? { confidence: w.confidence } : {}),
                })
                has = true
              }
              if (has) lineIndex += 1
            }
          }
        }
        return { text: data?.text ?? "", words }
      }

      const next = slot.q.then(run, run)
      const done = () => {
        slot.n = Math.max(0, slot.n - 1)
      }
      slot.q = next.then(done, done)
      return next
    },
    async terminate(): Promise<void> {
      await Promise.all(
        slots.splice(0).map(async (s) => {
          const p = s.w
          s.w = null
          if (p) await p.then((w) => w.terminate()).catch(() => undefined)
        }),
      )
    },
  }
  ;(provider as unknown as Record<symbol, boolean>)[TESSERACT_PGM_CAPABLE] = true
  return provider
}

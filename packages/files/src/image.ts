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
import { countByLabel, decodeUtf8, encodeUtf8 } from "./xml"

export const MAX_IMAGE_DIMENSION = 12_000
const MAX_IMAGE_PIXELS = 40_000_000
const MAX_METADATA_CHUNKS = 4_096
const MAX_OCR_PIXELS = 9_000_000
const OCR_UPSCALE_THRESHOLD = 1_500
const DARK_MODE_LUMA_THRESHOLD = 110
const OCR_GAMMA_LUT = Uint8Array.from({ length: 256 }, (_, v) =>
  v >= 248 ? 255 : Math.round((v / 248) ** 1.9 * 255),
)
const OCR_GAMMA_INV_LUT = Uint8Array.from({ length: 256 }, (_, v) => OCR_GAMMA_LUT[255 - v]!)
const LATIN1_DECODER = new TextDecoder("latin1")
const TESSERACT_PGM_CAPABLE = Symbol("maskera.tesseractPgmCapable")

export function supportsPgmOcr(provider: OcrProvider | undefined): boolean {
  return Boolean(
    provider && (provider as unknown as Record<symbol, unknown>)[TESSERACT_PGM_CAPABLE],
  )
}

interface Canvas2DContextLike {
  fillStyle: string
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
function walkJpeg(
  bytes: Uint8Array,
  onSeg: (marker: number, offset: number, segLen: number) => boolean | void,
): void {
  let offset = 2
  let segs = 0
  while (offset + 4 <= bytes.byteLength && segs++ < MAX_METADATA_CHUNKS) {
    if (bytes[offset] !== 0xff) break
    while (offset < bytes.byteLength && bytes[offset] === 0xff) offset++
    if (offset >= bytes.byteLength) break
    const marker = bytes[offset++]!
    if (marker === 0xd9 || marker === 0xda) break
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue
    if (offset + 2 > bytes.byteLength) break
    const segLen = (bytes[offset]! << 8) | bytes[offset + 1]!
    if (segLen < 2 || offset + segLen > bytes.byteLength) break
    if (onSeg(marker, offset, segLen)) return
    offset += segLen
  }
}

export function inspectImageHeaderDimensions(
  bytes: Uint8Array,
): { width: number; height: number } | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)

  if (isPng(bytes) && bytes.byteLength >= 24) {
    return fourccAt(bytes, 12) === "IHDR"
      ? { width: view.getUint32(16, false), height: view.getUint32(20, false) }
      : null
  }

  if (isGif(bytes) && bytes.byteLength >= 10) {
    return { width: view.getUint16(6, true), height: view.getUint16(8, true) }
  }

  if (isBmp(bytes)) {
    const dib = view.getUint32(14, true)
    if (dib >= 40 && bytes.byteLength >= 26) {
      return { width: Math.abs(view.getInt32(18, true)), height: Math.abs(view.getInt32(22, true)) }
    }
    if (dib === 12 && bytes.byteLength >= 22) {
      return { width: view.getUint16(18, true), height: view.getUint16(20, true) }
    }
    return null
  }

  if (isWebp(bytes) && bytes.byteLength >= 30) {
    const f = fourccAt(bytes, 12)
    if (f === "VP8X") {
      return {
        width: 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16)),
        height: 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16)),
      }
    }
    if (f === "VP8 ") {
      return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff }
    }
    if (f === "VP8L" && bytes[20] === 0x2f) {
      const bits = view.getUint32(21, true)
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
    }
    return null
  }

  if (isJpeg(bytes)) {
    let dims: { width: number; height: number } | null = null
    walkJpeg(bytes, (marker, offset, segLen) => {
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      if (isSof && segLen >= 7) {
        dims = {
          height: (bytes[offset + 3]! << 8) | bytes[offset + 4]!,
          width: (bytes[offset + 5]! << 8) | bytes[offset + 6]!,
        }
        return true
      }
    })
    return dims
  }

  return null
}

function extractPrintableAsciiRuns(bytes: Uint8Array, maxChars = 4_000): string {
  const runs: string[] = []
  let runStart = -1
  let total = 0
  const n = bytes.byteLength
  for (let i = 0; i < n && total < maxChars; i++) {
    const b = bytes[i] as number
    if ((b >= 0x20 && b <= 0x7e) || b >= 0xc0) {
      if (runStart === -1) runStart = i
    } else if (runStart !== -1) {
      if (i - runStart >= 4) {
        const s = LATIN1_DECODER.decode(bytes.subarray(runStart, i))
        const t = s.trim()
        if (t.length >= 4) {
          runs.push(t)
          total += s.length
        }
      }
      runStart = -1
    }
  }
  if (runStart !== -1 && total < maxChars) {
    const end = Math.min(n, runStart + (maxChars - total))
    if (end - runStart >= 4) {
      const t = LATIN1_DECODER.decode(bytes.subarray(runStart, end)).trim()
      if (t.length >= 4) runs.push(t)
    }
  }
  return runs.join(" ")
}

const fourccAt = (b: Uint8Array, o: number) =>
  String.fromCharCode(b[o] ?? 0, b[o + 1] ?? 0, b[o + 2] ?? 0, b[o + 3] ?? 0)

export function extractImageMetadata(bytes: Uint8Array): Record<string, string> {
  const meta: Record<string, string> = {}

  if (isPng(bytes)) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    for (
      let offset = 8, chunks = 0;
      offset + 12 <= bytes.byteLength && chunks++ < MAX_METADATA_CHUNKS;
    ) {
      const length = view.getUint32(offset, false)
      const type = fourccAt(bytes, offset + 4)
      const dataEnd = offset + 8 + length
      if (dataEnd + 4 > bytes.byteLength) break
      const data = bytes.subarray(offset + 8, dataEnd)
      if (type === "tEXt" || type === "iTXt" || type === "zTXt") {
        const nul = data.indexOf(0)
        const key = nul > 0 ? LATIN1_DECODER.decode(data.subarray(0, nul)).trim() : ""
        if (key) {
          if (type === "tEXt")
            meta[`PNG:${key}`] = LATIN1_DECODER.decode(data.subarray(nul + 1)).trim()
          else if (type === "zTXt") meta[`PNG:${key}`] = "[compressed]"
          else {
            const lNul = data.indexOf(0, nul + 3)
            const tNul = lNul >= 0 ? data.indexOf(0, lNul + 1) : -1
            if (tNul >= 0) {
              meta[`PNG:${key}`] =
                data[nul + 1] === 0 ? decodeUtf8(data.subarray(tNul + 1)).trim() : ""
            }
          }
        }
      } else if (type === "eXIf") meta["PNG:eXIf"] = extractPrintableAsciiRuns(data)
      else if (type === "IEND") break
      offset = dataEnd + 4
    }
    return meta
  }

  if (isJpeg(bytes)) {
    walkJpeg(bytes, (marker, offset, segLen) => {
      const payload = bytes.subarray(offset + 2, offset + segLen)
      if (marker === 0xfe) {
        const c = decodeUtf8(payload).trim()
        if (c) meta["JPEG:COM"] = c
      } else if (marker === 0xe1) {
        const h = LATIN1_DECODER.decode(payload.subarray(0, Math.min(29, payload.byteLength)))
        if (h.startsWith("Exif\0\0"))
          meta["JPEG:EXIF"] = extractPrintableAsciiRuns(payload.subarray(6))
        else if (h.startsWith("http://ns.adobe.com/xap/1.0/")) {
          meta["JPEG:XMP"] = decodeUtf8(payload.subarray(29)).trim().slice(0, 4_000)
        } else meta["JPEG:APP1"] = extractPrintableAsciiRuns(payload)
      } else if (marker === 0xed) meta["JPEG:IPTC"] = extractPrintableAsciiRuns(payload)
    })
    return meta
  }

  if (isWebp(bytes)) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    for (
      let offset = 12, chunks = 0;
      offset + 8 <= bytes.byteLength && chunks++ < MAX_METADATA_CHUNKS;
    ) {
      const f = fourccAt(bytes, offset)
      const size = view.getUint32(offset + 4, true)
      const dataEnd = offset + 8 + size
      if (dataEnd > bytes.byteLength) break
      const data = bytes.subarray(offset + 8, dataEnd)
      if (f === "EXIF") meta["WEBP:EXIF"] = extractPrintableAsciiRuns(data)
      else if (f === "XMP ") meta["WEBP:XMP"] = decodeUtf8(data).trim().slice(0, 4_000)
      offset = dataEnd + (size % 2)
    }
    return meta
  }

  if (isGif(bytes)) {
    for (
      let i = bytes.indexOf(0x21, 13);
      i !== -1 && i + 2 < bytes.byteLength;
      i = bytes.indexOf(0x21, i + 1)
    ) {
      if (bytes[i + 1] !== 0xfe) continue
      const parts: Uint8Array[] = []
      let pos = i + 2
      let n = 0
      while (pos < bytes.byteLength && n++ < 256) {
        const len = bytes[pos++]!
        if (len === 0 || pos + len > bytes.byteLength) break
        parts.push(bytes.subarray(pos, pos + len))
        pos += len
      }
      if (parts.length > 0) {
        const comb = new Uint8Array(parts.reduce((s, p) => s + p.byteLength, 0))
        let cur = 0
        for (const p of parts) {
          comb.set(p, cur)
          cur += p.byteLength
        }
        const comment = decodeUtf8(comb).trim()
        if (comment) meta["GIF:Comment"] = comment
      }
      break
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
  const part =
    bytes.buffer instanceof ArrayBuffer ? (bytes as Uint8Array<ArrayBuffer>) : new Uint8Array(bytes)
  return new Blob([part], { type: mimeType })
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
  const fromBlob = async (b: Blob) => new Uint8Array(await b.arrayBuffer())
  if (typeof document !== "undefined" && typeof document.createElement === "function") {
    return {
      createCanvas(w, h) {
        const c = document.createElement("canvas")
        c.width = w
        c.height = h
        return c
      },
      toPngBytes: (c) => htmlCanvasBytes(c, "image/png"),
      toJpegBytes: (c, q = 0.92) => htmlCanvasBytes(c, "image/jpeg", q),
      async decodeImage(bytes, mime) {
        const blob = bytesToBlob(bytes, mime)
        if (typeof createImageBitmap === "function") return decodeBlobWithImageBitmap(blob)
        const url = URL.createObjectURL(blob)
        try {
          const img = await new Promise<HTMLImageElement>((res, rej) => {
            const el = new Image()
            el.onload = () => res(el)
            el.onerror = () => rej(new Error("Failed to decode image in browser."))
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
      decodeImage: (b, m) => decodeBlobWithImageBitmap(bytesToBlob(b, m)),
    }
  }
  // Build the optional Node-only package specifier dynamically so minifiers cannot fold it
  // into a static import literal that browser bundlers or Vite optimizeDeps try to resolve.
  const canvasPkg = ["@napi-rs", "canvas"].join("/")
  const mod = (await import(/* @vite-ignore */ canvasPkg)) as {
    createCanvas: (
      w: number,
      h: number,
    ) => Canvas2DLike & { toBuffer(m: string, q?: number): Uint8Array }
    loadImage: (src: Uint8Array) => Promise<{ width: number; height: number }>
  }
  type NapiCanvas = Canvas2DLike & { toBuffer(m: string, q?: number): Uint8Array }
  const asU8 = (b: Uint8Array) => new Uint8Array(b.buffer, b.byteOffset, b.byteLength)
  return {
    createCanvas: (w, h) => mod.createCanvas(w, h),
    toPngBytes: (c) => asU8((c as NapiCanvas).toBuffer("image/png")),
    toJpegBytes: (c, q = 0.92) =>
      asU8((c as NapiCanvas).toBuffer("image/jpeg", clamp(Math.round(q * 100), 1, 100))),
    async decodeImage(bytes) {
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
  const ctx = context2d(canvas, "OCR preprocessing")

  if (!reuseSource) {
    ctx.imageSmoothingEnabled = true
    drawSource(ctx, ocrWidth, ocrHeight)
  }

  if (typeof ctx.getImageData === "function" && typeof ctx.putImageData === "function") {
    const imgData = ctx.getImageData(0, 0, ocrWidth, ocrHeight)
    const data = imgData.data
    const pixelCount = ocrWidth * ocrHeight
    const stride = Math.max(1, Math.floor(pixelCount / 4_000))

    let tS = 0,
      oS = 0,
      oL = 0,
      lL = 0,
      lD = 0,
      nS = 0
    for (let p = 0; p < pixelCount; p += stride) {
      const idx = p * 4
      const aB = data[idx + 3]!
      const luma = 0.299 * data[idx]! + 0.587 * data[idx + 1]! + 0.114 * data[idx + 2]!
      const a = aB / 255
      const inv = 1 - a
      nS++
      if (aB < 128) tS++
      else {
        oL += luma
        oS++
      }
      lL += luma * a + 255 * inv
      lD += luma * a + 17 * inv
    }

    const darkBg = nS > 0 && tS / nS > 0.15 && oS > 0 && oL / oS > 170
    const bg = darkBg ? 17 : 255
    const invert = nS > 0 && (darkBg ? lD : lL) / nS < DARK_MODE_LUMA_THRESHOLD

    const pnmKind = options?.preferPgm ? (pixelCount <= 4_000_000 ? 6 : 5) : 0
    const pnmHead = pnmKind ? encodeUtf8(`P${pnmKind}\n${ocrWidth} ${ocrHeight}\n255\n`) : null
    const pnm = pnmHead
      ? new Uint8Array(pnmHead.byteLength + pixelCount * (pnmKind === 6 ? 3 : 1))
      : null
    if (pnm && pnmHead) pnm.set(pnmHead, 0)
    let o = pnmHead ? pnmHead.byteLength : 0

    const lut = OCR_GAMMA_LUT
    const grayLut = invert ? OCR_GAMMA_INV_LUT : lut
    const invMask = invert ? 255 : 0
    const len = data.length

    if (pnm && pnmKind === 5) {
      for (let i = 0; i < len; i += 4) {
        let r = data[i] as number
        let g = data[i + 1] as number
        let b = data[i + 2] as number
        const aB = data[i + 3] as number
        if (aB === 255) {
          if (r === g && g === b) {
            pnm[o++] = grayLut[r] as number
            continue
          }
        } else {
          const invA = 255 - aB
          const bgTerm = bg * invA + 127
          const xr = r * aB + bgTerm
          const xg = g * aB + bgTerm
          const xb = b * aB + bgTerm
          r = (xr + 1 + (xr >> 8)) >> 8
          g = (xg + 1 + (xg >> 8)) >> 8
          b = (xb + 1 + (xb >> 8)) >> 8
        }
        r ^= invMask
        g ^= invMask
        b ^= invMask
        const l = (r * 77 + g * 150 + b * 29 + 128) >> 8
        const pastel =
          l >= 200 &&
          (r > g ? (r > b ? r : b) : g > b ? g : b) - (r < g ? (r < b ? r : b) : g < b ? g : b) > 20
        pnm[o++] = pastel ? 255 : (lut[l] as number)
      }
    } else if (pnm) {
      for (let i = 0; i < len; i += 4) {
        let r = data[i] as number
        let g = data[i + 1] as number
        let b = data[i + 2] as number
        const aB = data[i + 3] as number
        if (aB === 255) {
          if (r === g && g === b) {
            const v = grayLut[r] as number
            pnm[o++] = v
            pnm[o++] = v
            pnm[o++] = v
            continue
          }
        } else {
          const invA = 255 - aB
          const bgTerm = bg * invA + 127
          const xr = r * aB + bgTerm
          const xg = g * aB + bgTerm
          const xb = b * aB + bgTerm
          r = (xr + 1 + (xr >> 8)) >> 8
          g = (xg + 1 + (xg >> 8)) >> 8
          b = (xb + 1 + (xb >> 8)) >> 8
        }
        r ^= invMask
        g ^= invMask
        b ^= invMask
        const l = (r * 77 + g * 150 + b * 29 + 128) >> 8
        if (
          l >= 200 &&
          (r > g ? (r > b ? r : b) : g > b ? g : b) - (r < g ? (r < b ? r : b) : g < b ? g : b) > 20
        ) {
          pnm[o++] = 255
          pnm[o++] = 255
          pnm[o++] = 255
        } else {
          pnm[o++] = lut[r] as number
          pnm[o++] = lut[g] as number
          pnm[o++] = lut[b] as number
        }
      }
    } else {
      for (let i = 0; i < len; i += 4) {
        let r = data[i] as number
        let g = data[i + 1] as number
        let b = data[i + 2] as number
        const aB = data[i + 3] as number
        if (aB === 255) {
          if (r === g && g === b) {
            const v = grayLut[r] as number
            data[i] = v
            data[i + 1] = v
            data[i + 2] = v
            continue
          }
        } else {
          const invA = 255 - aB
          const bgTerm = bg * invA + 127
          const xr = r * aB + bgTerm
          const xg = g * aB + bgTerm
          const xb = b * aB + bgTerm
          r = (xr + 1 + (xr >> 8)) >> 8
          g = (xg + 1 + (xg >> 8)) >> 8
          b = (xb + 1 + (xb >> 8)) >> 8
        }
        r ^= invMask
        g ^= invMask
        b ^= invMask
        const l = (r * 77 + g * 150 + b * 29 + 128) >> 8
        if (
          l >= 200 &&
          (r > g ? (r > b ? r : b) : g > b ? g : b) - (r < g ? (r < b ? r : b) : g < b ? g : b) > 20
        ) {
          data[i] = 255
          data[i + 1] = 255
          data[i + 2] = 255
          data[i + 3] = 255
        } else {
          data[i] = lut[r] as number
          data[i + 1] = lut[g] as number
          data[i + 2] = lut[b] as number
          data[i + 3] = 255
        }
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
  let lines: OcrWord[][]

  if (nonEmpty.every((w) => typeof w.lineIndex === "number")) {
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
      return Math.abs(cyA - cyB) > Math.max(4, minH * 0.55) ? cyA - cyB : a.bbox.x0 - b.bbox.x0
    })
    lines = []
    for (const w of sorted) {
      const last = lines[lines.length - 1]
      const prev = last?.[last.length - 1]
      if (last && prev) {
        const minH = Math.min(
          Math.max(1, prev.bbox.y1 - prev.bbox.y0),
          Math.max(1, w.bbox.y1 - w.bbox.y0),
        )
        const dy = Math.abs((w.bbox.y0 + w.bbox.y1 - prev.bbox.y0 - prev.bbox.y1) / 2)
        if (dy <= Math.max(4, minH * 0.6)) {
          last.push(w)
          continue
        }
      }
      lines.push([w])
    }
    for (const line of lines) line.sort((a, b) => a.bbox.x0 - b.bbox.x0)
  }

  let text = ""
  const tracked: TrackedOcrWord[] = []
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li]
    if (!line?.length) continue
    if (li > 0) text += "\n"
    for (let wi = 0; wi < line.length; wi++) {
      const word = line[wi]
      const tok = word?.text.trim()
      if (!word || !tok) continue
      if (wi > 0) text += " "
      const start = text.length
      text += tok
      tracked.push({ start, end: text.length, text: tok, word })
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
    return Math.abs(cyA - cyB) > Math.max(4, minH * 0.5) ? cyA - cyB : a.x0 - b.x0
  })
  const merged: PixelRedactionBox[] = []
  for (const box of sorted) {
    const prev = merged[merged.length - 1]
    if (prev && !prev.manual && !box.manual) {
      const hp = prev.y1 - prev.y0
      const hc = box.y1 - box.y0
      const minH = Math.min(hp, hc)
      const xGap = box.x0 - prev.x1
      const same = prev.replacement === box.replacement
      if (
        minH > 0 &&
        Math.min(prev.y1, box.y1) - Math.max(prev.y0, box.y0) > minH * 0.45 &&
        (same ? xGap <= Math.max(hp, hc) * 1.6 : xGap < 0)
      ) {
        if (
          !same &&
          (box.label === "EPOST" || (prev.label !== "EPOST" && box.x1 - box.x0 > prev.x1 - prev.x0))
        ) {
          prev.label = box.label
          prev.replacement = box.replacement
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
  if (tracked.length === 0 || redactions.length === 0) return []
  let sorted = true
  for (let i = 1; i < tracked.length; i++) {
    if (tracked[i]!.start < tracked[i - 1]!.start) {
      sorted = false
      break
    }
  }
  const words = sorted ? tracked : [...tracked].sort((a, b) => a.start - b.start)
  const reds =
    redactions.length > 1 ? [...redactions].sort((a, b) => a.start - b.start) : redactions
  const raw: PixelRedactionBox[] = []
  let si = 0
  for (const r of reds) {
    while (si < words.length && words[si]!.end <= r.start) si++
    for (let i = si; i < words.length; i++) {
      const it = words[i]!
      if (it.start >= r.end) break
      const len = Math.max(1, it.text.length)
      const sf = Math.max(0, r.start - it.start) / len
      const ef = Math.min(it.text.length, r.end - it.start) / len
      const bb = it.word.bbox
      const bw = Math.max(1, bb.x1 - bb.x0)
      const bh = Math.max(1, bb.y1 - bb.y0)
      const px = Math.max(2, bh * 0.14)
      const py = Math.max(2, bh * 0.16)
      const x0 = Math.max(0, bb.x0 + bw * sf - px)
      const x1 = Math.min(width, bb.x0 + bw * ef + px)
      const y0 = Math.max(0, bb.y0 - py)
      const y1 = Math.min(height, bb.y1 + py)
      if (x1 > x0 && y1 > y0)
        raw.push({ x0, y0, x1, y1, label: r.label, replacement: r.replacement })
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
  if (boxes.length === 0) return
  const c = ctx as Canvas2DContextLike
  const fill = style.fillColor ?? "#111111"
  const tc = style.textColor ?? "#ffffff"
  const labels = style.showLabels !== false

  c.save()
  c.textAlign = "center"
  c.textBaseline = "middle"
  let curFont = ""
  for (const b of boxes) {
    const w = Math.max(2, b.x1 - b.x0)
    const h = Math.max(2, b.y1 - b.y0)
    c.fillStyle = fill
    c.fillRect(b.x0, b.y0, w, h)
    if (labels && b.replacement && h >= 10 && w >= 20) {
      const fs = clamp(Math.floor(h * 0.68), 9, 20)
      const font = `600 ${fs}px -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif`
      if (curFont !== font) {
        c.font = font
        curFont = font
      }
      const canClip = Boolean(c.beginPath && c.rect && c.clip)
      if (canClip) {
        c.save()
        c.beginPath?.()
        c.rect?.(b.x0, b.y0, w, h)
        c.clip?.()
      }
      c.fillStyle = tc
      c.fillText(b.replacement, b.x0 + w / 2, b.y0 + h / 2, Math.max(4, w - 6))
      if (canClip) c.restore()
    }
  }
  c.restore()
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
  sourceCanvas?: Canvas2DLike,
): Promise<OcrWord[]> {
  const prepared = await prepareCanvasForOcr(
    (ctx, w, h) => decoded.drawTo(ctx, 0, 0, w, h),
    decoded.width,
    decoded.height,
    canvasProvider,
    { preferPgm: supportsPgmOcr(ocrProvider), sourceCanvas },
  )
  const rawOcr = await ocrProvider.recognize(prepared.pngBytes, {
    width: prepared.ocrWidth,
    height: prepared.ocrHeight,
    mimeType: prepared.mimeType,
  })
  return scaleOcrWords(rawOcr.words, prepared.scale, decoded.width, decoded.height)
}

export function context2d(
  canvas: { getContext: (type: "2d") => unknown },
  task: string,
): Canvas2DContextLike {
  const context = canvas.getContext("2d") as Canvas2DContextLike | null
  if (!context) throw new Error(`Could not acquire 2D canvas context for ${task}.`)
  return context
}

const NO_TEXT = "No readable text was detected by local OCR in this image."

/** By name, so a style the caller inherits or computes counts too. */
export const copyStyle = (style?: ImageRedactionStyle): ImageRedactionStyle => ({
  fillColor: style?.fillColor,
  textColor: style?.textColor,
  showLabels: style?.showLabels,
})

const missingOcr = (task: string) =>
  new Error(
    `Image ${task} requires a local ocrProvider (pass \`createTesseractOcrProvider()\` or a custom OcrProvider).`,
  )

export async function extractImage(
  bytes: Uint8Array,
  mimeType: string,
  {
    ocrProvider,
    canvasProvider: givenCanvas,
  }: {
    ocrProvider?: OcrProvider
    canvasProvider?: ImageCanvasProvider
  } = {},
): Promise<ExtractedFile> {
  if (!ocrProvider) {
    throw missingOcr("OCR")
  }

  const { canvasProvider, metadata, decoded } = await openValidatedImage(
    bytes,
    mimeType,
    givenCanvas,
  )
  try {
    const scaledWords = await recognizeDecodedImage(decoded, canvasProvider, ocrProvider)
    const { text: rawText } = buildOcrTextAndWords(scaledWords)
    const { normalized: text } = buildOcrNormalizedText(rawText)
    const warnings: string[] = []
    if (!text.trim()) {
      warnings.push(NO_TEXT)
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
  let off = 8
  let chunks = 0
  let dropped = false
  while (off + 12 <= bytes.byteLength && chunks++ < MAX_METADATA_CHUNKS) {
    const total = 12 + view.getUint32(off, false)
    if (off + total > bytes.byteLength) return bytes
    const type = fourccAt(bytes, off + 4)
    if (STRIPPED_PNG_CHUNK_TYPES.has(type)) dropped = true
    else kept.push(bytes.subarray(off, off + total))
    off += total
    if (type === "IEND") break
  }
  if (!dropped) return bytes
  const out = new Uint8Array(kept.reduce((s, p) => s + p.byteLength, 0))
  let cur = 0
  for (const p of kept) {
    out.set(p, cur)
    cur += p.byteLength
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
  const rep = new Map<number, string>()
  const drop = new Set<number>()
  OCR_AT_GLITCH_RE.lastIndex = 0
  for (let m = OCR_AT_GLITCH_RE.exec(text); m !== null; m = OCR_AT_GLITCH_RE.exec(text)) {
    const local = m[1] ?? ""
    const sp1 = m[2] ?? ""
    const sep = m[3] ?? ""
    const sp2 = m[4] ?? ""
    const dom = m[5] ?? ""
    if (isValidOcrAtGlitch(sep, dom)) {
      const at = m.index + local.length + sp1.length
      if (sp1) drop.add(m.index + local.length)
      if (text[at] !== "@") rep.set(at, "@")
      if (sp2) drop.add(at + 1)
    }
  }
  OCR_SPLIT_PNR_RE.lastIndex = 0
  for (let m = OCR_SPLIT_PNR_RE.exec(text); m !== null; m = OCR_SPLIT_PNR_RE.exec(text)) {
    const p1 = m[1] ?? ""
    if (p1.length + (m[2]?.length ?? 0) === 8) drop.add(m.index + p1.length)
  }
  if (drop.size === 0 && rep.size === 0) return { normalized: text, normToOrig: [] }
  const parts: string[] = []
  const normToOrig = new Array<number>(text.length - drop.size + 1)
  let runStart = 0
  let k = 0
  for (let i = 0; i < text.length; i++) {
    if (drop.has(i)) {
      if (i > runStart) parts.push(text.slice(runStart, i))
      runStart = i + 1
      continue
    }
    normToOrig[k++] = i
    const r = rep.get(i)
    if (r !== undefined) {
      if (i > runStart) parts.push(text.slice(runStart, i))
      parts.push(r)
      runStart = i + 1
    }
  }
  if (runStart < text.length) parts.push(text.slice(runStart))
  normToOrig[k] = text.length
  return { normalized: parts.join(""), normToOrig }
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
  // Read here, by name and before any wait, so later changes by the caller have no effect.
  {
    ocrProvider,
    canvasProvider: givenCanvas,
    imageStyle,
    manualRedactions,
    precomputedOcr,
  }: {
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
  const pre = precomputedOcr || undefined
  if (!pre && !ocrProvider) {
    throw missingOcr("redaction")
  }

  const style = copyStyle(imageStyle)
  // Anything else that is not a list throws, since a box that is ignored covers nothing.
  const manual = [...(manualRedactions || [])].map(
    (b) => b && { x: b.x, y: b.y, width: b.width, height: b.height, label: b.label },
  )
  const words = pre?.words.map((word) => {
    const { x0, y0, x1, y1 } = word.bbox
    return { ...word, bbox: { x0, y0, x1, y1 } }
  })
  const fromWidth = pre?.imageWidth as number
  const fromHeight = pre?.imageHeight as number
  const { canvasProvider, metadata, decoded } = await openValidatedImage(
    bytes,
    mimeType,
    givenCanvas,
  )
  try {
    const w = decoded.width
    const h = decoded.height
    const outCanvas = canvasProvider.createCanvas(w, h)
    const outCtx = context2d(outCanvas, "image redaction")
    decoded.drawTo(outCtx, 0, 0, w, h)

    const sx = fromWidth > 0 ? w / fromWidth : 1
    const sy = fromHeight > 0 ? h / fromHeight : 1
    words?.forEach(({ bbox }) => {
      bbox.x0 *= sx
      bbox.x1 *= sx
      bbox.y0 *= sy
      bbox.y1 *= sy
    })
    const scaledWords =
      words ??
      (await recognizeDecodedImage(decoded, canvasProvider, ocrProvider as OcrProvider, outCanvas))

    const { text: extractedText, tracked } = buildOcrTextAndWords(scaledWords)
    const redacted = extractedText
      ? await withOcrEmailNormalization(redactFn)(extractedText)
      : { text: "", redactions: [], map: {}, restore: (v: string) => v }

    const manualBoxes = normalizeManualBoxesToPixels(manual, w, h)
    const allBoxes = [
      ...computePixelRedactionBoxes(tracked, redacted.redactions, w, h),
      ...manualBoxes,
    ]
    drawPixelRedactionBoxes(outCtx, allBoxes, style)

    const outBytes = stripPngMetadataChunks(await canvasProvider.toPngBytes(outCanvas))
    const redactionBoxes: ImageRedactionBoxInfo[] = allBoxes.map((b) => ({
      x: b.x0 / w,
      y: b.y0 / h,
      width: (b.x1 - b.x0) / w,
      height: (b.y1 - b.y0) / h,
      label: b.label,
      replacement: b.replacement,
      ...(b.manual ? { manual: true } : {}),
    }))

    const counts = countByLabel(redacted.redactions)
    if (manualBoxes.length > 0) counts.MANUELL = (counts.MANUELL ?? 0) + manualBoxes.length

    return {
      bytes: outBytes,
      mimeType: "image/png",
      extractedText,
      redactedText: redacted.text,
      totalRedactions: redacted.redactions.length + manualBoxes.length,
      counts,
      redactions: redacted.redactions,
      map: redacted.map,
      metadataCleared: Object.keys(metadata),
      metadataValues: Object.values(metadata).filter((v) => v.length >= 3 && v !== "[compressed]"),
      warnings: !extractedText.trim() && manualBoxes.length === 0 ? [NO_TEXT] : [],
      scannedPages: [],
      ocrApplied: true,
      imageWidth: w,
      imageHeight: h,
      redactionBoxes,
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

const cachedNodeLangDirs = new Map<string, Promise<string | undefined>>()

async function resolveLocalNodeTesseractLangPath(lang: string): Promise<string | undefined> {
  if (typeof process === "undefined" || !process.versions?.node) return undefined
  const hit = cachedNodeLangDirs.get(lang)
  if (hit) return hit
  const p = (async () => {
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
      const files: Array<[string, string]> = []
      for (const code of lang
        .split("+")
        .map((s) => s.trim())
        .filter(Boolean)) {
        try {
          files.push([
            code,
            req.resolve(`@tesseract.js-data/${code}/4.0.0_best_int/${code}.traineddata.gz`),
          ])
        } catch {}
      }
      if (files.length === 0) return undefined
      const dir = path.join(os.tmpdir(), "maskera-tesseract-lang-v1")
      fs.mkdirSync(dir, { recursive: true })
      for (const [code, src] of files) {
        const dest = path.join(dir, `${code}.traineddata.gz`)
        if (!fs.existsSync(dest)) fs.copyFileSync(src, dest)
      }
      return dir
    } catch {
      return undefined
    }
  })()
  cachedNodeLangDirs.set(lang, p)
  return p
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
  const maxWorkers = clamp(options.maxWorkers ?? (isNode ? 4 : 1), 1, 8)
  interface Slot {
    w: Promise<TesseractWorkerLike> | null
    busy: boolean
  }
  interface PendingJob {
    imageBytes: Uint8Array
    resolve: (res: OcrResult) => void
    reject: (err: unknown) => void
  }
  const slots: Slot[] = []
  const pending: PendingJob[] = []
  let pendingHead = 0

  const getWorker = (slot: Slot) =>
    (slot.w ??= (async () => {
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
    }))

  const acquireSlot = (): Slot | undefined => {
    for (const s of slots) {
      if (!s.busy) return s
    }
    if (slots.length < maxWorkers) {
      const s: Slot = { w: null, busy: false }
      slots.push(s)
      return s
    }
    return undefined
  }

  const runOnSlot = (slot: Slot, job: PendingJob): void => {
    slot.busy = true
    void (async () => {
      try {
        const worker = await getWorker(slot)
        let resp: Awaited<ReturnType<TesseractWorkerLike["recognize"]>>
        try {
          resp = await worker.recognize(job.imageBytes, {}, { blocks: true })
        } catch (err) {
          slot.w = null
          void worker.terminate().catch(() => undefined)
          throw err
        }
        const words: OcrWord[] = []
        let lineIndex = 0
        for (const blk of resp.data?.blocks ?? []) {
          for (const para of blk.paragraphs ?? []) {
            for (const line of para.lines ?? []) {
              let has = false
              for (const w of line.words ?? []) {
                const text = (w.text ?? "").trim()
                const { x0, y0, x1, y1 } = w.bbox ?? {}
                if (!text || x0 == null || y0 == null || x1 == null || y1 == null) continue
                words.push({
                  text,
                  bbox: { x0, y0, x1, y1 },
                  lineIndex,
                  ...(typeof w.confidence === "number" ? { confidence: w.confidence } : {}),
                })
                has = true
              }
              if (has) lineIndex++
            }
          }
        }
        job.resolve({ text: resp.data?.text ?? "", words })
      } catch (err) {
        job.reject(err)
      } finally {
        slot.busy = false
        drain()
      }
    })()
  }

  const drain = (): void => {
    while (pendingHead < pending.length) {
      const slot = acquireSlot()
      if (!slot) break
      const job = pending[pendingHead++]
      if (pendingHead >= pending.length) {
        pending.length = 0
        pendingHead = 0
      } else if (pendingHead >= 32) {
        pending.splice(0, pendingHead)
        pendingHead = 0
      }
      if (job) runOnSlot(slot, job)
    }
  }

  const provider: OcrProvider = {
    recognize(imageBytes: Uint8Array): Promise<OcrResult> {
      return new Promise<OcrResult>((resolve, reject) => {
        const slot = acquireSlot()
        if (slot) {
          runOnSlot(slot, { imageBytes, resolve, reject })
        } else {
          pending.push({ imageBytes, resolve, reject })
        }
      })
    },
    async terminate(): Promise<void> {
      const queued = pending.splice(pendingHead)
      pending.length = 0
      pendingHead = 0
      for (const job of queued) job.reject(new Error("OCR provider terminated."))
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

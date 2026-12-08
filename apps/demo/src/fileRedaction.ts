import type { Redaction, RedactResult } from "@maskera/core"
import {
  buildOcrNormalizedText,
  buildOcrTextAndWords,
  computePixelRedactionBoxes,
  configurePdfWorker,
  createTesseractOcrProvider,
  extractFileText,
  type FileFormat,
  type ImageRedactionBoxInfo,
  type ManualRedactionBox,
  type OcrProvider,
  type OcrWord,
  redactFile,
} from "@maskera/files"
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url"

configurePdfWorker(pdfWorkerUrl)

let sharedBrowserOcrProvider: OcrProvider | null = null

export function getBrowserOcrProvider(): OcrProvider {
  if (!sharedBrowserOcrProvider) {
    sharedBrowserOcrProvider = createTesseractOcrProvider({
      lang: "swe+eng",
      workerPath: "/ocr/worker.min.js",
      corePath: "/ocr/tesseract-core-simd-lstm.wasm.js",
      langPath: "/ocr",
      workerBlobURL: false,
      cacheMethod: "none",
    })
  }
  return sharedBrowserOcrProvider
}

export interface LoadedDemoFile {
  name: string
  bytes: Uint8Array
  format: FileFormat
  mimeType: string
  text: string
  totalPages?: number
  scannedPages: number[]
  warnings: string[]
  ocrApplied?: boolean
  imageWidth?: number
  imageHeight?: number
  ocrWords?: OcrWord[]
}

export interface RedactedDownload {
  blob: Blob
  fileName: string
  verified: boolean
  totalRedactions: number
}

export function buildMaskedFileName(originalName: string, format: FileFormat): string {
  const dot = originalName.lastIndexOf(".")
  if (format === "image") {
    const stem = dot > 0 ? originalName.slice(0, dot) : originalName
    return `${stem}.masked.png`
  }
  if (dot > 0) {
    return `${originalName.slice(0, dot)}.masked${originalName.slice(dot)}`
  }
  const fallbackExt = format === "text" ? ".txt" : `.${format}`
  return `${originalName}.masked${fallbackExt}`
}

export function computeImagePreviewBoxes(
  loaded: LoadedDemoFile,
  redactions: readonly Redaction[],
): ImageRedactionBoxInfo[] {
  if (loaded.format !== "image" || !loaded.ocrWords || !loaded.imageWidth || !loaded.imageHeight) {
    return []
  }
  const { text: rawText, tracked } = buildOcrTextAndWords(loaded.ocrWords)
  const { normToOrig } = buildOcrNormalizedText(rawText)
  const mappedRedactions =
    normToOrig.length > 0
      ? redactions.map((r) => ({
          ...r,
          start: normToOrig[r.start] ?? r.start,
          end: normToOrig[r.end] ?? r.end,
        }))
      : redactions
  const boxes = computePixelRedactionBoxes(
    tracked,
    mappedRedactions,
    loaded.imageWidth,
    loaded.imageHeight,
  )
  return boxes.map((b) => ({
    x: b.x0 / (loaded.imageWidth ?? 1),
    y: b.y0 / (loaded.imageHeight ?? 1),
    width: (b.x1 - b.x0) / (loaded.imageWidth ?? 1),
    height: (b.y1 - b.y0) / (loaded.imageHeight ?? 1),
    label: b.label,
    replacement: b.replacement,
  }))
}

export async function loadBrowserFile(file: File): Promise<LoadedDemoFile> {
  const bytes = new Uint8Array(await file.arrayBuffer())
  const ocrProvider = getBrowserOcrProvider()
  const extracted = await extractFileText(bytes, {
    fileName: file.name,
    mimeType: file.type,
    pdfWorkerSrc: pdfWorkerUrl,
    ocrProvider,
    ocrScannedPdfPages: true,
  })
  return {
    name: file.name,
    bytes,
    format: extracted.format,
    mimeType: extracted.mimeType,
    text: extracted.text,
    totalPages: extracted.totalPages,
    scannedPages: extracted.scannedPages,
    warnings: extracted.warnings,
    ...(extracted.ocrApplied ? { ocrApplied: true } : {}),
    ...(extracted.imageWidth !== undefined ? { imageWidth: extracted.imageWidth } : {}),
    ...(extracted.imageHeight !== undefined ? { imageHeight: extracted.imageHeight } : {}),
    ...(extracted.ocrWords !== undefined ? { ocrWords: extracted.ocrWords } : {}),
  }
}

export async function buildRedactedBrowserFile(
  loaded: LoadedDemoFile,
  redactWithModel: (docText: string) => Promise<RedactResult>,
  precomputedResult: RedactResult | null = null,
  manualRedactions: readonly ManualRedactionBox[] = [],
): Promise<RedactedDownload> {
  const ocrProvider = getBrowserOcrProvider()
  const precomputedOcr =
    loaded.format === "image" &&
    loaded.ocrWords !== undefined &&
    loaded.imageWidth !== undefined &&
    loaded.imageHeight !== undefined
      ? {
          words: loaded.ocrWords,
          imageWidth: loaded.imageWidth,
          imageHeight: loaded.imageHeight,
        }
      : undefined

  const res = await redactFile(
    loaded.bytes,
    async (docText) => {
      if (precomputedResult && docText === loaded.text) {
        return precomputedResult
      }
      return redactWithModel(docText)
    },
    {
      fileName: loaded.name,
      mimeType: loaded.mimeType,
      pdfWorkerSrc: pdfWorkerUrl,
      ocrProvider,
      ocrScannedPdfPages: true,
      precomputedOcr,
      manualRedactions,
      verify: true,
    },
  )

  if (!res.verified) {
    throw new Error("Verification failed: residual PII remained in the output file.")
  }
  if (res.scannedPages.length > 0) {
    throw new Error(
      `Blocked: PDF page(s) ${res.scannedPages.join(", ")} lack a text layer and cannot be masked without OCR.`,
    )
  }

  const copy = new Uint8Array(res.bytes.byteLength)
  copy.set(res.bytes)
  return {
    blob: new Blob([copy], { type: res.mimeType }),
    fileName: buildMaskedFileName(loaded.name, res.format),
    verified: res.verified,
    totalRedactions: res.totalRedactions,
  }
}

import {
  detectFileFormat,
  extensionForFormat,
  isSupportedFileFormat,
  MAX_DEFAULT_FILE_BYTES,
  mimeTypeForFormat,
} from "./detect"
import {
  buildOcrNormalizedText,
  buildOcrTextAndWords,
  computePixelRedactionBoxes,
  createTesseractOcrProvider,
  extractImage,
  extractImageMetadata,
  inspectImageHeaderDimensions,
  normalizeManualBoxesToPixels,
  redactImage,
  stripPngMetadataChunks,
} from "./image"
import {
  extractDocx,
  extractXlsx,
  redactDocx,
  redactXlsx,
  restoreDocx,
  restoreXlsx,
} from "./office"
import { configurePdfWorker, extractPdf, redactPdf } from "./pdf"
import type {
  ExtractedFile,
  ExtractFileOptions,
  RedactedFileResult,
  RedactFileOptions,
  RestoredFileResult,
  RestoreFileOptions,
  TextRedactor,
  TextRestorer,
} from "./types"
import { verifyRedactedFile } from "./verify"
import { countByLabel, decodeUtf8, encodeUtf8 } from "./xml"

export type { TesseractOcrOptions } from "./image"
export type {
  Canvas2DLike,
  DecodedImageLike,
  DetectedFile,
  DetectedFileFormat,
  ExtractedFile,
  ExtractedSection,
  ExtractFileOptions,
  FileFormat,
  FileVerificationResult,
  ImageCanvasProvider,
  ImageRedactionBoxInfo,
  ImageRedactionStyle,
  ManualRedactionBox,
  OcrBbox,
  OcrProvider,
  OcrResult,
  OcrWord,
  PdfCanvasProvider,
  PdfRedactionStyle,
  RedactedFileResult,
  RedactFileOptions,
  RestoredFileResult,
  RestoreFileOptions,
  TextRedactor,
  TextRestorer,
} from "./types"
export {
  buildOcrNormalizedText,
  buildOcrTextAndWords,
  computePixelRedactionBoxes,
  configurePdfWorker,
  createTesseractOcrProvider,
  detectFileFormat,
  extensionForFormat,
  extractImageMetadata,
  inspectImageHeaderDimensions,
  isSupportedFileFormat,
  MAX_DEFAULT_FILE_BYTES,
  mimeTypeForFormat,
  normalizeManualBoxesToPixels,
  stripPngMetadataChunks,
  verifyRedactedFile,
}

const UNICODE_DASH_TEST_RE = /[\u2010-\u2015\u2212]/
const UNICODE_DASH_GLOBAL_RE = /[\u2010-\u2015\u2212]/g
// Avoid folding en-dashes in Swedish year ranges ("2020–2024") that could look like 4-4 Bankgiro numbers.
const YEAR_RANGE_EN_DASH_RE = /\b(?:19|20)\d{2}\u2013(?:19|20)\d{2}\b/g
const ASCII_DIGIT_RE = /^\d$/

function foldUnicodeDashes(text: string): string {
  return text.replace(UNICODE_DASH_GLOBAL_RE, (ch, offset: number, full: string) => {
    if (ch === "\u2013") {
      YEAR_RANGE_EN_DASH_RE.lastIndex = Math.max(0, offset - 4)
      const m = YEAR_RANGE_EN_DASH_RE.exec(full)
      if (m && m.index + 4 === offset) return ch
    }
    if (ch === "\u2014" || ch === "\u2015") {
      // Only fold em-dash / horizontal bar when flanked by digits (common OCR output
      // for wide monospace hyphens in PNRs, phones, and Bankgiro/Plusgiro numbers).
      const prev = offset > 0 ? (full[offset - 1] ?? "") : ""
      const next = offset + 1 < full.length ? (full[offset + 1] ?? "") : ""
      if (!ASCII_DIGIT_RE.test(prev) || !ASCII_DIGIT_RE.test(next)) return ch
    }
    return "-"
  })
}

/**
 * Wraps `redactFn` with 1-to-1 UTF-16 length-preserving Unicode dash folding
 * (`‐`, `‑`, `‒`, `–`, `−` -> `-`) so Word AutoCorrect en-dashes and PDF
 * non-breaking hyphens never bypass Swedish PNR/phone/account detectors, while
 * year ranges (`2020–2024`), untouched dashes, and restored values stay exact.
 */
function withUnicodeDashNormalization(redactFn: TextRedactor): TextRedactor {
  return async (text: string) => {
    if (!UNICODE_DASH_TEST_RE.test(text)) return redactFn(text)
    const folded = foldUnicodeDashes(text)
    if (folded === text) return redactFn(text)
    const res = await redactFn(folded)
    if (res.redactions.length === 0) return { ...res, text }

    const redactions = res.redactions.map((r) => ({
      ...r,
      value: text.slice(r.start, r.end),
    }))
    const sorted = [...redactions].sort((a, b) => a.start - b.start)
    let out = ""
    let cursor = 0
    const map: Record<string, string> = { ...res.map }
    for (const r of sorted) {
      if (r.start >= cursor && r.end <= text.length) {
        out += text.slice(cursor, r.start) + r.replacement
        cursor = r.end
        map[r.replacement] = r.value
      }
    }
    out += text.slice(cursor)
    return { ...res, text: out, redactions, map }
  }
}

function assertSizeLimit(bytes: Uint8Array, maxBytes: number, fileName?: string): void {
  if (bytes.byteLength > maxBytes) {
    const label = fileName ? `"${fileName}"` : "File"
    throw new Error(`${label} is ${bytes.byteLength} bytes (max ${maxBytes} bytes).`)
  }
}

/**
 * Extracts readable text, section structure, metadata, and scanned-page
 * warnings from UTF-8 text, PDF, DOCX, XLSX, or image files completely locally.
 */
export async function extractFileText(
  bytes: Uint8Array,
  options: ExtractFileOptions = {},
): Promise<ExtractedFile> {
  const maxBytes = options.maxBytes ?? MAX_DEFAULT_FILE_BYTES
  assertSizeLimit(bytes, maxBytes, options.fileName)

  const detected = detectFileFormat(bytes, options.fileName, options.mimeType)
  if (detected.format === "binary") {
    const label = options.fileName ? `"${options.fileName}"` : "File"
    throw new Error(
      `${label} appears to be an unsupported binary file (${detected.mimeType}). Supported formats: UTF-8 text, PDF, DOCX, XLSX, PNG/JPEG/WebP/GIF/BMP images.`,
    )
  }

  if (detected.format === "text") {
    const text = decodeUtf8(bytes)
    return {
      format: "text",
      mimeType: detected.mimeType,
      text,
      sections: [{ id: "body", label: options.fileName ?? "text", text }],
      metadata: {},
      warnings: [],
      scannedPages: [],
    }
  }

  if (detected.format === "docx") {
    return extractDocx(bytes)
  }

  if (detected.format === "xlsx") {
    return extractXlsx(bytes)
  }

  if (detected.format === "image") {
    return extractImage(bytes, detected.mimeType, {
      ocrProvider: options.ocrProvider,
      canvasProvider: options.canvasProvider,
    })
  }

  return extractPdf(bytes, {
    pdfWorkerSrc: options.pdfWorkerSrc,
    ocrProvider: options.ocrProvider,
    canvasProvider: options.canvasProvider,
    ocrScannedPdfPages: options.ocrScannedPdfPages,
  })
}

/**
 * Redacts PII inside a UTF-8 text, PDF, DOCX, XLSX, or image file locally,
 * producing clean output bytes with metadata scrubbed and optional
 * post-redaction leak verification.
 */
export async function redactFile(
  bytes: Uint8Array,
  redactFn: TextRedactor,
  options: RedactFileOptions = {},
): Promise<RedactedFileResult> {
  const maxBytes = options.maxBytes ?? MAX_DEFAULT_FILE_BYTES
  assertSizeLimit(bytes, maxBytes, options.fileName)

  const detected = detectFileFormat(bytes, options.fileName, options.mimeType)
  if (detected.format === "binary") {
    const label = options.fileName ? `"${options.fileName}"` : "File"
    throw new Error(
      `${label} appears to be an unsupported binary file (${detected.mimeType}). Supported formats: UTF-8 text, PDF, DOCX, XLSX, PNG/JPEG/WebP/GIF/BMP images.`,
    )
  }

  const shouldVerify = options.verify !== false
  const normalizedRedactFn = withUnicodeDashNormalization(redactFn)

  if (detected.format === "text") {
    const extractedText = decodeUtf8(bytes)
    const result = await normalizedRedactFn(extractedText)
    const outBytes = encodeUtf8(result.text)
    const verification = shouldVerify
      ? await verifyRedactedFile(
          outBytes,
          "text",
          result.redactions.map((r) => r.value),
        )
      : { verified: true, leaks: [] }

    return {
      format: "text",
      mimeType: detected.mimeType,
      bytes: outBytes,
      extractedText,
      redactedText: result.text,
      totalRedactions: result.redactions.length,
      counts: countByLabel(result.redactions),
      redactions: result.redactions,
      map: result.map,
      metadataCleared: [],
      warnings: [],
      scannedPages: [],
      verified: verification.verified,
      verificationLeaks: verification.leaks,
    }
  }

  if (detected.format === "image") {
    const imgOut = await redactImage(bytes, detected.mimeType, normalizedRedactFn, {
      ocrProvider: options.ocrProvider,
      canvasProvider: options.canvasProvider,
      imageStyle: options.imageStyle,
      manualRedactions: options.manualRedactions,
      precomputedOcr: options.precomputedOcr,
    })
    const secrets = [...imgOut.redactions.map((r) => r.value), ...imgOut.metadataValues]
    const verification = shouldVerify
      ? await verifyRedactedFile(imgOut.bytes, "image", secrets)
      : { verified: true, leaks: [] }

    return {
      format: "image",
      mimeType: imgOut.mimeType,
      bytes: imgOut.bytes,
      extractedText: imgOut.extractedText,
      redactedText: imgOut.redactedText,
      totalRedactions: imgOut.totalRedactions,
      counts: imgOut.counts,
      redactions: imgOut.redactions,
      map: imgOut.map,
      metadataCleared: imgOut.metadataCleared,
      warnings: imgOut.warnings,
      scannedPages: [],
      ocrApplied: imgOut.ocrApplied,
      imageWidth: imgOut.imageWidth,
      imageHeight: imgOut.imageHeight,
      redactionBoxes: imgOut.redactionBoxes,
      verified: verification.verified,
      verificationLeaks: verification.leaks,
    }
  }

  const out =
    detected.format === "docx"
      ? await redactDocx(bytes, normalizedRedactFn)
      : detected.format === "xlsx"
        ? await redactXlsx(bytes, normalizedRedactFn)
        : await redactPdf(bytes, normalizedRedactFn, {
            pdfStyle: options.pdfStyle,
            canvasProvider: options.canvasProvider,
            pdfWorkerSrc: options.pdfWorkerSrc,
            burnAllPdfPages: options.burnAllPdfPages,
            ocrProvider: options.ocrProvider,
            ocrScannedPdfPages: options.ocrScannedPdfPages,
          })
  const secrets = [...out.redactions.map((r) => r.value), ...out.metadataValues]
  const verification = shouldVerify
    ? await verifyRedactedFile(
        out.bytes,
        detected.format,
        secrets,
        detected.format === "pdf" ? { pdfWorkerSrc: options.pdfWorkerSrc } : undefined,
      )
    : { verified: true, leaks: [] }

  return {
    format: detected.format,
    mimeType: detected.mimeType,
    bytes: out.bytes,
    extractedText: out.extractedText,
    redactedText: out.redactedText,
    totalRedactions: out.totalRedactions,
    counts: out.counts,
    redactions: out.redactions,
    map: out.map,
    metadataCleared: out.metadataCleared,
    warnings: out.warnings,
    scannedPages: out.scannedPages ?? [],
    ...(out.redactedPages !== undefined ? { redactedPages: out.redactedPages } : {}),
    ...(out.totalPages !== undefined ? { totalPages: out.totalPages } : {}),
    ...("ocrApplied" in out && out.ocrApplied ? { ocrApplied: true } : {}),
    verified: verification.verified,
    verificationLeaks: verification.leaks,
  }
}

/**
 * Restores Maskera placeholders (`[NAMN_1]`, etc.) inside a UTF-8 text, DOCX,
 * or XLSX file. PDFs and images are irreversibly burned and cannot be restored
 * in place.
 */
export async function restoreFile(
  bytes: Uint8Array,
  restoreFn: TextRestorer,
  options: RestoreFileOptions = {},
): Promise<RestoredFileResult> {
  const maxBytes = options.maxBytes ?? MAX_DEFAULT_FILE_BYTES
  assertSizeLimit(bytes, maxBytes, options.fileName)

  const detected = detectFileFormat(bytes, options.fileName, options.mimeType)
  if (detected.format === "pdf") {
    throw new Error(
      "PDF redactions are irreversibly burned into page pixels and cannot be restored in place.",
    )
  }
  if (detected.format === "image") {
    throw new Error(
      "Image redactions are irreversibly burned into pixels and cannot be restored in place.",
    )
  }
  if (detected.format === "binary") {
    const label = options.fileName ? `"${options.fileName}"` : "File"
    throw new Error(
      `${label} is not a supported restorable file (${detected.mimeType}). Supported: UTF-8 text, DOCX, XLSX.`,
    )
  }

  if (detected.format === "text") {
    const before = decodeUtf8(bytes)
    const after = await restoreFn(before)
    const placeholderMatches = before.match(/\[[A-ZÅÄÖ][A-ZÅÄÖ0-9_]*_\d+\]/g) ?? []
    let restoredCount = 0
    for (const token of new Set(placeholderMatches)) {
      if (!after.includes(token)) restoredCount += 1
    }
    return {
      format: "text",
      mimeType: detected.mimeType,
      bytes: encodeUtf8(after),
      restoredCount,
    }
  }

  if (detected.format === "docx") {
    const restored = await restoreDocx(bytes, restoreFn)
    return {
      format: "docx",
      mimeType: detected.mimeType,
      bytes: restored.bytes,
      restoredCount: restored.restoredCount,
    }
  }

  const restored = await restoreXlsx(bytes, restoreFn)
  return {
    format: "xlsx",
    mimeType: detected.mimeType,
    bytes: restored.bytes,
    restoredCount: restored.restoredCount,
  }
}

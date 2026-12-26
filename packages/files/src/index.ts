import { snapshotFileBytes } from "./byteView"
import {
  detectFileFormat,
  detectFileFormatWithText,
  inspectFileInput,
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
import type { OfficeArchive } from "./officeArchive"
import { configurePdfWorker, extractPdf, redactPdf } from "./pdf"
import type {
  DetectedFile,
  ExtractedFile,
  ExtractFileOptions,
  FileFormat,
  RedactedFileResult,
  RedactFileOptions,
  RestoredFileResult,
  RestoreFileOptions,
  TextRedactor,
  TextRestorer,
  UnreportedScanOptions,
  UnreportedScanText,
} from "./types"
import { skippedVerification, verifyRedactedFile } from "./verify"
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
  FileVerification,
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
  UnreportedScanOptions,
  UnreportedScanText,
} from "./types"
export {
  buildOcrNormalizedText,
  buildOcrTextAndWords,
  computePixelRedactionBoxes,
  configurePdfWorker,
  createTesseractOcrProvider,
  detectFileFormat,
  detectFileFormatWithText,
  extractImageMetadata,
  inspectImageHeaderDimensions,
  MAX_DEFAULT_FILE_BYTES,
  mimeTypeForFormat,
  normalizeManualBoxesToPixels,
  snapshotFileBytes,
  stripPngMetadataChunks,
  verifyRedactedFile,
}

const UNICODE_DASH_TEST_RE = /[\u2010-\u2015\u2212]/
const UNICODE_DASH_GLOBAL_RE = /[\u2010-\u2015\u2212]/g
// Avoid folding en-dashes in Swedish year ranges ("2020–2024") that could look like 4-4 Bankgiro numbers.
const YEAR_RANGE_EN_DASH_RE = /\b(?:19|20)\d{2}\u2013(?:19|20)\d{2}\b/

function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57
}

function foldUnicodeDashes(text: string): string {
  return text.replace(UNICODE_DASH_GLOBAL_RE, (ch, offset: number, full: string) => {
    if (ch === "\u2013" && offset >= 4) {
      const start = Math.max(0, offset - 5)
      const m = YEAR_RANGE_EN_DASH_RE.exec(full.slice(start, offset + 6))
      if (m && start + m.index + 4 === offset) return ch
    }
    if (ch === "\u2014" || ch === "\u2015") {
      if (
        !isAsciiDigit(full.charCodeAt(offset - 1)) ||
        !isAsciiDigit(full.charCodeAt(offset + 1))
      ) {
        return ch
      }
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

function detectInput(
  input: Uint8Array,
  options: { maxBytes?: number; fileName?: string; mimeType?: string },
  binMsg: string,
): {
  detected: DetectedFile & { format: FileFormat }
  text?: string
  bytes: Uint8Array
  office?: OfficeArchive
} {
  const label = options.fileName ? `"${options.fileName}"` : "File"
  const bytes = snapshotFileBytes(input, options.maxBytes ?? MAX_DEFAULT_FILE_BYTES, label)
  const res = inspectFileInput(bytes, options.fileName, options.mimeType)
  if (res.rejection) throw res.rejection
  if (res.detected.format === "binary") {
    throw new Error(`${label} ${binMsg} (${res.detected.mimeType}).`)
  }
  return { ...res, bytes, detected: res.detected as DetectedFile & { format: FileFormat } }
}

/** Closing a PDF can leave pdf.js calls pending forever, so an abort must not wait for them. */
function untilAborted<T>(signal: AbortSignal | undefined, work: Promise<T>): Promise<T> {
  if (!signal) return work
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason)
    signal.addEventListener("abort", stop, { once: true })
    if (signal.aborted) stop()
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop))
  })
}

const SUPPORTED_EXTRACT_MSG =
  "appears to be an unsupported binary file. Supported formats: UTF-8 text, PDF, DOCX, XLSX, PNG/JPEG/WebP/GIF/BMP images"

export function extractFileText(
  input: Uint8Array,
  options: UnreportedScanOptions,
): Promise<UnreportedScanText>
export function extractFileText(
  input: Uint8Array,
  options?: ExtractFileOptions,
): Promise<ExtractedFile>
export async function extractFileText(
  input: Uint8Array,
  options: Omit<ExtractFileOptions, "leaveScannedPagesUnreported"> &
    Partial<UnreportedScanOptions> = {},
): Promise<ExtractedFile | UnreportedScanText> {
  options.signal?.throwIfAborted()
  const {
    bytes,
    detected,
    text: decodedText,
    office,
  } = detectInput(input, options, SUPPORTED_EXTRACT_MSG)

  if (detected.format === "text") {
    const text = decodedText ?? decodeUtf8(bytes)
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
    return extractDocx(office ?? bytes)
  }

  if (detected.format === "xlsx") {
    return extractXlsx(office ?? bytes)
  }

  if (detected.format === "image") {
    return extractImage(bytes, detected.mimeType, {
      ocrProvider: options.ocrProvider,
      canvasProvider: options.canvasProvider,
    })
  }

  const extracted = await untilAborted(options.signal, extractPdf(bytes, options))
  if (!options.leaveScannedPagesUnreported) return extracted
  // Dropped so untyped callers cannot read an empty scan list as "nothing was scanned".
  const { format, mimeType, text } = extracted
  options.onPagesWithLittleText?.(extracted.scannedPages)
  return { format, mimeType, text }
}

// Retain the checked immutable text, never trust caller-editable flags, bytes or deserialized results.
const drafts = new WeakMap<RedactedFileResult, string>()

/** Only for an explicit local save. The warning travels with the plain-text draft. */
export function localTextDraft(result: RedactedFileResult): Uint8Array {
  const text = drafts.get(result)
  if (text === undefined) {
    if (result.verification?.reason === "no-values")
      throw new Error("Unverified file. No values could be checked.")
    if (result.verification?.reason === "partial")
      throw new Error("Unverified file. Some values could not be checked.")
    throw new Error("Unverified file. Only a checked local text draft can be saved.")
  }
  return encodeUtf8(text)
}

/** Redact locally for inspection. No result authorizes automatic sharing. */
export async function redactFile(
  input: Uint8Array,
  redactFn: TextRedactor,
  options: RedactFileOptions = {},
): Promise<RedactedFileResult> {
  options.signal?.throwIfAborted()
  const {
    bytes,
    detected,
    text: decodedText,
    office,
  } = detectInput(input, options, SUPPORTED_EXTRACT_MSG)

  const shouldVerify = options.verify !== false
  const normalizedRedactFn = withUnicodeDashNormalization(redactFn)

  if (detected.format === "text") {
    const extractedText = decodedText ?? decodeUtf8(bytes)
    const res = await normalizedRedactFn(extractedText)
    const text = res.text
    const outBytes = encodeUtf8(text)
    const draft = `[Privat utkast / Private draft] Ej verifierat. Dela inte. / Unverified. Do not share.\n\n${text}`
    const v = shouldVerify
      ? await verifyRedactedFile(
          encodeUtf8(draft),
          "text",
          res.redactions.map((r) => r.value),
        )
      : skippedVerification()
    const result: RedactedFileResult = {
      format: "text",
      mimeType: detected.mimeType,
      bytes: outBytes,
      extractedText,
      redactedText: text,
      totalRedactions: res.redactions.length,
      counts: countByLabel(res.redactions),
      redactions: res.redactions,
      map: res.map,
      metadataCleared: [],
      warnings: [],
      scannedPages: [],
      verified: false,
      verification: v.verification,
      verificationLeaks: v.leaks,
    }
    if (v.verification.reason === "known-values-only") {
      drafts.set(result, draft)
    }
    return result
  }

  const out =
    detected.format === "image"
      ? await redactImage(bytes, detected.mimeType, normalizedRedactFn, {
          ocrProvider: options.ocrProvider,
          canvasProvider: options.canvasProvider,
          imageStyle: options.imageStyle,
          manualRedactions: options.manualRedactions,
          precomputedOcr: options.precomputedOcr,
        })
      : detected.format === "docx"
        ? await redactDocx(office ?? bytes, normalizedRedactFn)
        : detected.format === "xlsx"
          ? await redactXlsx(office ?? bytes, normalizedRedactFn)
          : await untilAborted(
              options.signal,
              redactPdf(bytes, normalizedRedactFn, {
                signal: options.signal,
                pdfStyle: options.pdfStyle,
                canvasProvider: options.canvasProvider,
                pdfWorkerSrc: options.pdfWorkerSrc,
                burnAllPdfPages: options.burnAllPdfPages,
                ocrProvider: options.ocrProvider,
                ocrScannedPdfPages: options.ocrScannedPdfPages,
              }),
            )
  const secrets = [...out.redactions.map((r) => r.value), ...out.metadataValues]
  const v = shouldVerify
    ? await verifyRedactedFile(
        out.bytes,
        detected.format,
        secrets,
        detected.format === "pdf" ? { pdfWorkerSrc: options.pdfWorkerSrc } : undefined,
      )
    : skippedVerification()

  return {
    format: detected.format,
    mimeType: "mimeType" in out ? out.mimeType : detected.mimeType,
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
    ...("redactedPages" in out && out.redactedPages !== undefined
      ? { redactedPages: out.redactedPages }
      : {}),
    ...("totalPages" in out && out.totalPages !== undefined ? { totalPages: out.totalPages } : {}),
    ...("ocrApplied" in out && out.ocrApplied ? { ocrApplied: true } : {}),
    ...("imageWidth" in out
      ? {
          imageWidth: out.imageWidth,
          imageHeight: out.imageHeight,
          redactionBoxes: out.redactionBoxes,
        }
      : {}),
    verified: false,
    verification: v.verification,
    verificationLeaks: v.leaks,
  }
}

/**
 * Restores Maskera placeholders (`[NAMN_1]`, etc.) inside a UTF-8 text, DOCX,
 * or XLSX file. PDFs and images are irreversibly burned and cannot be restored
 * in place.
 */
export async function restoreFile(
  input: Uint8Array,
  restoreFn: TextRestorer,
  options: RestoreFileOptions = {},
): Promise<RestoredFileResult> {
  const {
    bytes,
    detected,
    text: decodedText,
    office,
  } = detectInput(
    input,
    options,
    "is not a supported restorable file. Supported: UTF-8 text, DOCX, XLSX",
  )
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

  if (detected.format === "text") {
    const before = decodedText ?? decodeUtf8(bytes)
    const after = await restoreFn(before)
    const placeholderMatches = before.match(/\[[A-ZÅÄÖ][A-ZÅÄÖ0-9_]*_\d+\]/g) ?? []
    let restoredCount = 0
    if (placeholderMatches.length > 0) {
      const remaining = new Set(after.match(/\[[A-ZÅÄÖ][A-ZÅÄÖ0-9_]*_\d+\]/g) ?? [])
      for (const token of new Set(placeholderMatches)) {
        if (!remaining.has(token)) restoredCount += 1
      }
    }
    return {
      format: "text",
      mimeType: detected.mimeType,
      bytes: encodeUtf8(after),
      restoredCount,
    }
  }

  if (detected.format === "docx") {
    const restored = await restoreDocx(office ?? bytes, restoreFn)
    return {
      format: "docx",
      mimeType: detected.mimeType,
      bytes: restored.bytes,
      restoredCount: restored.restoredCount,
    }
  }

  const restored = await restoreXlsx(office ?? bytes, restoreFn)
  return {
    format: "xlsx",
    mimeType: detected.mimeType,
    bytes: restored.bytes,
    restoredCount: restored.restoredCount,
  }
}

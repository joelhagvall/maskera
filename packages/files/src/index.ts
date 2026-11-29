import {
  detectFileFormat,
  extensionForFormat,
  isSupportedFileFormat,
  MAX_DEFAULT_FILE_BYTES,
  mimeTypeForFormat,
} from "./detect"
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
import { decodeUtf8, encodeUtf8 } from "./xml"

export type {
  Canvas2DLike,
  DetectedFile,
  DetectedFileFormat,
  ExtractedFile,
  ExtractedSection,
  ExtractFileOptions,
  FileFormat,
  FileVerificationResult,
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
  configurePdfWorker,
  detectFileFormat,
  extensionForFormat,
  isSupportedFileFormat,
  MAX_DEFAULT_FILE_BYTES,
  mimeTypeForFormat,
  verifyRedactedFile,
}

function assertSizeLimit(bytes: Uint8Array, maxBytes: number, fileName?: string): void {
  if (bytes.byteLength > maxBytes) {
    const label = fileName ? `"${fileName}"` : "File"
    throw new Error(`${label} is ${bytes.byteLength} bytes (max ${maxBytes} bytes).`)
  }
}

function countByLabel(redactions: ReadonlyArray<{ label: string }>): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const r of redactions) {
    counts[r.label] = (counts[r.label] ?? 0) + 1
  }
  return counts
}

/**
 * Extracts readable text, section structure, metadata, and scanned-page
 * warnings from UTF-8 text, PDF, DOCX, or XLSX files completely locally.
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
      `${label} appears to be an unsupported binary file (${detected.mimeType}). Supported formats: UTF-8 text, PDF, DOCX, XLSX.`,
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

  return extractPdf(bytes, { pdfWorkerSrc: options.pdfWorkerSrc })
}

/**
 * Redacts PII inside a UTF-8 text, PDF, DOCX, or XLSX file locally, producing
 * clean output bytes with metadata scrubbed and optional post-redaction leak
 * verification.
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
      `${label} appears to be an unsupported binary file (${detected.mimeType}). Supported formats: UTF-8 text, PDF, DOCX, XLSX.`,
    )
  }

  const shouldVerify = options.verify !== false

  if (detected.format === "text") {
    const extractedText = decodeUtf8(bytes)
    const result = await redactFn(extractedText)
    const outBytes = encodeUtf8(result.text)
    const secrets = result.redactions.map((r) => r.value)
    const verification = shouldVerify
      ? await verifyRedactedFile(outBytes, "text", secrets)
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

  if (detected.format === "docx") {
    const doc = await redactDocx(bytes, redactFn)
    const secrets = [...doc.redactions.map((r) => r.value), ...doc.metadataValues]
    const verification = shouldVerify
      ? await verifyRedactedFile(doc.bytes, "docx", secrets)
      : { verified: true, leaks: [] }
    return {
      format: "docx",
      mimeType: detected.mimeType,
      bytes: doc.bytes,
      extractedText: doc.extractedText,
      redactedText: doc.redactedText,
      totalRedactions: doc.totalRedactions,
      counts: doc.counts,
      redactions: doc.redactions,
      map: doc.map,
      metadataCleared: doc.metadataCleared,
      warnings: doc.warnings,
      scannedPages: [],
      verified: verification.verified,
      verificationLeaks: verification.leaks,
    }
  }

  if (detected.format === "xlsx") {
    const sheet = await redactXlsx(bytes, redactFn)
    const secrets = [...sheet.redactions.map((r) => r.value), ...sheet.metadataValues]
    const verification = shouldVerify
      ? await verifyRedactedFile(sheet.bytes, "xlsx", secrets)
      : { verified: true, leaks: [] }
    return {
      format: "xlsx",
      mimeType: detected.mimeType,
      bytes: sheet.bytes,
      extractedText: sheet.extractedText,
      redactedText: sheet.redactedText,
      totalRedactions: sheet.totalRedactions,
      counts: sheet.counts,
      redactions: sheet.redactions,
      map: sheet.map,
      metadataCleared: sheet.metadataCleared,
      warnings: sheet.warnings,
      scannedPages: [],
      verified: verification.verified,
      verificationLeaks: verification.leaks,
    }
  }

  const pdf = await redactPdf(bytes, redactFn, {
    pdfStyle: options.pdfStyle,
    canvasProvider: options.canvasProvider,
    pdfWorkerSrc: options.pdfWorkerSrc,
    burnAllPdfPages: options.burnAllPdfPages,
  })
  const secrets = [...pdf.redactions.map((r) => r.value), ...pdf.metadataValues]
  const verification = shouldVerify
    ? await verifyRedactedFile(pdf.bytes, "pdf", secrets, {
        pdfWorkerSrc: options.pdfWorkerSrc,
      })
    : { verified: true, leaks: [] }

  return {
    format: "pdf",
    mimeType: detected.mimeType,
    bytes: pdf.bytes,
    extractedText: pdf.extractedText,
    redactedText: pdf.redactedText,
    totalRedactions: pdf.totalRedactions,
    counts: pdf.counts,
    redactions: pdf.redactions,
    map: pdf.map,
    metadataCleared: pdf.metadataCleared,
    warnings: pdf.warnings,
    scannedPages: pdf.scannedPages,
    redactedPages: pdf.redactedPages,
    totalPages: pdf.totalPages,
    verified: verification.verified,
    verificationLeaks: verification.leaks,
  }
}

/**
 * Restores Maskera placeholders (`[NAMN_1]`, etc.) inside a UTF-8 text, DOCX,
 * or XLSX file. PDFs are irreversibly burned and cannot be restored in place.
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

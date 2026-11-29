import type { Redaction, RedactResult } from "@maskera/core"

export type FileFormat = "text" | "pdf" | "docx" | "xlsx"

export type DetectedFileFormat = FileFormat | "binary"

export interface DetectedFile {
  format: DetectedFileFormat
  mimeType: string
  extension: string
}

/**
 * Any synchronous or asynchronous text redactor compatible with `@maskera/core`'s
 * `redact` and `maskera`'s `redactWithNer` (or a vault-backed session wrapper).
 */
export type TextRedactor = (text: string) => Promise<RedactResult> | RedactResult

/**
 * Restores Maskera placeholders (e.g. `[NAMN_1]`) back to original values.
 */
export type TextRestorer = (text: string) => Promise<string> | string

export interface ExtractedSection {
  id: string
  label: string
  text: string
  pageIndex?: number
  scanned?: boolean
}

export interface ExtractedFile {
  format: FileFormat
  mimeType: string
  text: string
  sections: ExtractedSection[]
  metadata: Record<string, string>
  warnings: string[]
  scannedPages: number[]
  totalPages?: number
}

export interface PdfRedactionStyle {
  /** Solid fill color for burned redaction boxes. Default `"#111111"`. */
  fillColor?: string
  /** Label color inside burned redaction boxes. Default `"#ffffff"`. */
  textColor?: string
  /** Draw the Maskera placeholder (e.g. `[NAMN_1]`) inside the box. Default `true`. */
  showLabels?: boolean
  /** Render scale for pages with redactions (1.0 = 72 DPI, 2.5 = 180 DPI). Default `2.5`. */
  scale?: number
}

export interface Canvas2DLike {
  width: number
  height: number
  getContext(contextId: "2d"): unknown
}

export interface PdfCanvasProvider {
  createCanvas(width: number, height: number): Canvas2DLike
  toPngBytes(canvas: Canvas2DLike): Promise<Uint8Array> | Uint8Array
}

export interface ExtractFileOptions {
  fileName?: string
  mimeType?: string
  maxBytes?: number
  pdfWorkerSrc?: string
}

export interface RedactFileOptions extends ExtractFileOptions {
  /** Styling and render scale for burned PDF redactions. */
  pdfStyle?: PdfRedactionStyle
  /** Optional custom canvas provider for PDF rendering. */
  canvasProvider?: PdfCanvasProvider
  /**
   * Re-parse the redacted output bytes and verify that no original PII values
   * remain in text, XML, or metadata. Default `true`.
   */
  verify?: boolean
  /**
   * Burn every page of a PDF (not just pages with detected PII). Default `false`
   * (pages without PII are copied cleanly with metadata stripped).
   */
  burnAllPdfPages?: boolean
}

export interface RestoreFileOptions {
  fileName?: string
  mimeType?: string
  maxBytes?: number
}

export interface RedactedFileResult {
  format: FileFormat
  mimeType: string
  bytes: Uint8Array
  extractedText: string
  redactedText: string
  totalRedactions: number
  counts: Record<string, number>
  redactions: Redaction[]
  map: Record<string, string>
  metadataCleared: string[]
  warnings: string[]
  scannedPages: number[]
  redactedPages?: number[]
  totalPages?: number
  verified: boolean
  verificationLeaks: string[]
}

export interface RestoredFileResult {
  format: "text" | "docx" | "xlsx"
  mimeType: string
  bytes: Uint8Array
  restoredCount: number
}

export interface FileVerificationResult {
  verified: boolean
  leaks: string[]
}

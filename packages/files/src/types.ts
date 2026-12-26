import type { Redaction, RedactResult } from "@maskera/core"

export type FileFormat = "text" | "pdf" | "docx" | "xlsx" | "image"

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

export interface OcrBbox {
  x0: number
  y0: number
  x1: number
  y1: number
}

export interface OcrWord {
  text: string
  bbox: OcrBbox
  lineIndex?: number
  confidence?: number
}

export interface OcrResult {
  text: string
  words: OcrWord[]
}

export interface OcrProvider {
  recognize(
    imagePngBytes: Uint8Array,
    info: { width: number; height: number; mimeType: string },
  ): Promise<OcrResult>
  terminate?: () => Promise<void> | void
}

/**
 * Normalized `[0, 1]` redaction rectangle drawn manually by a user on top of an
 * image preview (coordinates are relative to image width and height).
 */
export interface ManualRedactionBox {
  x: number
  y: number
  width: number
  height: number
  label?: string
}

/**
 * Normalized `[0, 1]` redaction box recorded in a redacted image result.
 */
export interface ImageRedactionBoxInfo {
  x: number
  y: number
  width: number
  height: number
  label: string
  replacement: string
  manual?: boolean
}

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
  ocrApplied?: boolean
  imageWidth?: number
  imageHeight?: number
  ocrWords?: OcrWord[]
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
  /** Image encoding for burned PDF pages. Default `"jpeg"` when supported by the canvas provider, else `"png"`. */
  imageFormat?: "jpeg" | "png"
  /** JPEG quality (0-1) when `imageFormat` is `"jpeg"`. Default `0.92`. */
  jpegQuality?: number
}

export interface ImageRedactionStyle {
  /** Solid fill color for burned redaction boxes. Default `"#111111"`. */
  fillColor?: string
  /** Label color inside burned redaction boxes. Default `"#ffffff"`. */
  textColor?: string
  /** Draw the Maskera placeholder (e.g. `[NAMN_1]`) inside the box. Default `true`. */
  showLabels?: boolean
}

export interface Canvas2DLike {
  width: number
  height: number
  getContext(contextId: "2d"): unknown
}

export interface PdfCanvasProvider {
  createCanvas(width: number, height: number): Canvas2DLike
  toPngBytes(canvas: Canvas2DLike): Promise<Uint8Array> | Uint8Array
  toJpegBytes?(canvas: Canvas2DLike, quality?: number): Promise<Uint8Array> | Uint8Array
}

export interface DecodedImageLike {
  width: number
  height: number
  drawTo(ctx: unknown, dx: number, dy: number, dw: number, dh: number): void
  close?: () => void
}

export interface ImageCanvasProvider extends PdfCanvasProvider {
  decodeImage?(bytes: Uint8Array, mimeType: string): Promise<DecodedImageLike>
}

export interface ExtractFileOptions {
  fileName?: string
  mimeType?: string
  maxBytes?: number
  pdfWorkerSrc?: string
  /** Optional local OCR provider for images and scanned PDF pages. */
  ocrProvider?: OcrProvider
  /** Optional custom canvas provider for image decoding or scanned PDF rendering. */
  canvasProvider?: ImageCanvasProvider
  /**
   * Run `ocrProvider` on scanned PDF pages that lack a text layer.
   * Defaults to `true` when `ocrProvider` is supplied.
   */
  ocrScannedPdfPages?: boolean
  /** Optional abort signal to cancel PDF/image inspection before allocation or rendering. */
  signal?: AbortSignal
  /** Only through `UnreportedScanOptions`, whose result has no scan fields. */
  leaveScannedPagesUnreported?: never
}

/**
 * Text lookup only. Skips the check for scanned PDF pages, which decodes every page image.
 * Reading, guarding and redacting must call without it.
 */
export interface UnreportedScanOptions
  extends Pick<
    ExtractFileOptions,
    "fileName" | "mimeType" | "maxBytes" | "pdfWorkerSrc" | "signal"
  > {
  leaveScannedPagesUnreported: true
  /**
   * Gets the numbers of the PDF pages that may be images whose text nobody has read. Includes
   * every page a full read without OCR reports in `scannedPages`, but also empty pages and pages with a few
   * words, since telling them apart takes the skipped check.
   */
  onPagesWithLittleText?: (pageNumbers: number[]) => void
}

/** Has no `scannedPages`, `sections` or `warnings`, so it cannot pass for a complete read. */
export type UnreportedScanText = Pick<ExtractedFile, "format" | "mimeType" | "text">

export interface RedactFileOptions extends ExtractFileOptions {
  /** Styling and render scale for burned PDF redactions. */
  pdfStyle?: PdfRedactionStyle
  /** Styling for burned image redactions. */
  imageStyle?: ImageRedactionStyle
  /** Additional user-drawn redaction boxes (normalized `[0, 1]` coordinates) for images. */
  manualRedactions?: readonly ManualRedactionBox[]
  /** Precomputed OCR result from `extractFileText` to avoid running OCR twice on the same image. */
  precomputedOcr?: {
    words: readonly OcrWord[]
    imageWidth: number
    imageHeight: number
  }
  /**
   * Search selected surfaces for known values. Default `true`.
   * This cannot certify a file for sharing.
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

/** Sensitive local working material, including original text, keys and potentially residual bytes. */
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
  ocrApplied?: boolean
  imageWidth?: number
  imageHeight?: number
  redactionBoxes?: ImageRedactionBoxInfo[]
  readonly verified: false
  readonly verification: FileVerification
  verificationLeaks: string[]
}

export interface RestoredFileResult {
  format: "text" | "docx" | "xlsx"
  mimeType: string
  bytes: Uint8Array
  restoredCount: number
}

export type FileVerification = Readonly<
  {
    checkedValues: number
    excludedValues: number
  } & (
    | { state: "unverified"; reason: "disabled" | "no-values" | "partial" | "known-values-only" }
    | { state: "failed"; reason: "residual" | "invalid-output" }
    | { state: "unsupported"; reason: "unknown-format" }
  )
>

export interface FileVerificationResult {
  readonly verified: false
  readonly verification: FileVerification
  leaks: string[]
}

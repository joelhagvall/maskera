import { unzipSync } from "fflate"
import { isBmp, isGif, isJpeg, isPng, isWebp } from "./image"
import type { DetectedFile, FileFormat } from "./types"

export const MAX_DEFAULT_FILE_BYTES = 25 * 1024 * 1024 // 25 MiB

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true })

const BINARY_CONTAINER_EXTENSIONS = new Set(
  ".pdf .docx .xlsx .pptx .doc .xls .ppt .odt .ods .zip .gz .tar .7z .rar .png .jpg .jpeg .gif .webp .heic .heif .avif .tiff .tif .bmp .ico".split(
    " ",
  ),
)

const BINARY_CONTAINER_MIME_RE =
  /^(?:image\/(?!svg)|application\/(?:pdf|zip|x-zip|gzip|octet-stream|vnd\.openxmlformats-))/i

const TEXT_MIME_BY_EXT: Record<string, string> = {
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".json": "application/json",
  ".jsonl": "application/x-ndjson",
  ".xml": "application/xml",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".html": "text/html",
  ".htm": "text/html",
}

const FORMAT_MIME: Record<Exclude<FileFormat, "text">, string> = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  image: "image/png",
}

const FORMAT_EXT: Record<Exclude<FileFormat, "text">, string> = {
  pdf: ".pdf",
  docx: ".docx",
  xlsx: ".xlsx",
  image: ".png",
}

export function extractExtension(fileName?: string): string {
  if (!fileName) return ""
  const base = fileName.split(/[\\/]/).pop() ?? ""
  const dot = base.lastIndexOf(".")
  if (dot <= 0) return ""
  return base.slice(dot).toLowerCase()
}

function hasPdfHeader(bytes: Uint8Array): boolean {
  // PDF spec allows `%PDF-` anywhere within the first 1024 bytes.
  const limit = Math.min(bytes.byteLength, 1024)
  for (let i = 0; i + 4 < limit; i++) {
    if (
      bytes[i] === 0x25 && // %
      bytes[i + 1] === 0x50 && // P
      bytes[i + 2] === 0x44 && // D
      bytes[i + 3] === 0x46 && // F
      bytes[i + 4] === 0x2d // -
    ) {
      return true
    }
  }
  return false
}

function hasZipHeader(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 4) return false
  return (
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    ((bytes[2] === 0x03 && bytes[3] === 0x04) ||
      (bytes[2] === 0x05 && bytes[3] === 0x06) ||
      (bytes[2] === 0x07 && bytes[3] === 0x08))
  )
}

function detectImageHeader(bytes: Uint8Array): { mimeType: string; extension: string } | null {
  if (isPng(bytes)) return { mimeType: "image/png", extension: ".png" }
  if (isJpeg(bytes)) return { mimeType: "image/jpeg", extension: ".jpg" }
  if (isWebp(bytes)) return { mimeType: "image/webp", extension: ".webp" }
  if (isGif(bytes)) return { mimeType: "image/gif", extension: ".gif" }
  if (isBmp(bytes)) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const declaredSize = view.getUint32(2, true)
    const pixelOffset = view.getUint32(10, true)
    const dibSize = view.getUint32(14, true)
    if (
      declaredSize >= 26 &&
      declaredSize <= bytes.byteLength + 1024 &&
      pixelOffset >= 26 &&
      pixelOffset <= bytes.byteLength &&
      dibSize >= 12 &&
      dibSize <= 256
    ) {
      return { mimeType: "image/bmp", extension: ".bmp" }
    }
  }
  return null
}

function detectOfficeZipFormat(bytes: Uint8Array): "docx" | "xlsx" | null {
  try {
    let isDocx = false
    let isXlsx = false
    let entriesSeen = 0
    unzipSync(bytes, {
      filter(file) {
        entriesSeen += 1
        if (entriesSeen > 2_000) return false
        const name = file.name.toLowerCase()
        if (name === "word/document.xml") isDocx = true
        if (name === "xl/workbook.xml") isXlsx = true
        // Skip decompressing entries; we only inspect archive filenames.
        return false
      },
    })
    if (isDocx) return "docx"
    if (isXlsx) return "xlsx"
    return null
  } catch {
    return null
  }
}

export function mimeTypeForFormat(format: FileFormat, fileName?: string): string {
  return format === "text"
    ? (TEXT_MIME_BY_EXT[extractExtension(fileName)] ?? "text/plain")
    : FORMAT_MIME[format]
}

export function extensionForFormat(format: FileFormat, fallbackExt = ""): string {
  return format === "text" ? fallbackExt || ".txt" : FORMAT_EXT[format]
}

export function isSupportedFileFormat(format: string): format is FileFormat {
  return format === "text" || format in FORMAT_MIME
}

/**
 * Detects file format from magic bytes first (never trusting filename alone),
 * falling back to strict UTF-8 text validation and returning decoded text for reuse.
 */
export function detectFileFormatWithText(
  bytes: Uint8Array,
  fileName?: string,
  mimeType?: string,
): { detected: DetectedFile; text?: string } {
  const ext = extractExtension(fileName)
  const normalizedMime = mimeType?.split(";")[0]?.trim().toLowerCase() ?? ""

  const bin = (
    fallbackMime = "application/octet-stream",
    fallbackExt = ext,
  ): { detected: DetectedFile } => ({
    detected: {
      format: "binary",
      mimeType: normalizedMime || fallbackMime,
      extension: fallbackExt,
    },
  })

  if (hasPdfHeader(bytes)) {
    return { detected: { format: "pdf", mimeType: "application/pdf", extension: ".pdf" } }
  }

  const image = detectImageHeader(bytes)
  if (image) {
    return { detected: { format: "image", mimeType: image.mimeType, extension: image.extension } }
  }

  if (hasZipHeader(bytes)) {
    const office = detectOfficeZipFormat(bytes)
    if (office) {
      return {
        detected: { format: office, mimeType: mimeTypeForFormat(office), extension: `.${office}` },
      }
    }
    return bin("application/zip", ext || ".zip")
  }

  // Never silently downgrade a corrupt or misnamed binary/container file into plain text.
  if (BINARY_CONTAINER_EXTENSIONS.has(ext) || BINARY_CONTAINER_MIME_RE.test(normalizedMime)) {
    return bin()
  }

  if (bytes.indexOf(0) !== -1) return bin()

  try {
    const text = UTF8_DECODER.decode(bytes)
    return {
      detected: {
        format: "text",
        mimeType:
          normalizedMime && (normalizedMime.startsWith("text/") || normalizedMime.includes("json"))
            ? normalizedMime
            : mimeTypeForFormat("text", fileName),
        extension: ext || ".txt",
      },
      text,
    }
  } catch {
    return bin()
  }
}

/**
 * Detects file format from magic bytes first (never trusting filename alone),
 * falling back to strict UTF-8 text validation.
 */
export function detectFileFormat(
  bytes: Uint8Array,
  fileName?: string,
  mimeType?: string,
): DetectedFile {
  return detectFileFormatWithText(bytes, fileName, mimeType).detected
}

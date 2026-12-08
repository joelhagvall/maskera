import { unzipSync } from "fflate"
import type { DetectedFile, FileFormat } from "./types"

export const MAX_DEFAULT_FILE_BYTES = 25 * 1024 * 1024 // 25 MiB

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true })

const BINARY_CONTAINER_EXTENSIONS = new Set(
  ".pdf .docx .xlsx .pptx .doc .xls .ppt .odt .ods .zip .gz .tar .7z .rar .png .jpg .jpeg .gif .webp .heic .heif .avif .tiff .tif .bmp .ico".split(
    " ",
  ),
)

const TEXT_MIME_BY_EXT: Record<string, string> = {
  ".txt": "text/plain",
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
  ".log": "text/plain",
  ".sql": "text/plain",
  ".ts": "text/plain",
  ".tsx": "text/plain",
  ".js": "text/plain",
  ".mjs": "text/plain",
  ".py": "text/plain",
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
  // PNG: 8-byte signature + at least an IHDR chunk header (24 bytes min)
  if (
    bytes.byteLength >= 24 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return { mimeType: "image/png", extension: ".png" }
  }

  // JPEG: SOI (FF D8) + marker prefix (FF) + at least 16 bytes
  if (bytes.byteLength >= 16 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mimeType: "image/jpeg", extension: ".jpg" }
  }

  // WebP: RIFF <size> WEBP (min 16 bytes)
  if (
    bytes.byteLength >= 16 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return { mimeType: "image/webp", extension: ".webp" }
  }

  // GIF87a / GIF89a (min 14 bytes: header + logical screen descriptor)
  if (
    bytes.byteLength >= 14 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return { mimeType: "image/gif", extension: ".gif" }
  }

  // BMP: "BM" + plausible file size & DIB header (>= 26 bytes)
  if (bytes.byteLength >= 26 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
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
  if (format === "pdf") return "application/pdf"
  if (format === "docx") {
    return "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  }
  if (format === "xlsx") {
    return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
  }
  if (format === "image") return "image/png"
  const ext = extractExtension(fileName)
  return TEXT_MIME_BY_EXT[ext] ?? "text/plain"
}

export function extensionForFormat(format: FileFormat, fallbackExt = ""): string {
  if (format === "pdf") return ".pdf"
  if (format === "docx") return ".docx"
  if (format === "xlsx") return ".xlsx"
  if (format === "image") return ".png"
  return fallbackExt || ".txt"
}

export function isSupportedFileFormat(format: string): format is FileFormat {
  return (
    format === "text" ||
    format === "pdf" ||
    format === "docx" ||
    format === "xlsx" ||
    format === "image"
  )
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
  const ext = extractExtension(fileName)
  const normalizedMime = mimeType?.split(";")[0]?.trim().toLowerCase() ?? ""

  const bin = (fallbackMime = "application/octet-stream", fallbackExt = ext): DetectedFile => ({
    format: "binary",
    mimeType: normalizedMime || fallbackMime,
    extension: fallbackExt,
  })

  if (hasPdfHeader(bytes)) {
    return { format: "pdf", mimeType: "application/pdf", extension: ".pdf" }
  }

  const image = detectImageHeader(bytes)
  if (image) {
    return { format: "image", mimeType: image.mimeType, extension: image.extension }
  }

  if (hasZipHeader(bytes)) {
    const office = detectOfficeZipFormat(bytes)
    if (office) {
      return { format: office, mimeType: mimeTypeForFormat(office), extension: `.${office}` }
    }
    return bin("application/zip", ext || ".zip")
  }

  // Never silently downgrade a corrupt or misnamed binary/container file into plain text.
  if (BINARY_CONTAINER_EXTENSIONS.has(ext)) return bin()

  for (let i = 0; i < bytes.byteLength; i++) {
    if (bytes[i] === 0) return bin()
  }

  try {
    UTF8_DECODER.decode(bytes)
    return {
      format: "text",
      mimeType:
        normalizedMime && (normalizedMime.startsWith("text/") || normalizedMime.includes("json"))
          ? normalizedMime
          : mimeTypeForFormat("text", fileName),
      extension: ext || ".txt",
    }
  } catch {
    return bin()
  }
}

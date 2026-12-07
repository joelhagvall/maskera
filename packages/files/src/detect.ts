import { unzipSync } from "fflate"
import type { DetectedFile, FileFormat } from "./types"

export const MAX_DEFAULT_FILE_BYTES = 25 * 1024 * 1024 // 25 MiB

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true })

const BINARY_CONTAINER_EXTENSIONS = new Set([
  ".pdf",
  ".docx",
  ".xlsx",
  ".pptx",
  ".doc",
  ".xls",
  ".ppt",
  ".odt",
  ".ods",
  ".zip",
  ".gz",
  ".tar",
  ".7z",
  ".rar",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".heic",
  ".tiff",
  ".bmp",
  ".ico",
])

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
  const ext = extractExtension(fileName)
  return TEXT_MIME_BY_EXT[ext] ?? "text/plain"
}

export function extensionForFormat(format: FileFormat, fallbackExt = ""): string {
  if (format === "pdf") return ".pdf"
  if (format === "docx") return ".docx"
  if (format === "xlsx") return ".xlsx"
  return fallbackExt || ".txt"
}

export function isSupportedFileFormat(format: string): format is FileFormat {
  return format === "text" || format === "pdf" || format === "docx" || format === "xlsx"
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

  if (hasPdfHeader(bytes)) {
    return { format: "pdf", mimeType: "application/pdf", extension: ".pdf" }
  }

  if (hasZipHeader(bytes)) {
    const office = detectOfficeZipFormat(bytes)
    if (office === "docx") {
      return {
        format: "docx",
        mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        extension: ".docx",
      }
    }
    if (office === "xlsx") {
      return {
        format: "xlsx",
        mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        extension: ".xlsx",
      }
    }
    return {
      format: "binary",
      mimeType: normalizedMime || "application/zip",
      extension: ext || ".zip",
    }
  }

  // Never silently downgrade a corrupt or misnamed binary/container file
  // (e.g. an HTML error page saved as .pdf or plain text renamed to .docx)
  // into plain text when its magic header failed to match above.
  if (BINARY_CONTAINER_EXTENSIONS.has(ext)) {
    return {
      format: "binary",
      mimeType: normalizedMime || "application/octet-stream",
      extension: ext,
    }
  }

  // Reject files containing NUL bytes as binary before attempting UTF-8 decode.
  for (let i = 0; i < bytes.byteLength; i++) {
    if (bytes[i] === 0) {
      return {
        format: "binary",
        mimeType: normalizedMime || "application/octet-stream",
        extension: ext,
      }
    }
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
    return {
      format: "binary",
      mimeType: normalizedMime || "application/octet-stream",
      extension: ext,
    }
  }
}

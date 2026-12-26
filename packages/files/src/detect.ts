import { isBmp, isGif, isJpeg, isPng, isWebp } from "./image"
import { inspectArchive, type OfficeArchive } from "./officeArchive"
import type { DetectedFile, FileFormat } from "./types"

export const MAX_DEFAULT_FILE_BYTES = 25 * 1024 * 1024 // 25 MiB

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true })

const BINARY_CONTAINER_EXTENSIONS = new Set(
  (
    ".pdf .xps .oxps .fdf .xfdf .epub .rtf .rtfd .mht .mhtml .eml .msg .emlx .oft " +
    ".doc .docx .docm .dot .dotx .dotm .xls .xlsb .xlsx .xlsm .xlt .xltm .xltx .xlam " +
    ".ppt .pptm .pptx .potm .potx .pps .ppsm .ppsx .sldx .sldm .pages .numbers .key " +
    ".odt .odg .odp .ods .ott .ots .fodt .fods .fodp .fodg .zip .gz .tar .7z .rar " +
    ".svg .svgz .png .jpg .jpeg .gif .webp .heic .heif .avif .tiff .tif .bmp .ico"
  ).split(" "),
)

function isDocumentMediaType(value: string) {
  return /^(?:(?:image|audio|video|message|multipart)\/|text\/(?:rtf|richtext)|application\/(?:pdf|x-pdf|zip|x-zip|gzip|rtf|octet-stream|msword|postscript|epub|vnd\.(?:ms-|openxmlformats-|oasis\.|apple\.)))/iu.test(
    value.trim(),
  )
}

function isDocumentName(name: string) {
  if (name.length > 4096) return true
  const value = name.normalize("NFKC").replace(/\p{Cf}/gu, "")
  let end = value.length
  while (end > 0 && (value[end - 1] === "." || value[end - 1] === " ")) end--
  const base = value.slice(Math.max(value.lastIndexOf("/"), value.lastIndexOf("\\")) + 1, end)
  if (/\.unverified(?:[ -]?(?:\(\d+\)|\d+))?\.txt$/iu.test(base)) return true
  const dot = base.lastIndexOf(".")
  return dot >= 0 && BINARY_CONTAINER_EXTENSIONS.has(base.slice(dot).toLowerCase())
}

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

export const FORMAT_MIME: Record<Exclude<FileFormat, "text">, string> = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  image: "image/png",
}

function extractExtension(fileName?: string): string {
  if (!fileName) return ""
  const base = fileName.slice(Math.max(fileName.lastIndexOf("/"), fileName.lastIndexOf("\\")) + 1)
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

export function mimeTypeForFormat(format: FileFormat, fileName?: string): string {
  return format === "text"
    ? (TEXT_MIME_BY_EXT[extractExtension(fileName)] ?? "text/plain")
    : FORMAT_MIME[format]
}

/**
 * Detects file format from magic bytes first (never trusting filename alone),
 * falling back to strict UTF-8 text validation and returning decoded text or a
 * pre-validated OfficeArchive handle for reuse without double-parsing.
 */
export function inspectFileInput(
  bytes: Uint8Array,
  fileName?: string,
  mimeType?: string,
): { detected: DetectedFile; text?: string; office?: OfficeArchive; rejection?: Error } {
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
    try {
      const office = inspectArchive(bytes)
      const format = office.format
      if (format) {
        return {
          detected: { format, mimeType: mimeTypeForFormat(format), extension: `.${format}` },
          office,
        }
      }
    } catch (error) {
      // Public sniffing still returns "binary". The strict file APIs retain the
      // actual refusal without parsing the archive a second time.
      return {
        ...bin("application/zip", ext || ".zip"),
        rejection: error instanceof Error ? error : new Error("Invalid ZIP record."),
      }
    }
    return bin("application/zip", ext || ".zip")
  }

  // Never silently downgrade a corrupt or misnamed binary/container file into plain text.
  if (isDocumentName(fileName ?? "") || isDocumentMediaType(normalizedMime)) {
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
 * Return text for reuse by plain-text callers. The private archive reader
 * belongs to the one extraction, never to the public format result.
 */
export function detectFileFormatWithText(
  bytes: Uint8Array,
  fileName?: string,
  mimeType?: string,
): { detected: DetectedFile; text?: string } {
  const { detected, text } = inspectFileInput(bytes, fileName, mimeType)
  return text === undefined ? { detected } : { detected, text }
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
  return inspectFileInput(bytes, fileName, mimeType).detected
}

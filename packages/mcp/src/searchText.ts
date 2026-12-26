import { open, readFile } from "node:fs/promises"
import { basename, extname } from "node:path"

export const MAX_FILE_BYTES = 2 * 1024 * 1024 // 2 MiB plain-text ceiling
export const MAX_DOCUMENT_BYTES = 25 * 1024 * 1024 // 25 MiB PDF / DOCX / XLSX ceiling
const PEEK_BYTES = 1024
const SMALL_FILE_BYTES = 65_536
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true })
const PDF_HEADER = [0x25, 0x50, 0x44, 0x46, 0x2d]
const DOCUMENT_EXTENSIONS = new Set([".pdf", ".docx", ".xlsx"])

export const UNSEARCHED_REASONS = [
  "too_large",
  "password_protected",
  "not_utf8",
  "unreadable",
] as const
export type UnsearchedReason = (typeof UNSEARCHED_REASONS)[number]

/** `null`: not a file the search covers, such as a photo or a program. */
export type SearchText =
  | { text: string; pagesWithLittleText: number }
  | { unsearched: UnsearchedReason }
  | null

type FilesPackage = typeof import("@maskera/files")

function startsWith(bytes: Uint8Array, magic: readonly number[]): boolean {
  return magic.every((byte, i) => bytes[i] === byte)
}

/** What the first bytes say, since reading a large file only to skip it is slow. */
function sniff(
  head: Uint8Array,
  path: string,
): "document" | "locked" | "utf16" | "text" | "unclear" | null {
  const named = DOCUMENT_EXTENSIONS.has(extname(path).toLowerCase())
  // Office stores a DOCX or XLSX that has a password in an OLE container instead of a ZIP.
  if (named && startsWith(head, [0xd0, 0xcf, 0x11, 0xe0])) return "locked"
  if (named || startsWith(head, PDF_HEADER)) return "document"
  if (startsWith(head, [0xff, 0xfe]) || startsWith(head, [0xfe, 0xff])) return "utf16"
  // Text in any 8-bit encoding has no control characters but tab, line breaks and escape.
  // Checked before the next line, since source code can mention a PDF header.
  if (head.every((byte) => byte >= 32 || (byte >= 9 && byte <= 13) || byte === 27)) return "text"
  // Readers accept a PDF header anywhere in the first 1024 bytes.
  if (Buffer.from(head).includes("%PDF-")) return "document"
  return head.includes(0) ? null : "unclear"
}

async function readHead(path: string): Promise<Uint8Array> {
  const file = await open(path, "r")
  try {
    const { buffer, bytesRead } = await file.read(new Uint8Array(PEEK_BYTES), 0, PEEK_BYTES, 0)
    return buffer.subarray(0, bytesRead)
  } finally {
    await file.close()
  }
}

/** Reads the text of one file for a search, or says why a file that may hold text has none. */
export async function readSearchText(
  path: string,
  size: number,
  loadFilesPkg: () => Promise<FilesPackage>,
): Promise<SearchText> {
  // Word and Excel leave a small file like this next to a document that is open.
  if (basename(path).startsWith("~$")) return null
  try {
    const kind = sniff(await readHead(path), path)
    if (kind === "locked") return { unsearched: "password_protected" }
    if (kind === "utf16") return { unsearched: "not_utf8" }
    if (kind === "text" && size > MAX_FILE_BYTES) return { unsearched: "too_large" }
    if (kind === "document" && size > MAX_DOCUMENT_BYTES) return { unsearched: "too_large" }
    // A DOCX or XLSX under another name is found by its contents, but only when it is small.
    if (kind === null && size > SMALL_FILE_BYTES) return null
    if (kind === "unclear" && size > MAX_FILE_BYTES) return null

    const buffer = await readFile(path)
    if (buffer.byteLength === 0) return { text: "", pagesWithLittleText: 0 }
    const bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
    if (kind === "text" || kind === "unclear") {
      if (buffer.includes(0)) return null
      try {
        return { text: UTF8_DECODER.decode(bytes), pagesWithLittleText: 0 }
      } catch {
        return kind === "text" ? { unsearched: "not_utf8" } : null
      }
    }
    const { detectFileFormat, extractFileText } = await loadFilesPkg()
    const { format } = detectFileFormat(bytes, path)
    if (format !== "pdf" && format !== "docx" && format !== "xlsx") {
      return kind === "document" ? { unsearched: "unreadable" } : null
    }
    let pagesWithLittleText = 0
    const { text } = await extractFileText(bytes, {
      fileName: path,
      maxBytes: MAX_DOCUMENT_BYTES,
      leaveScannedPagesUnreported: true,
      onPagesWithLittleText: (pages) => {
        pagesWithLittleText = pages.length
      },
    })
    return { text, pagesWithLittleText }
  } catch (error) {
    const locked = error instanceof Error && error.name === "PasswordException"
    return { unsearched: locked ? "password_protected" : "unreadable" }
  }
}

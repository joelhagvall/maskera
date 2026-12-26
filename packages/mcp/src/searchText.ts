import { open, readFile } from "node:fs/promises"
import { basename, extname } from "node:path"
import { setImmediate } from "node:timers/promises"

export const MAX_FILE_BYTES = 2 * 1024 * 1024 // 2 MiB plain-text ceiling
export const MAX_DOCUMENT_BYTES = 25 * 1024 * 1024 // 25 MiB PDF / DOCX / XLSX ceiling
const PEEK_BYTES = 1024
const SMALL_FILE_BYTES = 65_536
const DOCUMENT_EXTENSIONS = new Set([".pdf", ".docx", ".xlsx"])

export const UNSEARCHED_REASONS = [
  "too_large",
  "password_protected",
  "not_utf8",
  "unreadable",
] as const
export type UnsearchedReason = (typeof UNSEARCHED_REASONS)[number]

/**
 * `text` and `unsearched` can both be set: a damaged PDF may still hold readable characters.
 * `null`: not a file the search covers, such as a photo or a program.
 */
export type SearchText = {
  text?: string
  pagesWithLittleText?: number
  unsearched?: UnsearchedReason
} | null

type FilesPackage = typeof import("@maskera/files")
type Kind = "document" | "archive" | "ole" | "utf16" | "text" | "unclear" | null

export function isDocumentPath(path: string): boolean {
  return DOCUMENT_EXTENSIONS.has(extname(path).toLowerCase())
}

function startsWith(bytes: Uint8Array, magic: readonly number[]): boolean {
  return magic.every((byte, i) => bytes[i] === byte)
}

/** Text in any 8-bit encoding has no control characters but tab, line breaks, Ctrl-Z and escape. */
function looksLikeText(head: Uint8Array): boolean {
  return head.every((b) => b >= 32 || (b >= 9 && b <= 13) || b === 26 || b === 27)
}

function isUtf16(head: Uint8Array): boolean {
  return startsWith(head, [0xff, 0xfe]) || startsWith(head, [0xfe, 0xff])
}

/** What the first bytes say, since reading a large file only to skip it is slow. */
function sniff(head: Uint8Array, path: string): Kind {
  // macOS keeps attributes in `._name.docx` files like this on USB drives and file shares.
  if (startsWith(head, [0x00, 0x05, 0x16, 0x07])) return null
  const named = isDocumentPath(path)
  const isText = looksLikeText(head)
  const latin = Buffer.from(head).toString("latin1")
  // Readers accept a PDF header anywhere in the first 1024 bytes, but source code can mention one.
  if (latin.includes("%PDF-") && (named || !isText || isUtf16(head) || latin.startsWith("%PDF-")))
    return "document"
  if (named) return startsWith(head, [0xd0, 0xcf, 0x11, 0xe0]) ? "ole" : "document"
  if (isUtf16(head)) return "utf16"
  if (isText) return "text"
  if (startsWith(head, [0x50, 0x4b]) && /\[Content_Types\]\.xml|_rels\/|word\/|xl\//.test(latin)) {
    return "archive"
  }
  return head.includes(0) ? null : "unclear"
}

/** Text before and after a PDF in the same file, which PDF readers ignore. */
function textAroundPdf(plain: string): { before: string; after: string } {
  const end = plain.lastIndexOf("%%EOF")
  return {
    before: plain.slice(0, Math.max(0, plain.indexOf("%PDF-"))),
    after: end < 0 ? "" : plain.slice(end + 5),
  }
}

function decodeUtf8(bytes: Uint8Array): string | undefined {
  if (bytes.includes(0)) return undefined
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  } catch {
    return undefined
  }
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

let lastOfficeRead: Promise<unknown> = Promise.resolve()

/** Office files are unpacked without a pause, so several in a row would freeze the server. */
function oneAtATime<T>(read: () => Promise<T>): Promise<T> {
  const turn = lastOfficeRead.then(() => setImmediate()).then(read)
  lastOfficeRead = turn.catch(() => {})
  return turn
}

/** `undefined`: the contents are not a PDF, DOCX or XLSX. */
async function readDocument(
  bytes: Uint8Array,
  path: string,
  { detectFileFormat, extractFileText }: FilesPackage,
): Promise<SearchText | undefined> {
  const { format } = detectFileFormat(bytes, path)
  if (format !== "pdf" && format !== "docx" && format !== "xlsx") return undefined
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
}

/** Reads the text of one file for a search, or says why a file that may hold text has none. */
export async function readSearchText(
  path: string,
  size: number,
  loadFilesPkg: () => Promise<FilesPackage>,
): Promise<SearchText> {
  let plain: string | undefined
  try {
    const head = await readHead(path)
    const kind = sniff(head, path)
    if (kind === "utf16") return { unsearched: "not_utf8" }
    if (kind === "text" && size > MAX_FILE_BYTES) return { unsearched: "too_large" }
    if (kind === "unclear" && size > MAX_FILE_BYTES) {
      // Binary data is not valid UTF-8 for this long. The peek may cut the last character.
      const isText = [0, 1, 2, 3].some((cut) => decodeUtf8(head.subarray(0, PEEK_BYTES - cut)))
      return isText ? { unsearched: "too_large" } : null
    }
    if (size > MAX_DOCUMENT_BYTES) {
      return kind === "document" || kind === "ole" ? { unsearched: "too_large" } : null
    }
    if (kind === null && size > SMALL_FILE_BYTES) return null

    const buffer = await readFile(path)
    const bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
    if (kind === "ole") {
      // Office stores a DOCX or XLSX that has a password under this name in an OLE container.
      const locked = buffer.includes(Buffer.from("EncryptedPackage", "utf16le"))
      return { unsearched: locked ? "password_protected" : "unreadable" }
    }
    if (size <= MAX_FILE_BYTES) plain = decodeUtf8(bytes)
    if (plain !== undefined && (kind === "text" || kind === "unclear")) return { text: plain }
    // Bytes that look like text up to the first 1024 can still be a PDF further on.
    if (kind === "text" && !bytes.includes(0)) return { unsearched: "not_utf8" }

    const filesPkg = await loadFilesPkg()
    const read = () => readDocument(bytes, path, filesPkg)
    const document = await (startsWith(bytes, [0x50, 0x4b]) ? oneAtATime(read) : read())
    if (document?.text !== undefined && plain !== undefined) {
      const { before, after } = textAroundPdf(plain)
      return { ...document, text: [before, document.text, after].filter(Boolean).join("\n") }
    }
    if (document) return document
    // A CSV that someone named .xlsx is still text.
    if (plain !== undefined) return { text: plain }
    if (kind !== "document") return null
    // Office leaves a small `~$name.docx` next to a document that is open.
    if (basename(path).startsWith("~$") && size < PEEK_BYTES) return null
    if (looksLikeText(head) && size > MAX_FILE_BYTES) return { unsearched: "too_large" }
    return { unsearched: looksLikeText(head) || isUtf16(head) ? "not_utf8" : "unreadable" }
  } catch (error) {
    // A note that only mentions a PDF header is text, and all of it was read.
    if (plain !== undefined && !/\d obj\b|%%EOF/.test(plain)) return { text: plain }
    const locked = error instanceof Error && error.name === "PasswordException"
    return { text: plain, unsearched: locked ? "password_protected" : "unreadable" }
  }
}

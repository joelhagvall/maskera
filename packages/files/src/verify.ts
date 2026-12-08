import { extractImageMetadata } from "./image"
import { extractPdf } from "./pdf"
import type { FileFormat, FileVerificationResult } from "./types"
import { decodeUtf8, unescapeXml, unzipSafely } from "./xml"

function normalizeForLeakCheck(value: string): string {
  return value.replace(/\s+/g, " ").trim().toLowerCase()
}

function collectNonTrivialSecrets(secrets: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of secrets) {
    const norm = normalizeForLeakCheck(raw)
    // Skip very short tokens (< 3 chars) to avoid false matches against XML tags or common words.
    if (norm.length < 3 || seen.has(norm)) continue
    seen.add(norm)
    out.push(raw.trim())
  }
  return out
}

function hasValidPngSignature(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 24 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  )
}

/**
 * Re-parses redacted output bytes and verifies that none of the original
 * redacted PII values survive in extracted text, annotations, XML parts,
 * or document/image metadata.
 */
export async function verifyRedactedFile(
  bytes: Uint8Array,
  format: FileFormat,
  originalSecrets: readonly string[],
  options?: { pdfWorkerSrc?: string },
): Promise<FileVerificationResult> {
  if (format === "image") {
    if (!hasValidPngSignature(bytes)) {
      return { verified: false, leaks: ["invalid-png-output"] }
    }
    const meta = extractImageMetadata(bytes)
    const metaKeys = Object.keys(meta)
    if (metaKeys.length > 0) {
      return { verified: false, leaks: metaKeys }
    }
  }

  const candidates = collectNonTrivialSecrets(originalSecrets)
  if (candidates.length === 0) {
    return { verified: true, leaks: [] }
  }

  let haystack = ""

  if (format === "text") {
    haystack = normalizeForLeakCheck(decodeUtf8(bytes))
  } else if (format === "docx" || format === "xlsx") {
    const archive = unzipSafely(bytes)
    const parts: string[] = []
    for (const [name, data] of Object.entries(archive)) {
      if (!/\.(?:xml|rels)$/i.test(name)) continue
      const xml = decodeUtf8(data)
      parts.push(unescapeXml(xml))
      // Also strip XML tags so text split across runs is checked together.
      parts.push(unescapeXml(xml.replace(/<[^>]+>/g, "")))
    }
    haystack = normalizeForLeakCheck(parts.join("\n"))
  } else if (format === "pdf") {
    const extracted = await extractPdf(bytes, { pdfWorkerSrc: options?.pdfWorkerSrc })
    const metaValues = Object.values(extracted.metadata).join("\n")
    // Also check raw uncompressed PDF bytes in Latin-1 AND UTF-16BE (both byte
    // alignments) so Swedish/Unicode UTF-16BE metadata or annotation strings
    // cannot evade leak detection.
    const rawLatin = new TextDecoder("latin1").decode(bytes)
    const utf16Decoder = new TextDecoder("utf-16be", { fatal: false })
    const evenLen = bytes.byteLength - (bytes.byteLength % 2)
    const rawUtf16Even = evenLen > 0 ? utf16Decoder.decode(bytes.subarray(0, evenLen)) : ""
    const oddLen = bytes.byteLength > 1 ? bytes.byteLength - 1 - ((bytes.byteLength - 1) % 2) : 0
    const rawUtf16Odd = oddLen > 0 ? utf16Decoder.decode(bytes.subarray(1, 1 + oddLen)) : ""
    haystack = normalizeForLeakCheck(
      `${extracted.text}\n${metaValues}\n${rawLatin}\n${rawUtf16Even}\n${rawUtf16Odd}`,
    )
  } else if (format === "image") {
    const rawLatin = new TextDecoder("latin1").decode(bytes)
    const utf16Decoder = new TextDecoder("utf-16be", { fatal: false })
    const evenLen = bytes.byteLength - (bytes.byteLength % 2)
    const rawUtf16Even = evenLen > 0 ? utf16Decoder.decode(bytes.subarray(0, evenLen)) : ""
    const oddLen = bytes.byteLength > 1 ? bytes.byteLength - 1 - ((bytes.byteLength - 1) % 2) : 0
    const rawUtf16Odd = oddLen > 0 ? utf16Decoder.decode(bytes.subarray(1, 1 + oddLen)) : ""
    haystack = normalizeForLeakCheck(`${rawLatin}\n${rawUtf16Even}\n${rawUtf16Odd}`)
  }

  const leaks: string[] = []
  for (const secret of candidates) {
    if (haystack.includes(normalizeForLeakCheck(secret))) {
      leaks.push(secret)
    }
  }

  return {
    verified: leaks.length === 0,
    leaks,
  }
}

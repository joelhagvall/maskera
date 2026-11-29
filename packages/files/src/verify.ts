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

/**
 * Re-parses redacted output bytes and verifies that none of the original
 * redacted PII values survive in extracted text, annotations, XML parts,
 * or document metadata.
 */
export async function verifyRedactedFile(
  bytes: Uint8Array,
  format: FileFormat,
  originalSecrets: readonly string[],
  options?: { pdfWorkerSrc?: string },
): Promise<FileVerificationResult> {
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
    // Also check raw uncompressed ASCII portions of the PDF for leftover metadata strings.
    const rawLatin = new TextDecoder("latin1").decode(bytes)
    haystack = normalizeForLeakCheck(`${extracted.text}\n${metaValues}\n${rawLatin}`)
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

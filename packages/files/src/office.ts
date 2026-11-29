import type { Redaction } from "@maskera/core"
import type { ExtractedFile, ExtractedSection, TextRedactor, TextRestorer } from "./types"
import {
  applyXmlContainerReplacements,
  decodeUtf8,
  encodeUtf8,
  escapeXml,
  extractXmlTextContainers,
  scrubXmlMetadata,
  type TextReplacementSpan,
  unescapeXml,
  unzipSafely,
  type XmlTextContainer,
  zipFiles,
} from "./xml"

const CORE_META_TAGS = [
  "dc:creator",
  "cp:lastModifiedBy",
  "dc:title",
  "dc:subject",
  "dc:description",
  "cp:keywords",
] as const

const APP_META_TAGS = ["Company", "Manager"] as const

const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"

const DOCX_TEXT_PART_RE =
  /^word\/(?:document|header\d+|footer\d+|footnotes|endnotes|comments)\.xml$/i
const XLSX_SHEET_PART_RE = /^xl\/worksheets\/sheet\d+\.xml$/i
const XLSX_COMMENT_PART_RE = /^xl\/comments\d*\.xml$/i

interface PartRecord {
  partPath: string
  xml: string
  containers: XmlTextContainer[]
  containerOffsets: Array<{ start: number; end: number }>
}

interface PlaceholderMatch {
  start: number
  end: number
  token: string
}

const PLACEHOLDER_RE = /\[[A-Z0-9_]+_\d+\]/g

function countRedactionsByLabel(redactions: readonly Redaction[]): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const r of redactions) {
    counts[r.label] = (counts[r.label] ?? 0) + 1
  }
  return counts
}

function scrubDocxReviewAuthors(xml: string): { xml: string; stripped: string[] } {
  const stripped: string[] = []
  const next = xml.replace(
    /(<w:(?:comment|ins|del|moveFrom|moveTo)\b[^>]*?\bw:author=")([^"]*)(")/g,
    (_m, open: string, val: string, close: string) => {
      const cleaned = unescapeXml(val).trim()
      if (cleaned) stripped.push(cleaned)
      return `${open}${close}`
    },
  )
  return { xml: next, stripped }
}

function scrubXlsxCommentAuthors(xml: string): { xml: string; stripped: string[] } {
  const stripped: string[] = []
  const next = xml.replace(
    /(<author(?:\s[^>]*)?>)([\s\S]*?)(<\/author>)/g,
    (_m, open: string, inner: string, close: string) => {
      const cleaned = unescapeXml(inner).trim()
      if (cleaned) stripped.push(cleaned)
      return `${open}${close}`
    },
  )
  return { xml: next, stripped }
}

function listDocxTextParts(entryNames: readonly string[]): string[] {
  return entryNames
    .filter((name) => DOCX_TEXT_PART_RE.test(name))
    .sort((a, b) => {
      if (a.toLowerCase() === "word/document.xml") return -1
      if (b.toLowerCase() === "word/document.xml") return 1
      return a.localeCompare(b)
    })
}

function listXlsxParts(entryNames: readonly string[]): {
  sharedStrings: string | undefined
  sheets: string[]
  comments: string[]
} {
  const sharedStrings = entryNames.find((n) => n.toLowerCase() === "xl/sharedstrings.xml")
  const sheets = entryNames
    .filter((n) => XLSX_SHEET_PART_RE.test(n))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
  const comments = entryNames
    .filter((n) => XLSX_COMMENT_PART_RE.test(n))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
  return { sharedStrings, sheets, comments }
}

function extractOfficeMetadata(archive: Record<string, Uint8Array>): {
  metadata: Record<string, string>
  cleared: string[]
  updatedArchive: Record<string, Uint8Array>
} {
  const metadata: Record<string, string> = {}
  const cleared: string[] = []
  const updatedArchive: Record<string, Uint8Array> = { ...archive }

  const coreKey = Object.keys(archive).find((k) => k.toLowerCase() === "docprops/core.xml")
  if (coreKey && archive[coreKey]) {
    const res = scrubXmlMetadata(decodeUtf8(archive[coreKey]), CORE_META_TAGS)
    Object.assign(metadata, res.found)
    cleared.push(...res.cleared)
    updatedArchive[coreKey] = encodeUtf8(res.xml)
  }

  const appKey = Object.keys(archive).find((k) => k.toLowerCase() === "docprops/app.xml")
  if (appKey && archive[appKey]) {
    const res = scrubXmlMetadata(decodeUtf8(archive[appKey]), APP_META_TAGS)
    Object.assign(metadata, res.found)
    cleared.push(...res.cleared)
    updatedArchive[appKey] = encodeUtf8(res.xml)
  }

  return { metadata, cleared, updatedArchive }
}

function mapRedactionsToPartContainers(
  parts: readonly PartRecord[],
  redactions: readonly Redaction[],
): Map<string, Map<number, TextReplacementSpan[]>> {
  const byPart = new Map<string, Map<number, TextReplacementSpan[]>>()

  for (const r of redactions) {
    for (const part of parts) {
      let partMap = byPart.get(part.partPath)
      for (let i = 0; i < part.containerOffsets.length; i++) {
        const range = part.containerOffsets[i]
        if (!range) continue
        if (r.end <= range.start || r.start >= range.end) continue

        const localStart = Math.max(0, r.start - range.start)
        const localEnd = Math.min(range.end - range.start, r.end - range.start)
        if (localEnd <= localStart) continue

        if (!partMap) {
          partMap = new Map()
          byPart.set(part.partPath, partMap)
        }
        const list = partMap.get(i) ?? []
        list.push({ start: localStart, end: localEnd, replacement: r.replacement })
        partMap.set(i, list)
      }
    }
  }

  return byPart
}

function collectPlaceholderMatches(text: string): PlaceholderMatch[] {
  const matches: PlaceholderMatch[] = []
  PLACEHOLDER_RE.lastIndex = 0
  let m: RegExpExecArray | null = PLACEHOLDER_RE.exec(text)
  while (m !== null) {
    matches.push({ start: m.index, end: m.index + m[0].length, token: m[0] })
    m = PLACEHOLDER_RE.exec(text)
  }
  return matches
}

export function extractDocx(bytes: Uint8Array): ExtractedFile {
  const archive = unzipSafely(bytes)
  const parts = listDocxTextParts(Object.keys(archive))
  const sections: ExtractedSection[] = []

  for (const partPath of parts) {
    const raw = archive[partPath]
    if (!raw) continue
    const xml = decodeUtf8(raw)
    const containers = extractXmlTextContainers(xml, "w:p", ["w:t", "w:delText"], {
      separatorTags: { "w:tab": "\t", "w:br": "\n", "w:cr": "\n" },
    })
    const partText = containers
      .map((c) => c.text)
      .filter((t) => t.length > 0)
      .join("\n\n")
    if (partText.length > 0) {
      sections.push({
        id: partPath,
        label: partPath.replace(/^word\//i, "").replace(/\.xml$/i, ""),
        text: partText,
      })
    }
  }

  const { metadata } = extractOfficeMetadata(archive)
  const fullText = sections.map((s) => s.text).join("\n\n")

  return {
    format: "docx",
    mimeType: DOCX_MIME,
    text: fullText,
    sections,
    metadata,
    warnings: [],
    scannedPages: [],
  }
}

export async function redactDocx(
  bytes: Uint8Array,
  redactFn: TextRedactor,
): Promise<{
  bytes: Uint8Array
  extractedText: string
  redactedText: string
  totalRedactions: number
  counts: Record<string, number>
  redactions: Redaction[]
  map: Record<string, string>
  metadataCleared: string[]
  metadataValues: string[]
  warnings: string[]
}> {
  const archive = unzipSafely(bytes)
  const { metadata, cleared: metadataCleared, updatedArchive } = extractOfficeMetadata(archive)
  const metadataValues = Object.values(metadata)
  const partPaths = listDocxTextParts(Object.keys(updatedArchive))

  const parts: PartRecord[] = []
  const textChunks: string[] = []
  let cursor = 0

  for (const partPath of partPaths) {
    const raw = updatedArchive[partPath]
    if (!raw) continue
    const rawXml = decodeUtf8(raw)
    const { xml, stripped } = scrubDocxReviewAuthors(rawXml)
    if (stripped.length > 0) {
      metadataCleared.push(`${partPath}:w:author`)
      metadataValues.push(...stripped)
    }

    const containers = extractXmlTextContainers(xml, "w:p", ["w:t", "w:delText"], {
      separatorTags: { "w:tab": "\t", "w:br": "\n", "w:cr": "\n" },
    })
    const containerOffsets: Array<{ start: number; end: number }> = []
    for (const container of containers) {
      if (container.text.length === 0) {
        containerOffsets.push({ start: cursor, end: cursor })
        continue
      }
      if (textChunks.length > 0) {
        textChunks.push("\n\n")
        cursor += 2
      }
      const start = cursor
      textChunks.push(container.text)
      cursor += container.text.length
      containerOffsets.push({ start, end: cursor })
    }
    parts.push({ partPath, xml, containers, containerOffsets })
  }

  const combinedText = textChunks.join("")
  const result = await redactFn(combinedText)
  const replacementsByPart = mapRedactionsToPartContainers(parts, result.redactions)

  for (const part of parts) {
    const partMap = replacementsByPart.get(part.partPath)
    const nextXml = partMap
      ? applyXmlContainerReplacements(part.xml, part.containers, partMap)
      : part.xml
    updatedArchive[part.partPath] = encodeUtf8(nextXml)
  }

  return {
    bytes: zipFiles(updatedArchive),
    extractedText: combinedText,
    redactedText: result.text,
    totalRedactions: result.redactions.length,
    counts: countRedactionsByLabel(result.redactions),
    redactions: result.redactions,
    map: result.map,
    metadataCleared,
    metadataValues,
    warnings: [],
  }
}

export async function restoreDocx(
  bytes: Uint8Array,
  restoreFn: TextRestorer,
): Promise<{ bytes: Uint8Array; restoredCount: number }> {
  const archive = unzipSafely(bytes)
  const updatedArchive: Record<string, Uint8Array> = { ...archive }
  const partPaths = listDocxTextParts(Object.keys(updatedArchive))
  let restoredCount = 0

  for (const partPath of partPaths) {
    const raw = updatedArchive[partPath]
    if (!raw) continue
    const xml = decodeUtf8(raw)
    const containers = extractXmlTextContainers(xml, "w:p", ["w:t", "w:delText"], {
      separatorTags: { "w:tab": "\t", "w:br": "\n", "w:cr": "\n" },
    })
    const replacements = new Map<number, TextReplacementSpan[]>()
    for (let i = 0; i < containers.length; i++) {
      const container = containers[i]
      if (!container) continue
      const placeholders = collectPlaceholderMatches(container.text)
      if (placeholders.length === 0) continue
      const spans: TextReplacementSpan[] = []
      for (const ph of placeholders) {
        const restored = await restoreFn(ph.token)
        if (restored !== ph.token) {
          restoredCount += 1
          spans.push({ start: ph.start, end: ph.end, replacement: restored })
        }
      }
      if (spans.length > 0) replacements.set(i, spans)
    }
    if (replacements.size > 0) {
      updatedArchive[partPath] = encodeUtf8(
        applyXmlContainerReplacements(xml, containers, replacements),
      )
    }
  }

  return { bytes: zipFiles(updatedArchive), restoredCount }
}

/**
 * Extracts cached string formula cells (`<c ... t="str">...<v>TEXT</v>...</c>`)
 * from an XLSX worksheet XML.
 */
function extractXlsxCachedFormulaStrings(
  xml: string,
): Array<{ contentStart: number; contentEnd: number; text: string }> {
  const out: Array<{ contentStart: number; contentEnd: number; text: string }> = []
  const cellRe = /<c\b[^>]*\bt="str"[^>]*>([\s\S]*?)<\/c>/g
  let m: RegExpExecArray | null = cellRe.exec(xml)
  while (m !== null) {
    const inner = m[1] ?? ""
    const vMatch = /<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/.exec(inner)
    if (vMatch) {
      const openEnd = m.index + m[0].indexOf(">") + 1
      const vOpenEnd = vMatch.index + vMatch[0].indexOf(">") + 1
      const rawContent = vMatch[1] ?? ""
      const contentStart = openEnd + vOpenEnd
      const contentEnd = contentStart + rawContent.length
      out.push({ contentStart, contentEnd, text: unescapeXml(rawContent) })
    }
    m = cellRe.exec(xml)
  }
  return out
}

export function extractXlsx(bytes: Uint8Array): ExtractedFile {
  const archive = unzipSafely(bytes)
  const { sharedStrings, sheets, comments } = listXlsxParts(Object.keys(archive))
  const sections: ExtractedSection[] = []

  if (sharedStrings && archive[sharedStrings]) {
    const xml = decodeUtf8(archive[sharedStrings])
    const containers = extractXmlTextContainers(xml, "si", ["t"])
    const text = containers
      .map((c) => c.text)
      .filter((t) => t.length > 0)
      .join("\n\n")
    if (text) {
      sections.push({ id: sharedStrings, label: "sharedStrings", text })
    }
  }

  for (const sheetPath of sheets) {
    const raw = archive[sheetPath]
    if (!raw) continue
    const xml = decodeUtf8(raw)
    const inlineContainers = extractXmlTextContainers(xml, "is", ["t"])
    const formulaStrings = extractXlsxCachedFormulaStrings(xml)
    const lines = [
      ...inlineContainers.map((c) => c.text),
      ...formulaStrings.map((f) => f.text),
    ].filter((t) => t.length > 0)
    if (lines.length > 0) {
      sections.push({
        id: sheetPath,
        label: sheetPath.replace(/^xl\/worksheets\//i, "").replace(/\.xml$/i, ""),
        text: lines.join("\n\n"),
      })
    }
  }

  for (const commentPath of comments) {
    const raw = archive[commentPath]
    if (!raw) continue
    const xml = decodeUtf8(raw)
    const commentContainers = extractXmlTextContainers(xml, "text", ["t"])
    const lines = commentContainers.map((c) => c.text).filter((t) => t.length > 0)
    if (lines.length > 0) {
      sections.push({
        id: commentPath,
        label: commentPath.replace(/^xl\//i, "").replace(/\.xml$/i, ""),
        text: lines.join("\n\n"),
      })
    }
  }

  const { metadata } = extractOfficeMetadata(archive)
  return {
    format: "xlsx",
    mimeType: XLSX_MIME,
    text: sections.map((s) => s.text).join("\n\n"),
    sections,
    metadata,
    warnings: [],
    scannedPages: [],
  }
}

export async function redactXlsx(
  bytes: Uint8Array,
  redactFn: TextRedactor,
): Promise<{
  bytes: Uint8Array
  extractedText: string
  redactedText: string
  totalRedactions: number
  counts: Record<string, number>
  redactions: Redaction[]
  map: Record<string, string>
  metadataCleared: string[]
  metadataValues: string[]
  warnings: string[]
}> {
  const archive = unzipSafely(bytes)
  const { metadata, cleared: metadataCleared, updatedArchive } = extractOfficeMetadata(archive)
  const metadataValues = Object.values(metadata)
  const { sharedStrings, sheets, comments } = listXlsxParts(Object.keys(updatedArchive))

  const parts: PartRecord[] = []
  const formulaRecords: Array<{
    partPath: string
    entries: Array<{ contentStart: number; contentEnd: number; start: number; end: number }>
  }> = []

  const textChunks: string[] = []
  let cursor = 0

  const addPart = (partPath: string, xml: string, containerTag: string) => {
    const containers = extractXmlTextContainers(xml, containerTag, ["t"])
    const containerOffsets: Array<{ start: number; end: number }> = []
    for (const container of containers) {
      if (container.text.length === 0) {
        containerOffsets.push({ start: cursor, end: cursor })
        continue
      }
      if (textChunks.length > 0) {
        textChunks.push("\n\n")
        cursor += 2
      }
      const start = cursor
      textChunks.push(container.text)
      cursor += container.text.length
      containerOffsets.push({ start, end: cursor })
    }
    parts.push({ partPath, xml, containers, containerOffsets })
  }

  if (sharedStrings && updatedArchive[sharedStrings]) {
    addPart(sharedStrings, decodeUtf8(updatedArchive[sharedStrings]), "si")
  }

  for (const sheetPath of sheets) {
    const raw = updatedArchive[sheetPath]
    if (!raw) continue
    const xml = decodeUtf8(raw)
    addPart(sheetPath, xml, "is")

    const formulas = extractXlsxCachedFormulaStrings(xml)
    if (formulas.length > 0) {
      const entries: Array<{
        contentStart: number
        contentEnd: number
        start: number
        end: number
      }> = []
      for (const f of formulas) {
        if (textChunks.length > 0) {
          textChunks.push("\n\n")
          cursor += 2
        }
        const start = cursor
        textChunks.push(f.text)
        cursor += f.text.length
        entries.push({
          contentStart: f.contentStart,
          contentEnd: f.contentEnd,
          start,
          end: cursor,
        })
      }
      formulaRecords.push({ partPath: sheetPath, entries })
    }
  }

  for (const commentPath of comments) {
    const raw = updatedArchive[commentPath]
    if (!raw) continue
    const { xml, stripped } = scrubXlsxCommentAuthors(decodeUtf8(raw))
    if (stripped.length > 0) {
      metadataCleared.push(`${commentPath}:author`)
      metadataValues.push(...stripped)
    }
    addPart(commentPath, xml, "text")
  }

  const combinedText = textChunks.join("")
  const result = await redactFn(combinedText)
  const replacementsByPart = mapRedactionsToPartContainers(parts, result.redactions)

  const formulaByPart = new Map(formulaRecords.map((f) => [f.partPath, f.entries]))

  for (const part of parts) {
    let nextXml = part.xml
    // Apply formula cached-string patches first against the original XML offsets,
    // or apply both sets together cleanly sorted by descending offset.
    const formulaEntries = formulaByPart.get(part.partPath)
    if (formulaEntries && formulaEntries.length > 0) {
      const rawPatches: Array<{ start: number; end: number; replacement: string }> = []
      for (const entry of formulaEntries) {
        const overlapping = result.redactions.filter(
          (r) => r.end > entry.start && r.start < entry.end,
        )
        if (overlapping.length === 0) continue
        let text = combinedText.slice(entry.start, entry.end)
        for (let i = overlapping.length - 1; i >= 0; i--) {
          const r = overlapping[i]
          if (!r) continue
          const localStart = Math.max(0, r.start - entry.start)
          const localEnd = Math.min(text.length, r.end - entry.start)
          text = text.slice(0, localStart) + r.replacement + text.slice(localEnd)
        }
        rawPatches.push({
          start: entry.contentStart,
          end: entry.contentEnd,
          replacement: escapeXml(text),
        })
      }
      if (rawPatches.length > 0) {
        // Re-extract inline containers if we patched formulas so offsets never collide.
        rawPatches.sort((a, b) => b.start - a.start)
        for (const p of rawPatches) {
          nextXml = nextXml.slice(0, p.start) + p.replacement + nextXml.slice(p.end)
        }
        const partMap = replacementsByPart.get(part.partPath)
        if (partMap && partMap.size > 0) {
          const freshContainers = extractXmlTextContainers(nextXml, "is", ["t"])
          nextXml = applyXmlContainerReplacements(nextXml, freshContainers, partMap)
        }
        updatedArchive[part.partPath] = encodeUtf8(nextXml)
        continue
      }
    }

    const partMap = replacementsByPart.get(part.partPath)
    if (partMap) {
      nextXml = applyXmlContainerReplacements(nextXml, part.containers, partMap)
    }
    updatedArchive[part.partPath] = encodeUtf8(nextXml)
  }

  return {
    bytes: zipFiles(updatedArchive),
    extractedText: combinedText,
    redactedText: result.text,
    totalRedactions: result.redactions.length,
    counts: countRedactionsByLabel(result.redactions),
    redactions: result.redactions,
    map: result.map,
    metadataCleared,
    metadataValues,
    warnings: [],
  }
}

export async function restoreXlsx(
  bytes: Uint8Array,
  restoreFn: TextRestorer,
): Promise<{ bytes: Uint8Array; restoredCount: number }> {
  const archive = unzipSafely(bytes)
  const updatedArchive: Record<string, Uint8Array> = { ...archive }
  const { sharedStrings, sheets, comments } = listXlsxParts(Object.keys(updatedArchive))
  let restoredCount = 0

  const restorePart = async (partPath: string, containerTag: string) => {
    const raw = updatedArchive[partPath]
    if (!raw) return
    const xml = decodeUtf8(raw)
    const containers = extractXmlTextContainers(xml, containerTag, ["t"])
    const replacements = new Map<number, TextReplacementSpan[]>()
    for (let i = 0; i < containers.length; i++) {
      const container = containers[i]
      if (!container) continue
      const placeholders = collectPlaceholderMatches(container.text)
      if (placeholders.length === 0) continue
      const spans: TextReplacementSpan[] = []
      for (const ph of placeholders) {
        const restored = await restoreFn(ph.token)
        if (restored !== ph.token) {
          restoredCount += 1
          spans.push({ start: ph.start, end: ph.end, replacement: restored })
        }
      }
      if (spans.length > 0) replacements.set(i, spans)
    }
    if (replacements.size > 0) {
      updatedArchive[partPath] = encodeUtf8(
        applyXmlContainerReplacements(xml, containers, replacements),
      )
    }
  }

  if (sharedStrings) await restorePart(sharedStrings, "si")
  for (const sheetPath of sheets) await restorePart(sheetPath, "is")
  for (const commentPath of comments) await restorePart(commentPath, "text")

  return { bytes: zipFiles(updatedArchive), restoredCount }
}

import type { Redaction } from "@maskera/core"
import type { ExtractedFile, ExtractedSection, TextRedactor, TextRestorer } from "./types"
import {
  applyRawPatches,
  applyXmlContainerReplacements,
  countByLabel,
  decodeUtf8,
  encodeUtf8,
  escapeXml,
  extractXmlTextContainers,
  type RawPatch,
  redactXmlAttributes,
  redactXmlLeafElements,
  scrubXmlElementAttrs,
  scrubXmlMetadata,
  type TextReplacementSpan,
  unescapeXml,
  unzipSafely,
  type XmlAttributeRedactSpec,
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
const APP_META_TAGS = ["Company", "Manager", "vt:lpstr"] as const
const CUSTOM_META_TAGS = ["vt:lpwstr", "vt:lpstr", "vt:bstr"] as const

const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"

const DOCX_TEXT_PART_RE =
  /^word\/(?:document|header\d+|footer\d+|footnotes|endnotes|comments|commentsextensible|glossary\/document|diagrams\/data\d+|charts\/chart\d+)\.xml$/i
const CUSTOM_XML_PART_RE = /^customxml\/item\d+\.xml$/i
const XLSX_SHEET_PART_RE = /^xl\/worksheets\/sheet\d+\.xml$/i
const XLSX_COMMENT_PART_RE = /^xl\/comments\d*\.xml$/i
const XLSX_THREADED_COMMENT_RE = /^xl\/threadedcomments\/threadedcomment\d*\.xml$/i
const XLSX_DRAWING_CHART_RE = /^xl\/(?:drawings\/drawing|charts\/chart)\d+\.xml$/i
const XLSX_PIVOT_CACHE_RE = /^xl\/pivotcache\/pivotcache(?:definition|records)\d+\.xml$/i
const XLSX_TABLE_RE = /^xl\/tables\/table\d+\.xml$/i
const XLSX_PERSONS_RE = /^xl\/persons\/person\d*\.xml$/i

const DOCX_P_OPTIONS = {
  separatorTags: { "w:tab": "\t", "w:br": "\n", "w:cr": "\n" },
  removableTags: { "w:noBreakHyphen": "-", "w:softHyphen": "" },
} as const

const DOCX_ATTR_SPECS: readonly XmlAttributeRedactSpec[] = [
  { tag: "w:fldSimple", attr: "w:instr" },
  { tag: "w:hyperlink", attr: "w:tooltip" },
  {
    tag: "w:bookmarkStart",
    attr: "w:name",
    sanitize: (v) =>
      v
        .replace(/[^A-Za-z0-9_]/g, "_")
        .replace(/^(\d)/, "_$1")
        .slice(0, 40) || "bm",
  },
  { tag: "w:alias", attr: "w:val" },
  { tag: "w:tag", attr: "w:val" },
]

const RELS_ATTR_SPECS: readonly XmlAttributeRedactSpec[] = [
  {
    tag: "Relationship",
    attr: "Target",
    filter: (tag, val) =>
      /\bTargetMode=(?:"External"|'External')/i.test(tag) || /^(?:mailto:|tel:|https?:)/i.test(val),
    decode: (val) => {
      try {
        return decodeURIComponent(val)
      } catch {
        return val
      }
    },
  },
]

const XLSX_FILTER_ATTR_SPECS: readonly XmlAttributeRedactSpec[] = [
  { tag: "filter", attr: "val", allowPrefix: true },
  { tag: "customFilter", attr: "val", allowPrefix: true },
]

const XLSX_TABLE_ATTR_SPECS: readonly XmlAttributeRedactSpec[] = [
  { tag: "tableColumn", attr: "name", allowPrefix: true },
  { tag: "tableColumn", attr: "totalsRowLabel", allowPrefix: true },
]

const XLSX_PIVOT_ATTR_SPECS: readonly XmlAttributeRedactSpec[] = [
  { tag: "s", attr: "v", allowPrefix: true },
  {
    tag: "n",
    attr: "v",
    allowPrefix: true,
    filter: (_tag, val) => /^\d{10}$|^\d{12}$/.test(val.trim()),
    renameTagTo: "s",
  },
]

const PLACEHOLDER_RE = /\[[A-ZÅÄÖ][A-ZÅÄÖ0-9_]*_\d+\]/g

interface PartRecord {
  partPath: string
  xml: string
  containers: XmlTextContainer[]
  containerOffsets: Array<{ start: number; end: number }>
}

function scrubDocxReviewAuthors(xml: string): { xml: string; stripped: string[] } {
  if (!xml.includes("w:author") && !xml.includes("w:initials")) {
    return { xml, stripped: [] }
  }
  const r1 = scrubXmlElementAttrs(
    xml,
    "w:(?:comment|ins|del|moveFrom|moveTo|rPrChange|pPrChange|tblPrChange|sectPrChange|tcPrChange|trPrChange|numberingChange)",
    ["w:author"],
  )
  const r2 = scrubXmlElementAttrs(
    r1.xml,
    "w:(?:comment|ins|del|moveFrom|moveTo)",
    ["w:initials"],
    false,
  )
  return { xml: r2.xml, stripped: r1.stripped }
}

interface OfficeRedactResult {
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
  scannedPages?: number[]
  redactedPages?: number[]
  totalPages?: number
}

function scrubOfficeAttrsByPattern(
  archive: Record<string, Uint8Array>,
  pattern: RegExp,
  tagPattern: string,
  attrs: readonly string[],
  tagSuffix: string,
): { cleared: string[]; stripped: string[] } {
  const cleared: string[] = []
  const stripped: string[] = []
  for (const [entryName, raw] of Object.entries(archive)) {
    if (!pattern.test(entryName)) continue
    const res = scrubXmlElementAttrs(decodeUtf8(raw), tagPattern, attrs)
    if (res.stripped.length > 0) {
      archive[entryName] = encodeUtf8(res.xml)
      cleared.push(`${entryName}:${tagSuffix}`)
      stripped.push(...res.stripped)
    }
  }
  return { cleared, stripped }
}

async function redactOfficePartsByPattern(
  archive: Record<string, Uint8Array>,
  pattern: RegExp,
  redactFn: TextRedactor,
  mode: { attrs?: readonly XmlAttributeRedactSpec[]; leafTagRe?: RegExp; tagSuffix: string },
): Promise<{ cleared: string[]; originalValues: string[] }> {
  const cleared: string[] = []
  const originalValues: string[] = []
  for (const [entryName, raw] of Object.entries(archive)) {
    if (!pattern.test(entryName)) continue
    const xml = decodeUtf8(raw)
    const res = mode.attrs
      ? await redactXmlAttributes(xml, mode.attrs, redactFn)
      : await redactXmlLeafElements(xml, redactFn, mode.leafTagRe)
    if (res.originalValues.length > 0) {
      archive[entryName] = encodeUtf8(res.xml)
      cleared.push(mode.tagSuffix ? `${entryName}:${mode.tagSuffix}` : entryName)
      originalValues.push(...res.originalValues)
    }
  }
  return { cleared, originalValues }
}

function sanitizeExcelSheetName(raw: string, usedNames: Set<string>): string {
  let cleaned = raw
    .replace(/[\\/?*[\]:]/g, "")
    .replace(/\s+/g, " ")
    .trim()
  if (!cleaned) cleaned = "Sheet"
  if (cleaned.length > 31) cleaned = cleaned.slice(0, 31).trim()
  let candidate = cleaned
  let suffix = 2
  while (usedNames.has(candidate.toLowerCase())) {
    const tag = `_${suffix}`
    candidate = `${cleaned.slice(0, Math.max(1, 31 - tag.length))}${tag}`
    suffix += 1
  }
  usedNames.add(candidate.toLowerCase())
  return candidate
}

async function redactXlsxWorkbook(
  archive: Record<string, Uint8Array>,
  redactFn: TextRedactor,
): Promise<{ cleared: string[]; originalValues: string[] }> {
  const wbKey = Object.keys(archive).find((k) => k.toLowerCase() === "xl/workbook.xml")
  if (!wbKey || !archive[wbKey]) return { cleared: [], originalValues: [] }

  const usedNames = new Set<string>()
  const cleared: string[] = []
  const originalValues: string[] = []
  const xml = decodeUtf8(archive[wbKey])
  // Seed non-redacted sheet names to avoid collisions when sanitizing redacted ones.
  for (const m of xml.matchAll(
    /<(?:[A-Za-z_][\w.-]*:)?sheet\b[^>]*\bname=(?:"([^"]*)"|'([^']*)')/g,
  )) {
    const n = unescapeXml(m[1] ?? m[2] ?? "")
    if (n) usedNames.add(n.toLowerCase())
  }

  const sheetRes = await redactXmlAttributes(
    xml,
    [
      {
        tag: "sheet",
        attr: "name",
        allowPrefix: true,
        sanitize: (redacted, orig) => {
          usedNames.delete(orig.toLowerCase())
          return sanitizeExcelSheetName(redacted, usedNames)
        },
      },
    ],
    redactFn,
  )
  let nextXml = sheetRes.xml
  if (sheetRes.originalValues.length > 0) {
    cleared.push(`${wbKey}:sheetName`)
    originalValues.push(...sheetRes.originalValues)
  }

  const defRes = await redactXmlLeafElements(
    nextXml,
    redactFn,
    /^(?:[A-Za-z_][\w.-]*:)?definedName$/i,
  )
  if (defRes.originalValues.length > 0) {
    nextXml = defRes.xml
    cleared.push(`${wbKey}:definedName`)
    originalValues.push(...defRes.originalValues)
  }

  if (cleared.length > 0) archive[wbKey] = encodeUtf8(nextXml)
  return { cleared, originalValues }
}

async function redactXlsxNumericPiiCells(
  xml: string,
  redactFn: TextRedactor,
): Promise<{ xml: string; redactions: Redaction[] }> {
  const redactions: Redaction[] = []
  const cellRe = /<((?:[A-Za-z_][\w.-]*:)?)c\b([^>/]*)>([\s\S]*?)<\/\1c>/g
  const patches: RawPatch[] = []

  let m: RegExpExecArray | null = cellRe.exec(xml)
  while (m !== null) {
    const pfx = m[1] ?? ""
    const attrs = m[2] ?? ""
    const inner = m[3] ?? ""
    const tm = /\bt=(?:"([^"]*)"|'([^']*)')/.exec(attrs)
    const ct = (tm?.[1] ?? tm?.[2] ?? "").toLowerCase()
    if ((ct === "" || ct === "n") && !new RegExp(`<${pfx}f\\b`).test(inner)) {
      const vm = new RegExp(`<${pfx}v(?:\\s[^>/]*)?>\\s*(\\d{10}|\\d{12})\\s*<\\/${pfx}v>`).exec(
        inner,
      )
      const digits = vm?.[1]
      if (vm && digits) {
        const res = await redactFn(digits)
        if (res.redactions.length > 0) {
          redactions.push(...res.redactions)
          const nextAttrs = tm
            ? attrs.replace(/\bt=(?:"[^"]*"|'[^']*')/, 't="inlineStr"')
            : `${attrs} t="inlineStr"`
          const nextInner =
            inner.slice(0, vm.index) +
            `<${pfx}is><${pfx}t>${escapeXml(res.text)}</${pfx}t></${pfx}is>` +
            inner.slice(vm.index + vm[0].length)
          patches.push({
            start: m.index,
            end: m.index + m[0].length,
            replacement: `<${pfx}c${nextAttrs}>${nextInner}</${pfx}c>`,
          })
        }
      }
    }
    m = cellRe.exec(xml)
  }

  return { xml: applyRawPatches(xml, patches), redactions }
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
  return {
    sharedStrings: entryNames.find((n) => n.toLowerCase() === "xl/sharedstrings.xml"),
    sheets: entryNames
      .filter((n) => XLSX_SHEET_PART_RE.test(n))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true })),
    comments: entryNames
      .filter((n) => XLSX_COMMENT_PART_RE.test(n))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true })),
  }
}

function extractOfficeMetadata(archive: Record<string, Uint8Array>): {
  metadata: Record<string, string>
  cleared: string[]
  updatedArchive: Record<string, Uint8Array>
} {
  const metadata: Record<string, string> = {}
  const cleared: string[] = []
  const updatedArchive: Record<string, Uint8Array> = { ...archive }

  const targets: ReadonlyArray<[string, readonly string[]]> = [
    ["docprops/core.xml", CORE_META_TAGS],
    ["docprops/app.xml", APP_META_TAGS],
    ["docprops/custom.xml", CUSTOM_META_TAGS],
  ]
  for (const [pathLower, tags] of targets) {
    const key = Object.keys(archive).find((k) => k.toLowerCase() === pathLower)
    if (key && archive[key]) {
      const res = scrubXmlMetadata(decodeUtf8(archive[key]), tags)
      Object.assign(metadata, res.found)
      cleared.push(...res.cleared)
      updatedArchive[key] = encodeUtf8(res.xml)
    }
  }

  return { metadata, cleared, updatedArchive }
}

function mapRedactionsToPartContainers(
  parts: readonly PartRecord[],
  redactions: readonly Redaction[],
): Map<string, Map<number, TextReplacementSpan[]>> {
  const byPart = new Map<string, Map<number, TextReplacementSpan[]>>()
  if (redactions.length === 0) return byPart

  const sortedRedactions = [...redactions].sort((a, b) => a.start - b.start)

  for (const part of parts) {
    const offsets = part.containerOffsets
    if (offsets.length === 0) continue
    let partMap: Map<number, TextReplacementSpan[]> | undefined
    let cStart = 0
    for (const r of sortedRedactions) {
      while (cStart < offsets.length && (offsets[cStart]?.end ?? 0) <= r.start) {
        cStart++
      }
      for (let i = cStart; i < offsets.length; i++) {
        const range = offsets[i]
        if (!range) continue
        if (range.start >= r.end) break
        if (range.end <= r.start) continue
        const localStart = Math.max(0, r.start - range.start)
        const localEnd = Math.min(range.end - range.start, r.end - range.start)
        if (localEnd <= localStart) continue
        if (!partMap) {
          partMap = new Map()
          byPart.set(part.partPath, partMap)
        }
        let list = partMap.get(i)
        if (!list) {
          list = []
          partMap.set(i, list)
        }
        list.push({ start: localStart, end: localEnd, replacement: r.replacement })
      }
    }
  }

  return byPart
}

async function restoreContainers(
  xml: string,
  containers: readonly XmlTextContainer[],
  restoreFn: TextRestorer,
): Promise<{ xml: string; restoredCount: number }> {
  const replacements = new Map<number, TextReplacementSpan[]>()
  let restoredCount = 0
  for (let i = 0; i < containers.length; i++) {
    const container = containers[i]
    if (!container) continue
    PLACEHOLDER_RE.lastIndex = 0
    const spans: TextReplacementSpan[] = []
    let m: RegExpExecArray | null = PLACEHOLDER_RE.exec(container.text)
    while (m !== null) {
      const token = m[0]
      const restored = await restoreFn(token)
      if (restored !== token) {
        restoredCount += 1
        spans.push({ start: m.index, end: m.index + token.length, replacement: restored })
      }
      m = PLACEHOLDER_RE.exec(container.text)
    }
    if (spans.length > 0) replacements.set(i, spans)
  }
  return {
    xml: replacements.size > 0 ? applyXmlContainerReplacements(xml, containers, replacements) : xml,
    restoredCount,
  }
}

function extractDocxPartContainers(xml: string): XmlTextContainer[] {
  const wContainers = extractXmlTextContainers(xml, "w:p", ["w:t", "w:delText"], DOCX_P_OPTIONS)
  const aContainers = xml.includes("<a:t") ? extractXmlTextContainers(xml, "a:p", ["a:t"]) : []
  return aContainers.length > 0 ? [...wContainers, ...aContainers] : wContainers
}

function pushSection(
  sections: ExtractedSection[],
  id: string,
  label: string,
  lines: readonly string[],
): void {
  const text = lines.filter((t) => t.length > 0).join("\n\n")
  if (text) sections.push({ id, label, text })
}

export function extractDocx(bytes: Uint8Array): ExtractedFile {
  const archive = unzipSafely(bytes)
  const sections: ExtractedSection[] = []

  for (const partPath of listDocxTextParts(Object.keys(archive))) {
    const raw = archive[partPath]
    if (!raw) continue
    pushSection(
      sections,
      partPath,
      partPath.replace(/^word\//i, "").replace(/\.xml$/i, ""),
      extractDocxPartContainers(decodeUtf8(raw)).map((c) => c.text),
    )
  }

  const { metadata } = extractOfficeMetadata(archive)
  return {
    format: "docx",
    mimeType: DOCX_MIME,
    text: sections.map((s) => s.text).join("\n\n"),
    sections,
    metadata,
    warnings: [],
    scannedPages: [],
  }
}

export async function redactDocx(
  bytes: Uint8Array,
  redactFn: TextRedactor,
): Promise<OfficeRedactResult> {
  const archive = unzipSafely(bytes)
  const { metadata, cleared: metadataCleared, updatedArchive } = extractOfficeMetadata(archive)
  const metadataValues = Object.values(metadata)
  const peopleRes = scrubOfficeAttrsByPattern(
    updatedArchive,
    /^word\/people\.xml$/i,
    "w15:person",
    ["w15:author"],
    "w15:author",
  )
  metadataCleared.push(...peopleRes.cleared)
  metadataValues.push(...peopleRes.stripped)

  const parts: PartRecord[] = []
  const textChunks: string[] = []
  let cursor = 0

  const pushChunk = (value: string): { start: number; end: number } => {
    if (textChunks.length > 0) {
      textChunks.push("\n\n")
      cursor += 2
    }
    const start = cursor
    textChunks.push(value)
    cursor += value.length
    return { start, end: cursor }
  }

  for (const partPath of listDocxTextParts(Object.keys(updatedArchive))) {
    const raw = updatedArchive[partPath]
    if (!raw) continue
    const { xml, stripped } = scrubDocxReviewAuthors(decodeUtf8(raw))
    if (stripped.length > 0) {
      metadataCleared.push(`${partPath}:w:author`)
      metadataValues.push(...stripped)
    }
    const containers = extractDocxPartContainers(xml)
    const containerOffsets = containers.map((c) =>
      c.text.length === 0 ? { start: cursor, end: cursor } : pushChunk(c.text),
    )
    parts.push({ partPath, xml, containers, containerOffsets })
  }

  const combinedText = textChunks.join("")
  const result = await redactFn(combinedText)
  const replacementsByPart = mapRedactionsToPartContainers(parts, result.redactions)

  for (const part of parts) {
    const partMap = replacementsByPart.get(part.partPath)
    let nextXml = partMap
      ? applyXmlContainerReplacements(part.xml, part.containers, partMap)
      : part.xml
    if (nextXml.includes("<w:instrText")) {
      const instr = await redactXmlLeafElements(nextXml, redactFn, /^w:instrText$/)
      if (instr.originalValues.length > 0) {
        nextXml = instr.xml
        metadataCleared.push(`${part.partPath}:w:instrText`)
        metadataValues.push(...instr.originalValues)
      }
    }
    const attrRes = await redactXmlAttributes(nextXml, DOCX_ATTR_SPECS, redactFn)
    if (attrRes.originalValues.length > 0) {
      nextXml = attrRes.xml
      for (const tag of attrRes.matchedTags) metadataCleared.push(`${part.partPath}:${tag}`)
      metadataValues.push(...attrRes.originalValues)
    }
    if (/^word\/charts\/chart\d+\.xml$/i.test(part.partPath)) {
      const chartRes = await redactXmlLeafElements(nextXml, redactFn, /^(?:c:)?v$/i)
      if (chartRes.originalValues.length > 0) {
        nextXml = chartRes.xml
        metadataCleared.push(`${part.partPath}:c:v`)
        metadataValues.push(...chartRes.originalValues)
      }
    }
    updatedArchive[part.partPath] = encodeUtf8(nextXml)
  }

  for (const res of [
    await redactOfficePartsByPattern(updatedArchive, CUSTOM_XML_PART_RE, redactFn, {
      tagSuffix: "",
    }),
    await redactOfficePartsByPattern(updatedArchive, /\.rels$/i, redactFn, {
      attrs: RELS_ATTR_SPECS,
      tagSuffix: "Target",
    }),
  ]) {
    metadataCleared.push(...res.cleared)
    metadataValues.push(...res.originalValues)
  }

  return {
    bytes: zipFiles(updatedArchive),
    extractedText: combinedText,
    redactedText: result.text,
    totalRedactions: result.redactions.length,
    counts: countByLabel(result.redactions),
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
  const updatedArchive: Record<string, Uint8Array> = { ...unzipSafely(bytes) }
  let restoredCount = 0

  for (const partPath of listDocxTextParts(Object.keys(updatedArchive))) {
    const raw = updatedArchive[partPath]
    if (!raw) continue
    const xml = decodeUtf8(raw)
    const res = await restoreContainers(xml, extractDocxPartContainers(xml), restoreFn)
    if (res.restoredCount > 0) {
      updatedArchive[partPath] = encodeUtf8(res.xml)
      restoredCount += res.restoredCount
    }
  }

  return { bytes: zipFiles(updatedArchive), restoredCount }
}

function extractXlsxCachedFormulaStrings(
  xml: string,
): Array<{ contentStart: number; contentEnd: number; text: string }> {
  const out: Array<{ contentStart: number; contentEnd: number; text: string }> = []
  const cellRe = /<((?:[A-Za-z_][\w.-]*:)?)c\b[^>/]*\bt=(["'])str\2[^>/]*>([\s\S]*?)<\/\1c>/g
  let m: RegExpExecArray | null = cellRe.exec(xml)
  while (m !== null) {
    const pfx = m[1] ?? ""
    const vMatch = new RegExp(`<${pfx}v(?:\\s[^>/]*)?>([\\s\\S]*?)<\\/${pfx}v>`).exec(m[3] ?? "")
    if (vMatch) {
      const openEnd = m.index + m[0].indexOf(">") + 1
      const vOpenEnd = vMatch.index + vMatch[0].indexOf(">") + 1
      const rawContent = vMatch[1] ?? ""
      out.push({
        contentStart: openEnd + vOpenEnd,
        contentEnd: openEnd + vOpenEnd + rawContent.length,
        text: unescapeXml(rawContent),
      })
    }
    m = cellRe.exec(xml)
  }
  const extraTagRe =
    /<((?:[A-Za-z_][\w.-]*:)?(?:f|oddHeader|oddFooter|evenHeader|evenFooter|firstHeader|firstFooter))(?:\s[^>/]*)?>([\s\S]*?)<\/\1>/g
  let fm: RegExpExecArray | null = extraTagRe.exec(xml)
  while (fm !== null) {
    const rawContent = fm[2] ?? ""
    if (rawContent.trim().length > 0) {
      const openEnd = fm.index + fm[0].indexOf(">") + 1
      out.push({
        contentStart: openEnd,
        contentEnd: openEnd + rawContent.length,
        text: unescapeXml(rawContent),
      })
    }
    fm = extraTagRe.exec(xml)
  }
  out.sort((a, b) => a.contentStart - b.contentStart)
  return out
}

export function extractXlsx(bytes: Uint8Array): ExtractedFile {
  const archive = unzipSafely(bytes)
  const { sharedStrings, sheets, comments } = listXlsxParts(Object.keys(archive))
  const sections: ExtractedSection[] = []

  if (sharedStrings && archive[sharedStrings]) {
    pushSection(
      sections,
      sharedStrings,
      "sharedStrings",
      extractXmlTextContainers(decodeUtf8(archive[sharedStrings]), "si", ["t"], {
        allowPrefix: true,
      }).map((c) => c.text),
    )
  }

  for (const sheetPath of sheets) {
    const raw = archive[sheetPath]
    if (!raw) continue
    const xml = decodeUtf8(raw)
    pushSection(
      sections,
      sheetPath,
      sheetPath.replace(/^xl\/worksheets\//i, "").replace(/\.xml$/i, ""),
      [
        ...extractXmlTextContainers(xml, "is", ["t"], { allowPrefix: true }).map((c) => c.text),
        ...extractXlsxCachedFormulaStrings(xml).map((f) => f.text),
      ],
    )
  }

  for (const commentPath of comments) {
    const raw = archive[commentPath]
    if (!raw) continue
    pushSection(
      sections,
      commentPath,
      commentPath.replace(/^xl\//i, "").replace(/\.xml$/i, ""),
      extractXmlTextContainers(decodeUtf8(raw), "text", ["t"], { allowPrefix: true }).map(
        (c) => c.text,
      ),
    )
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
): Promise<OfficeRedactResult> {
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

  const pushChunk = (value: string): { start: number; end: number } => {
    if (textChunks.length > 0) {
      textChunks.push("\n\n")
      cursor += 2
    }
    const start = cursor
    textChunks.push(value)
    cursor += value.length
    return { start, end: cursor }
  }

  const addPart = (
    partPath: string,
    xml: string,
    containerTag: string,
    textTags: readonly string[] = ["t"],
    allowPrefix = true,
  ) => {
    const containers = extractXmlTextContainers(xml, containerTag, textTags, { allowPrefix })
    const containerOffsets = containers.map((c) =>
      c.text.length === 0 ? { start: cursor, end: cursor } : pushChunk(c.text),
    )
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
      formulaRecords.push({
        partPath: sheetPath,
        entries: formulas.map((f) => ({
          contentStart: f.contentStart,
          contentEnd: f.contentEnd,
          ...pushChunk(f.text),
        })),
      })
    }
  }

  for (const commentPath of comments) {
    const raw = updatedArchive[commentPath]
    if (!raw) continue
    const authorRes = scrubXmlMetadata(decodeUtf8(raw), ["author"])
    if (authorRes.cleared.length > 0) {
      metadataCleared.push(`${commentPath}:author`)
      metadataValues.push(...Object.values(authorRes.found))
    }
    addPart(commentPath, authorRes.xml, "text")
  }

  for (const entryName of Object.keys(updatedArchive)) {
    if (XLSX_DRAWING_CHART_RE.test(entryName) && updatedArchive[entryName]) {
      addPart(entryName, decodeUtf8(updatedArchive[entryName]), "a:p", ["a:t"], false)
    }
  }

  const combinedText = textChunks.join("")
  const result = await redactFn(combinedText)
  const extraRedactions: Redaction[] = []
  const extraMap: Record<string, string> = {}
  const replacementsByPart = mapRedactionsToPartContainers(parts, result.redactions)
  const formulaByPart = new Map(formulaRecords.map((f) => [f.partPath, f.entries]))

  for (const part of parts) {
    let nextXml = part.xml
    const formulaEntries = formulaByPart.get(part.partPath)
    let formulasPatched = false
    if (formulaEntries && formulaEntries.length > 0) {
      const rawPatches: RawPatch[] = []
      for (const entry of formulaEntries) {
        const overlapping = result.redactions.filter(
          (r) => r.end > entry.start && r.start < entry.end,
        )
        if (overlapping.length === 0) continue
        let text = combinedText.slice(entry.start, entry.end)
        for (let i = overlapping.length - 1; i >= 0; i--) {
          const r = overlapping[i]
          if (!r) continue
          text =
            text.slice(0, Math.max(0, r.start - entry.start)) +
            r.replacement +
            text.slice(Math.min(text.length, r.end - entry.start))
        }
        rawPatches.push({
          start: entry.contentStart,
          end: entry.contentEnd,
          replacement: escapeXml(text),
        })
      }
      if (rawPatches.length > 0) {
        nextXml = applyRawPatches(nextXml, rawPatches)
        formulasPatched = true
      }
    }

    const partMap = replacementsByPart.get(part.partPath)
    if (partMap && partMap.size > 0) {
      const containers = formulasPatched
        ? extractXmlTextContainers(nextXml, "is", ["t"], { allowPrefix: true })
        : part.containers
      nextXml = applyXmlContainerReplacements(nextXml, containers, partMap)
    }

    if (XLSX_SHEET_PART_RE.test(part.partPath)) {
      const numRes = await redactXlsxNumericPiiCells(nextXml, redactFn)
      if (numRes.redactions.length > 0) {
        nextXml = numRes.xml
        extraRedactions.push(...numRes.redactions)
        for (const r of numRes.redactions) extraMap[r.replacement] = r.value
      }
      const filterRes = await redactXmlAttributes(nextXml, XLSX_FILTER_ATTR_SPECS, redactFn)
      if (filterRes.originalValues.length > 0) {
        nextXml = filterRes.xml
        for (const tag of filterRes.matchedTags) metadataCleared.push(`${part.partPath}:${tag}`)
        metadataValues.push(...filterRes.originalValues)
      }
    } else if (/^xl\/charts\/chart\d+\.xml$/i.test(part.partPath)) {
      const chartRes = await redactXmlLeafElements(nextXml, redactFn, /^(?:c:)?v$/i)
      if (chartRes.originalValues.length > 0) {
        nextXml = chartRes.xml
        metadataCleared.push(`${part.partPath}:c:v`)
        metadataValues.push(...chartRes.originalValues)
      }
    }
    updatedArchive[part.partPath] = encodeUtf8(nextXml)
  }

  for (const res of [
    await redactOfficePartsByPattern(updatedArchive, XLSX_THREADED_COMMENT_RE, redactFn, {
      leafTagRe: /^(?:[A-Za-z_][\w.-]*:)?text$/i,
      tagSuffix: "text",
    }),
    await redactOfficePartsByPattern(updatedArchive, XLSX_PIVOT_CACHE_RE, redactFn, {
      attrs: XLSX_PIVOT_ATTR_SPECS,
      tagSuffix: "pivotCache",
    }),
    await redactOfficePartsByPattern(updatedArchive, XLSX_TABLE_RE, redactFn, {
      attrs: XLSX_TABLE_ATTR_SPECS,
      tagSuffix: "tableColumn",
    }),
    scrubOfficeAttrsByPattern(
      updatedArchive,
      XLSX_PERSONS_RE,
      "(?:[A-Za-z_][\\w.-]*:)?person",
      ["displayName", "userId"],
      "person",
    ),
    await redactOfficePartsByPattern(updatedArchive, CUSTOM_XML_PART_RE, redactFn, {
      tagSuffix: "",
    }),
    await redactXlsxWorkbook(updatedArchive, redactFn),
    await redactOfficePartsByPattern(updatedArchive, /\.rels$/i, redactFn, {
      attrs: RELS_ATTR_SPECS,
      tagSuffix: "Target",
    }),
  ]) {
    metadataCleared.push(...res.cleared)
    metadataValues.push(...("stripped" in res ? res.stripped : res.originalValues))
  }

  const allRedactions = [...result.redactions, ...extraRedactions]
  return {
    bytes: zipFiles(updatedArchive),
    extractedText: combinedText,
    redactedText: result.text,
    totalRedactions: allRedactions.length,
    counts: countByLabel(allRedactions),
    redactions: allRedactions,
    map: { ...result.map, ...extraMap },
    metadataCleared,
    metadataValues,
    warnings: [],
  }
}

export async function restoreXlsx(
  bytes: Uint8Array,
  restoreFn: TextRestorer,
): Promise<{ bytes: Uint8Array; restoredCount: number }> {
  const updatedArchive: Record<string, Uint8Array> = { ...unzipSafely(bytes) }
  const { sharedStrings, sheets, comments } = listXlsxParts(Object.keys(updatedArchive))
  let restoredCount = 0

  const restorePart = async (partPath: string, containerTag: string) => {
    const raw = updatedArchive[partPath]
    if (!raw) return
    const xml = decodeUtf8(raw)
    const containers = extractXmlTextContainers(xml, containerTag, ["t"], { allowPrefix: true })
    const res = await restoreContainers(xml, containers, restoreFn)
    if (res.restoredCount > 0) {
      updatedArchive[partPath] = encodeUtf8(res.xml)
      restoredCount += res.restoredCount
    }
  }

  if (sharedStrings) await restorePart(sharedStrings, "si")
  for (const sheetPath of sheets) await restorePart(sheetPath, "is")
  for (const commentPath of comments) await restorePart(commentPath, "text")

  return { bytes: zipFiles(updatedArchive), restoredCount }
}

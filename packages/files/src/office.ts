import type { Redaction } from "@maskera/core"
import { inspectArchive, type OfficeArchive } from "./officeArchive"
import type { ExtractedFile, ExtractedSection, TextRedactor, TextRestorer } from "./types"
import {
  applyRawPatches,
  applyXmlContainerReplacements,
  closeTagFinder,
  collectXmlContainerPatches,
  countByLabel,
  decodeOfficeXml,
  encodeUtf8,
  escapeXml,
  extractXmlTextContainers,
  openTagFinder,
  type RawPatch,
  redactBatchedStrings,
  redactXmlAttributes,
  redactXmlLeafElements,
  scrubXmlElementAttrs,
  scrubXmlMetadata,
  spliceRedactions,
  type TextReplacementSpan,
  unescapeXml,
  unzipSafely,
  type XmlAttributeRedactSpec,
  type XmlOpenTag,
  type XmlTextContainer,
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
const DOC_PROPS_RE = /^docprops\/(?:core|app|custom)\.xml$/i
const CELL_T_ATTR_RE = /\bt=(?:"([^"]*)"|'([^']*)')/
const TEN_DIGITS_RE = /\d{10}/

function openOfficeArchive(bytes: Uint8Array | OfficeArchive): OfficeArchive {
  return bytes instanceof Uint8Array ? inspectArchive(bytes) : bytes
}

function collectModifiedEntries(
  orig: Record<string, Uint8Array>,
  next: Record<string, Uint8Array>,
): Record<string, Uint8Array> {
  const modified: Record<string, Uint8Array> = Object.create(null)
  for (const [k, v] of Object.entries(next)) {
    if (v !== orig[k]) modified[k] = v
  }
  return modified
}

function isDocxRedactPart(name: string): boolean {
  return (
    DOCX_TEXT_PART_RE.test(name) ||
    DOC_PROPS_RE.test(name) ||
    /^word\/people\.xml$/i.test(name) ||
    CUSTOM_XML_PART_RE.test(name) ||
    /\.rels$/i.test(name)
  )
}

function isXlsxRedactPart(name: string): boolean {
  const lo = name.toLowerCase()
  return (
    lo === "xl/sharedstrings.xml" ||
    lo === "xl/workbook.xml" ||
    XLSX_SHEET_PART_RE.test(name) ||
    XLSX_COMMENT_PART_RE.test(name) ||
    XLSX_DRAWING_CHART_RE.test(name) ||
    XLSX_THREADED_COMMENT_RE.test(name) ||
    XLSX_PIVOT_CACHE_RE.test(name) ||
    XLSX_TABLE_RE.test(name) ||
    XLSX_PERSONS_RE.test(name) ||
    CUSTOM_XML_PART_RE.test(name) ||
    DOC_PROPS_RE.test(name) ||
    /\.rels$/i.test(name)
  )
}

function indexOfOpenTag(hay: string, openPrefix: string): number {
  let pos = hay.indexOf(openPrefix)
  while (pos !== -1) {
    const ch = hay.charCodeAt(pos + openPrefix.length)
    if (ch === 62 || ch === 47 || ch <= 32) break
    pos = hay.indexOf(openPrefix, pos + openPrefix.length)
  }
  return pos
}

interface PartRecord {
  partPath: string
  xml: string
  modified?: boolean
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
    const res = scrubXmlElementAttrs(decodeOfficeXml(raw), tagPattern, attrs)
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
    const xml = decodeOfficeXml(raw)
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

/** Raw `name` values of `<sheet>` tags. A tag region that fails once is never rescanned. */
function xmlSheetNames(xml: string): string[] {
  const names: string[] = []
  const openRe = /<(?:[A-Za-z_][\w.-]*:)?sheet\b/g
  const nameRe = /[^>]*\bname=(?:"([^"]*)"|'([^']*)')/y
  for (let m = openRe.exec(xml); m; m = openRe.exec(xml)) {
    nameRe.lastIndex = openRe.lastIndex
    const hit = nameRe.exec(xml)
    if (hit) {
      names.push(hit[1] ?? hit[2] ?? "")
      openRe.lastIndex = nameRe.lastIndex
    } else {
      const tagEnd = xml.indexOf(">", openRe.lastIndex)
      if (tagEnd < 0) break
      openRe.lastIndex = tagEnd
    }
  }
  return names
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
  const xml = decodeOfficeXml(archive[wbKey])
  // Seed non-redacted sheet names to avoid collisions when sanitizing redacted ones.
  for (const rawName of xmlSheetNames(xml)) {
    const n = unescapeXml(rawName)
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

function createChunkCollector() {
  const chunks: string[] = []
  let cur = 0
  return {
    push(val: string) {
      if (chunks.length > 0) {
        chunks.push("\n\n")
        cur += 2
      }
      const start = cur
      chunks.push(val)
      cur += val.length
      return { start, end: cur }
    },
    empty() {
      return { start: cur, end: cur }
    },
    join: () => chunks.join(""),
  }
}

const NUMERIC_VALUE_BODY_RE = /\s*(\d{10}|\d{12})\s*<\/((?:[A-Za-z_][\w.-]*:)?)v>/y

/**
 * Returns the start of the cell still open at `at` for a namespace prefix, or -1.
 * Offsets must not decrease between calls, so all calls together read `xml` once.
 */
function openCellFinder(xml: string): (prefix: string, at: number) => number {
  const cellTagRe = /<(?:((?:[A-Za-z_][\w.-]*:)?)c(?=[\0- >])|\/((?:[A-Za-z_][\w.-]*:)?)c>)/g
  const open = new Map<string, number>()
  let next = cellTagRe.exec(xml)
  return (prefix, at) => {
    for (; next && next.index < at; next = cellTagRe.exec(xml)) {
      if (next[1] === undefined) open.delete(next[2] as string)
      else open.set(next[1], next.index)
    }
    return open.get(prefix) ?? -1
  }
}

const isTagNameEnd = (c: number): boolean => c <= 32 || c === 62

async function redactXlsxNumericPiiCells(
  xml: string,
  redactFn: TextRedactor,
): Promise<{ xml: string; redactions: Redaction[] }> {
  if (!TEN_DIGITS_RE.test(xml)) return { xml, redactions: [] }
  const cands: Array<{
    s: number
    e: number
    p: string
    a: string
    ht: boolean
    inn: string
    vi: number
    vl: number
    d: string
  }> = []
  let findOpenCell: ReturnType<typeof openCellFinder> | undefined
  const findCloseTag = closeTagFinder(xml)
  const formulas = new Map<string, number>()
  const nextValueTag = openTagFinder(xml, /<((?:[A-Za-z_][\w.-]*:)?)v(?=[\s>])/g)
  let lastCellEnd = -1
  let rejectedCell = -1
  let bodyGt = -1
  let body: RegExpExecArray | null = null
  for (let tag = nextValueTag(0); tag; ) {
    const { name: p, start: vStart, gt } = tag
    if (bodyGt !== gt) {
      bodyGt = gt
      NUMERIC_VALUE_BODY_RE.lastIndex = gt + 1
      body = NUMERIC_VALUE_BODY_RE.exec(xml)
    }
    if (body?.[2] !== p) {
      tag = nextValueTag(vStart + 1)
      continue
    }
    const vEnd = gt + 1 + body[0].length
    tag = nextValueTag(vEnd)

    // Usually the value directly follows its cell's open tag; walk the cell tags only for the rest.
    let cStart = xml.lastIndexOf("<", vStart - 1)
    let nameEnd = cStart + p.length + 2
    if (!(xml.startsWith(`<${p}c`, cStart) && isTagNameEnd(xml.charCodeAt(nameEnd)))) {
      findOpenCell ??= openCellFinder(xml)
      cStart = findOpenCell(p, vStart)
      if (cStart === -1) continue
      nameEnd = cStart + p.length + 2
    }
    if (cStart < lastCellEnd || cStart === rejectedCell) continue
    const cOpenEnd = xml.indexOf(">", nameEnd)
    if (cOpenEnd >= vStart) continue
    // From here the verdict is the same for every value in the cell, so read it once.
    rejectedCell = cStart
    if (xml.charCodeAt(cOpenEnd - 1) === 47) continue
    const cClose = findCloseTag(`${p}c`, vEnd)
    if (cClose === -1) continue
    const a = xml.slice(nameEnd, cOpenEnd)
    const tm = CELL_T_ATTR_RE.exec(a)
    const ct = (tm?.[1] ?? tm?.[2] ?? "").toLowerCase()
    if (ct !== "" && ct !== "n") continue
    // Unclosed cells share a close tag, so a formula found once also rejects the next ones.
    if ((formulas.get(p) ?? -1) > cOpenEnd) continue
    const inn = xml.slice(cOpenEnd + 1, cClose)
    const formulaAt = indexOfOpenTag(inn, `<${p}f`)
    if (formulaAt !== -1) {
      formulas.set(p, cOpenEnd + 1 + formulaAt)
      continue
    }
    lastCellEnd = cClose + p.length + 4
    cands.push({
      s: cStart,
      e: lastCellEnd,
      p,
      a,
      ht: Boolean(tm),
      inn,
      vi: vStart - (cOpenEnd + 1),
      vl: vEnd - vStart,
      d: body[1] ?? "",
    })
  }
  if (cands.length === 0) return { xml, redactions: [] }
  const results = await redactBatchedStrings(
    cands.map((c) => c.d),
    redactFn,
  )
  const redactions: Redaction[] = []
  const patches: RawPatch[] = []
  for (let i = 0; i < cands.length; i++) {
    const hit = results[i]
    if (!hit) continue
    const c = cands[i]
    if (!c) continue
    redactions.push(...hit.redactions)
    const na = c.ht ? c.a.replace(CELL_T_ATTR_RE, 't="inlineStr"') : `${c.a} t="inlineStr"`
    const ni = `${c.inn.slice(0, c.vi)}<${c.p}is><${c.p}t>${escapeXml(hit.text)}</${c.p}t></${c.p}is>${c.inn.slice(c.vi + c.vl)}`
    patches.push({ start: c.s, end: c.e, replacement: `<${c.p}c${na}>${ni}</${c.p}c>` })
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

function extractOfficeMetadata(
  archive: Record<string, Uint8Array>,
  readOnly = false,
): {
  metadata: Record<string, string>
  cleared: string[]
  updatedArchive: Record<string, Uint8Array>
} {
  const metadata: Record<string, string> = {}
  const cleared: string[] = []
  const updatedArchive: Record<string, Uint8Array> = readOnly ? archive : { ...archive }

  const targets: ReadonlyArray<[string, readonly string[]]> = [
    ["docprops/core.xml", CORE_META_TAGS],
    ["docprops/app.xml", APP_META_TAGS],
    ["docprops/custom.xml", CUSTOM_META_TAGS],
  ]
  for (const [pathLower, tags] of targets) {
    const key = Object.keys(archive).find((k) => k.toLowerCase() === pathLower)
    if (key && archive[key]) {
      const rawXml = decodeOfficeXml(archive[key])
      const res = scrubXmlMetadata(rawXml, tags)
      Object.assign(metadata, res.found)
      cleared.push(...res.cleared)
      if (!readOnly && res.xml !== rawXml) updatedArchive[key] = encodeUtf8(res.xml)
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
  const sorted =
    redactions.length > 1 ? [...redactions].sort((a, b) => a.start - b.start) : redactions
  let redStart = 0

  for (const part of parts) {
    const offs = part.containerOffsets
    if (offs.length === 0) continue
    const firstOff = offs[0]
    const lastOff = offs[offs.length - 1]
    if (!firstOff || !lastOff || lastOff.end <= firstOff.start) continue
    const partStart = firstOff.start
    const partEnd = lastOff.end
    while (redStart < sorted.length && (sorted[redStart] as Redaction).end <= partStart) redStart++
    let pm: Map<number, TextReplacementSpan[]> | undefined
    let cs = 0
    for (let ri = redStart; ri < sorted.length; ri++) {
      const r = sorted[ri] as Redaction
      if (r.start >= partEnd) break
      while (cs < offs.length && (offs[cs] as { start: number; end: number }).end <= r.start) cs++
      for (let i = cs; i < offs.length; i++) {
        const rg = offs[i] as { start: number; end: number }
        if (rg.start >= r.end) break
        const ls = Math.max(0, r.start - rg.start)
        const le = Math.min(rg.end - rg.start, r.end - rg.start)
        if (le <= ls) continue
        if (!pm) {
          pm = new Map()
          byPart.set(part.partPath, pm)
        }
        let list = pm.get(i)
        if (!list) {
          list = []
          pm.set(i, list)
        }
        list.push({ start: ls, end: le, replacement: r.replacement })
      }
    }
  }
  return byPart
}

async function restoreContainers(
  xml: string,
  containers: readonly XmlTextContainer[],
  restoreFn: TextRestorer,
  cache: Map<string, string> = new Map(),
): Promise<{ xml: string; restoredCount: number }> {
  const replacements = new Map<number, TextReplacementSpan[]>()
  let restoredCount = 0
  for (let i = 0; i < containers.length; i++) {
    const container = containers[i]
    if (!container || !container.text.includes("[") || !container.text.includes("]")) continue
    PLACEHOLDER_RE.lastIndex = 0
    const spans: TextReplacementSpan[] = []
    let m: RegExpExecArray | null = PLACEHOLDER_RE.exec(container.text)
    while (m !== null) {
      const token = m[0]
      let restored = cache.get(token)
      if (restored === undefined) {
        restored = await restoreFn(token)
        cache.set(token, restored)
      }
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

export function extractDocx(bytes: Uint8Array | OfficeArchive): ExtractedFile {
  const archive = unzipSafely(bytes, (n) => DOCX_TEXT_PART_RE.test(n) || DOC_PROPS_RE.test(n))
  const sections: ExtractedSection[] = []

  for (const partPath of listDocxTextParts(Object.keys(archive))) {
    const raw = archive[partPath]
    if (!raw) continue
    pushSection(
      sections,
      partPath,
      partPath.replace(/^word\//i, "").replace(/\.xml$/i, ""),
      extractDocxPartContainers(decodeOfficeXml(raw)).map((c) => c.text),
    )
  }

  const { metadata } = extractOfficeMetadata(archive, true)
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
  bytes: Uint8Array | OfficeArchive,
  redactFn: TextRedactor,
): Promise<OfficeRedactResult> {
  const officeArchive = openOfficeArchive(bytes)
  const origArchive = officeArchive.read(isDocxRedactPart)
  const { metadata, cleared: metadataCleared, updatedArchive } = extractOfficeMetadata(origArchive)
  const arch = updatedArchive
  const metaVals = Object.values(metadata)
  const peopleRes = scrubOfficeAttrsByPattern(
    arch,
    /^word\/people\.xml$/i,
    "w15:person",
    ["w15:author"],
    "w15:author",
  )
  metadataCleared.push(...peopleRes.cleared)
  metaVals.push(...peopleRes.stripped)

  const parts: PartRecord[] = []
  const collector = createChunkCollector()

  for (const partPath of listDocxTextParts(Object.keys(arch))) {
    const raw = arch[partPath]
    if (!raw) continue
    const rawXml = decodeOfficeXml(raw)
    const { xml, stripped } = scrubDocxReviewAuthors(rawXml)
    if (stripped.length > 0) {
      metadataCleared.push(`${partPath}:w:author`)
      metaVals.push(...stripped)
    }
    const containers = extractDocxPartContainers(xml)
    const containerOffsets = containers.map((c) =>
      c.text.length === 0 ? collector.empty() : collector.push(c.text),
    )
    parts.push({ partPath, xml, modified: xml !== rawXml, containers, containerOffsets })
  }

  const combinedText = collector.join()
  const result = await redactFn(combinedText)
  const replacementsByPart = mapRedactionsToPartContainers(parts, result.redactions)

  for (const part of parts) {
    const pm = replacementsByPart.get(part.partPath)
    let nextXml = pm ? applyXmlContainerReplacements(part.xml, part.containers, pm) : part.xml
    if (nextXml.includes("<w:instrText")) {
      const instr = await redactXmlLeafElements(nextXml, redactFn, /^w:instrText$/)
      if (instr.originalValues.length > 0) {
        nextXml = instr.xml
        metadataCleared.push(`${part.partPath}:w:instrText`)
        metaVals.push(...instr.originalValues)
      }
    }
    const attrRes = await redactXmlAttributes(nextXml, DOCX_ATTR_SPECS, redactFn)
    if (attrRes.originalValues.length > 0) {
      nextXml = attrRes.xml
      for (const tag of attrRes.matchedTags) metadataCleared.push(`${part.partPath}:${tag}`)
      metaVals.push(...attrRes.originalValues)
    }
    if (/^word\/charts\/chart\d+\.xml$/i.test(part.partPath)) {
      const chartRes = await redactXmlLeafElements(nextXml, redactFn, /^(?:c:)?v$/i)
      if (chartRes.originalValues.length > 0) {
        nextXml = chartRes.xml
        metadataCleared.push(`${part.partPath}:c:v`)
        metaVals.push(...chartRes.originalValues)
      }
    }
    if (part.modified || nextXml !== part.xml) arch[part.partPath] = encodeUtf8(nextXml)
  }

  for (const res of [
    await redactOfficePartsByPattern(arch, CUSTOM_XML_PART_RE, redactFn, { tagSuffix: "" }),
    await redactOfficePartsByPattern(arch, /\.rels$/i, redactFn, {
      attrs: RELS_ATTR_SPECS,
      tagSuffix: "Target",
    }),
  ]) {
    metadataCleared.push(...res.cleared)
    metaVals.push(...res.originalValues)
  }

  return {
    bytes: officeArchive.repack(collectModifiedEntries(origArchive, arch)),
    extractedText: combinedText,
    redactedText: result.text,
    totalRedactions: result.redactions.length,
    counts: countByLabel(result.redactions),
    redactions: result.redactions,
    map: result.map,
    metadataCleared,
    metadataValues: metaVals,
    warnings: [],
  }
}

export async function restoreDocx(
  bytes: Uint8Array | OfficeArchive,
  restoreFn: TextRestorer,
): Promise<{ bytes: Uint8Array; restoredCount: number }> {
  const officeArchive = openOfficeArchive(bytes)
  const readable = officeArchive.read((name) => DOCX_TEXT_PART_RE.test(name))
  const modified: Record<string, Uint8Array> = Object.create(null)
  const cache = new Map<string, string>()
  let restoredCount = 0

  for (const partPath of listDocxTextParts(Object.keys(readable))) {
    const raw = readable[partPath]
    if (!raw) continue
    const xml = decodeOfficeXml(raw)
    if (!xml.includes("[") || !xml.includes("]")) continue
    const res = await restoreContainers(xml, extractDocxPartContainers(xml), restoreFn, cache)
    if (res.restoredCount > 0) {
      modified[partPath] = encodeUtf8(res.xml)
      restoredCount += res.restoredCount
    }
  }

  return { bytes: officeArchive.repack(modified), restoredCount }
}

const STR_CELL_TYPE_RE = /\bt=(["'])str\1/

/** Content span of the first complete `<v>` inside one cell. */
function cachedValueSpan(cell: string, pfx: string): { start: number; end: number } | null {
  const openPrefix = `<${pfx}v`
  for (let at = cell.indexOf(openPrefix); at !== -1; ) {
    const nameEnd = at + openPrefix.length
    const next = cell.charCodeAt(nameEnd)
    let resume = nameEnd
    if (next === 62 || next <= 32) {
      const gt = cell.indexOf(">", nameEnd)
      if (gt === -1) return null
      if (cell.charCodeAt(gt - 1) !== 47) {
        const end = cell.indexOf(`</${pfx}v>`, gt + 1)
        return end === -1 ? null : { start: gt + 1, end }
      }
      resume = gt
    }
    at = cell.indexOf(openPrefix, resume)
  }
  return null
}

function extractXlsxCachedFormulaStrings(
  xml: string,
): Array<{ contentStart: number; contentEnd: number; text: string }> {
  const out: Array<{ contentStart: number; contentEnd: number; text: string }> = []
  const findCloseTag = closeTagFinder(xml)
  const nextCell = openTagFinder(xml, /<((?:[A-Za-z_][\w.-]*:)?)c\b/g)
  let cell: XmlOpenTag | null = null
  let pos = 0
  let scannedTo = 0
  for (const { index: literalAt } of xml.matchAll(/"str"|'str'/g)) {
    if (literalAt < pos) continue
    // An open tag holding the literal starts after the last `>` or `/` before it.
    let i = literalAt - 1
    while (i >= scannedTo && xml[i] !== ">" && xml[i] !== "/") i--
    if (i >= scannedTo) pos = Math.max(pos, i + 1)
    scannedTo = literalAt
    if (!cell || cell.start < pos) cell = nextCell(pos)
    if (!cell) break
    const { name: pfx, start, gt }: XmlOpenTag = cell
    if (start > literalAt) continue
    pos = gt + 1
    if (!STR_CELL_TYPE_RE.test(xml.slice(start + pfx.length + 2, gt))) continue
    const closeCellIdx = findCloseTag(`${pfx}c`, pos)
    if (closeCellIdx === -1) continue
    const value = cachedValueSpan(xml.slice(pos, closeCellIdx), pfx)
    if (value) {
      const contentStart = pos + value.start
      const contentEnd = pos + value.end
      out.push({
        contentStart,
        contentEnd,
        text: unescapeXml(xml.slice(contentStart, contentEnd)),
      })
    }
    pos = closeCellIdx + pfx.length + 4
  }
  if (["<f", ":f", "Header", "Footer"].some((part) => xml.includes(part))) {
    const nextTag = openTagFinder(
      xml,
      /<((?:[A-Za-z_][\w.-]*:)?(?:f|(?:odd|even|first)(?:Header|Footer)))(?=[\s>])/g,
    )
    for (let tag = nextTag(0); tag; ) {
      const contentStart = tag.gt + 1
      const contentEnd = findCloseTag(tag.name, contentStart)
      if (contentEnd === -1) {
        tag = nextTag(contentStart)
        continue
      }
      const rawContent = xml.slice(contentStart, contentEnd)
      if (rawContent.trim().length > 0) {
        out.push({ contentStart, contentEnd, text: unescapeXml(rawContent) })
      }
      tag = nextTag(contentEnd + tag.name.length + 3)
    }
  }
  if (out.length > 1) out.sort((a, b) => a.contentStart - b.contentStart)
  return out
}

export function extractXlsx(bytes: Uint8Array | OfficeArchive): ExtractedFile {
  const archive = unzipSafely(
    bytes,
    (n) =>
      n.toLowerCase() === "xl/sharedstrings.xml" ||
      XLSX_SHEET_PART_RE.test(n) ||
      XLSX_COMMENT_PART_RE.test(n) ||
      DOC_PROPS_RE.test(n),
  )
  const { sharedStrings, sheets, comments } = listXlsxParts(Object.keys(archive))
  const sections: ExtractedSection[] = []

  if (sharedStrings && archive[sharedStrings]) {
    pushSection(
      sections,
      sharedStrings,
      "sharedStrings",
      extractXmlTextContainers(decodeOfficeXml(archive[sharedStrings]), "si", ["t"], {
        allowPrefix: true,
      }).map((c) => c.text),
    )
  }

  for (const sheetPath of sheets) {
    const raw = archive[sheetPath]
    if (!raw) continue
    const xml = decodeOfficeXml(raw)
    const inlineTexts =
      xml.includes("<is") || xml.includes(":is")
        ? extractXmlTextContainers(xml, "is", ["t"], { allowPrefix: true }).map((c) => c.text)
        : []
    pushSection(
      sections,
      sheetPath,
      sheetPath.replace(/^xl\/worksheets\//i, "").replace(/\.xml$/i, ""),
      [...inlineTexts, ...extractXlsxCachedFormulaStrings(xml).map((f) => f.text)],
    )
  }

  for (const commentPath of comments) {
    const raw = archive[commentPath]
    if (!raw) continue
    pushSection(
      sections,
      commentPath,
      commentPath.replace(/^xl\//i, "").replace(/\.xml$/i, ""),
      extractXmlTextContainers(decodeOfficeXml(raw), "text", ["t"], { allowPrefix: true }).map(
        (c) => c.text,
      ),
    )
  }

  const { metadata } = extractOfficeMetadata(archive, true)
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
  bytes: Uint8Array | OfficeArchive,
  redactFn: TextRedactor,
): Promise<OfficeRedactResult> {
  const officeArchive = openOfficeArchive(bytes)
  const origArchive = officeArchive.read(isXlsxRedactPart)
  const { metadata, cleared: metadataCleared, updatedArchive } = extractOfficeMetadata(origArchive)
  const arch = updatedArchive
  const metaVals = Object.values(metadata)
  const { sharedStrings, sheets, comments } = listXlsxParts(Object.keys(arch))

  const parts: PartRecord[] = []
  const formulaByPart = new Map<
    string,
    Array<{ contentStart: number; contentEnd: number; start: number; end: number }>
  >()
  const collector = createChunkCollector()

  const addPart = (
    partPath: string,
    xml: string,
    containerTag: string,
    textTags: readonly string[] = ["t"],
    allowPrefix = true,
    modified = false,
  ) => {
    const containers = extractXmlTextContainers(xml, containerTag, textTags, { allowPrefix })
    const containerOffsets = containers.map((c) =>
      c.text.length === 0 ? collector.empty() : collector.push(c.text),
    )
    parts.push({ partPath, xml, modified, containers, containerOffsets })
  }

  if (sharedStrings && arch[sharedStrings])
    addPart(sharedStrings, decodeOfficeXml(arch[sharedStrings]), "si")

  for (const sp of sheets) {
    const raw = arch[sp]
    if (!raw) continue
    const xml = decodeOfficeXml(raw)
    if (xml.includes("<is") || xml.includes(":is")) addPart(sp, xml, "is")
    else parts.push({ partPath: sp, xml, containers: [], containerOffsets: [] })
    const fs = extractXlsxCachedFormulaStrings(xml)
    if (fs.length > 0) {
      formulaByPart.set(
        sp,
        fs.map((f) => ({
          contentStart: f.contentStart,
          contentEnd: f.contentEnd,
          ...collector.push(f.text),
        })),
      )
    }
  }

  for (const cp of comments) {
    const raw = arch[cp]
    if (!raw) continue
    const rawXml = decodeOfficeXml(raw)
    const aRes = scrubXmlMetadata(rawXml, ["author"])
    if (aRes.cleared.length > 0) {
      metadataCleared.push(`${cp}:author`)
      metaVals.push(...Object.values(aRes.found))
    }
    addPart(cp, aRes.xml, "text", ["t"], true, aRes.xml !== rawXml)
  }

  for (const name of Object.keys(arch)) {
    if (XLSX_DRAWING_CHART_RE.test(name) && arch[name]) {
      addPart(name, decodeOfficeXml(arch[name]), "a:p", ["a:t"], false)
    }
  }

  const combinedText = collector.join()
  const result = await redactFn(combinedText)
  const extraRedactions: Redaction[] = []
  const extraMap: Record<string, string> = {}
  const replacementsByPart = mapRedactionsToPartContainers(parts, result.redactions)
  const sortedReds =
    result.redactions.length > 1
      ? [...result.redactions].sort((a, b) => a.start - b.start)
      : result.redactions

  for (const part of parts) {
    const rawPatches: RawPatch[] = []
    const fEntries = formulaByPart.get(part.partPath)
    if (fEntries?.length && sortedReds.length > 0) {
      let rStart = 0
      for (const e of fEntries) {
        while (rStart < sortedReds.length && (sortedReds[rStart] as Redaction).end <= e.start) {
          rStart++
        }
        if (rStart >= sortedReds.length) break
        if ((sortedReds[rStart] as Redaction).start >= e.end) continue
        const hit = spliceRedactions(
          combinedText.slice(e.start, e.end),
          e.start,
          sortedReds,
          rStart,
        )
        if (hit)
          rawPatches.push({
            start: e.contentStart,
            end: e.contentEnd,
            replacement: escapeXml(hit.text),
          })
      }
    }

    const pm = replacementsByPart.get(part.partPath)
    if (pm && pm.size > 0) {
      rawPatches.push(...collectXmlContainerPatches(part.containers, pm, part.xml))
    }
    let nextXml = rawPatches.length > 0 ? applyRawPatches(part.xml, rawPatches) : part.xml

    if (XLSX_SHEET_PART_RE.test(part.partPath)) {
      const numRes = await redactXlsxNumericPiiCells(nextXml, redactFn)
      if (numRes.redactions.length > 0) {
        nextXml = numRes.xml
        extraRedactions.push(...numRes.redactions)
        for (const r of numRes.redactions) extraMap[r.replacement] = r.value
      }
      const fRes = await redactXmlAttributes(nextXml, XLSX_FILTER_ATTR_SPECS, redactFn)
      if (fRes.originalValues.length > 0) {
        nextXml = fRes.xml
        for (const tag of fRes.matchedTags) metadataCleared.push(`${part.partPath}:${tag}`)
        metaVals.push(...fRes.originalValues)
      }
    } else if (/^xl\/charts\/chart\d+\.xml$/i.test(part.partPath)) {
      const cRes = await redactXmlLeafElements(nextXml, redactFn, /^(?:c:)?v$/i)
      if (cRes.originalValues.length > 0) {
        nextXml = cRes.xml
        metadataCleared.push(`${part.partPath}:c:v`)
        metaVals.push(...cRes.originalValues)
      }
    }
    if (part.modified || nextXml !== part.xml) arch[part.partPath] = encodeUtf8(nextXml)
  }

  for (const res of [
    await redactOfficePartsByPattern(arch, XLSX_THREADED_COMMENT_RE, redactFn, {
      leafTagRe: /^(?:[A-Za-z_][\w.-]*:)?text$/i,
      tagSuffix: "text",
    }),
    await redactOfficePartsByPattern(arch, XLSX_PIVOT_CACHE_RE, redactFn, {
      attrs: XLSX_PIVOT_ATTR_SPECS,
      tagSuffix: "pivotCache",
    }),
    await redactOfficePartsByPattern(arch, XLSX_TABLE_RE, redactFn, {
      attrs: XLSX_TABLE_ATTR_SPECS,
      tagSuffix: "tableColumn",
    }),
    scrubOfficeAttrsByPattern(
      arch,
      XLSX_PERSONS_RE,
      "(?:[A-Za-z_][\\w.-]*:)?person",
      ["displayName", "userId"],
      "person",
    ),
    await redactOfficePartsByPattern(arch, CUSTOM_XML_PART_RE, redactFn, { tagSuffix: "" }),
    await redactXlsxWorkbook(arch, redactFn),
    await redactOfficePartsByPattern(arch, /\.rels$/i, redactFn, {
      attrs: RELS_ATTR_SPECS,
      tagSuffix: "Target",
    }),
  ]) {
    metadataCleared.push(...res.cleared)
    metaVals.push(...("stripped" in res ? res.stripped : res.originalValues))
  }

  const allRedactions = [...result.redactions, ...extraRedactions]
  return {
    bytes: officeArchive.repack(collectModifiedEntries(origArchive, arch)),
    extractedText: combinedText,
    redactedText: result.text,
    totalRedactions: allRedactions.length,
    counts: countByLabel(allRedactions),
    redactions: allRedactions,
    map: { ...result.map, ...extraMap },
    metadataCleared,
    metadataValues: metaVals,
    warnings: [],
  }
}

export async function restoreXlsx(
  bytes: Uint8Array | OfficeArchive,
  restoreFn: TextRestorer,
): Promise<{ bytes: Uint8Array; restoredCount: number }> {
  const officeArchive = openOfficeArchive(bytes)
  const readable = officeArchive.read(
    (name) =>
      name.toLowerCase() === "xl/sharedstrings.xml" ||
      XLSX_SHEET_PART_RE.test(name) ||
      XLSX_COMMENT_PART_RE.test(name),
  )
  const { sharedStrings, sheets, comments } = listXlsxParts(Object.keys(readable))
  const modified: Record<string, Uint8Array> = Object.create(null)
  const cache = new Map<string, string>()
  let restoredCount = 0

  const restorePart = async (partPath: string, containerTag: string) => {
    const raw = readable[partPath]
    if (!raw) return
    const xml = decodeOfficeXml(raw)
    if (!xml.includes("[") || !xml.includes("]")) return
    if (containerTag === "is" && !xml.includes("<is") && !xml.includes(":is")) return
    const containers = extractXmlTextContainers(xml, containerTag, ["t"], { allowPrefix: true })
    const res = await restoreContainers(xml, containers, restoreFn, cache)
    if (res.restoredCount > 0) {
      modified[partPath] = encodeUtf8(res.xml)
      restoredCount += res.restoredCount
    }
  }

  if (sharedStrings) await restorePart(sharedStrings, "si")
  for (const sheetPath of sheets) await restorePart(sheetPath, "is")
  for (const commentPath of comments) await restorePart(commentPath, "text")

  return { bytes: officeArchive.repack(modified), restoredCount }
}

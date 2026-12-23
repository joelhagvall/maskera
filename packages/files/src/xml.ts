import { deflateSync, type Unzipped } from "fflate"
import { inspectArchive, type OfficeArchive } from "./officeArchive"
import { crc32, deflateRawNative } from "./zipChecksum"

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: false })
const UTF8_ENCODER = new TextEncoder()

export function decodeUtf8(bytes: Uint8Array): string {
  return UTF8_DECODER.decode(bytes)
}

export function encodeUtf8(text: string): Uint8Array<ArrayBuffer> {
  return UTF8_ENCODER.encode(text) as Uint8Array<ArrayBuffer>
}

export function countByLabel(items: ReadonlyArray<{ label: string }>): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const r of items) counts[r.label] = (counts[r.label] ?? 0) + 1
  return counts
}

export interface RawPatch {
  start: number
  end: number
  replacement: string
}

export function applyRawPatches(text: string, patches: readonly RawPatch[]): string {
  if (patches.length === 0) return text
  const sorted = [...patches].sort((a, b) => b.start - a.start)
  const kept: RawPatch[] = []
  let lastStart = Number.POSITIVE_INFINITY
  for (const p of sorted) {
    if (p.end > lastStart) continue
    kept.push(p)
    lastStart = p.start
  }
  if (kept.length === 0) return text
  const parts: string[] = []
  let cursor = 0
  for (let i = kept.length - 1; i >= 0; i--) {
    const p = kept[i] as RawPatch
    if (p.start > cursor) parts.push(text.slice(cursor, p.start))
    if (p.replacement.length > 0) parts.push(p.replacement)
    cursor = p.end
  }
  if (cursor < text.length) parts.push(text.slice(cursor))
  return parts.join("")
}

export function unzipSafely(
  source: Uint8Array | OfficeArchive,
  entryFilter?: (name: string) => boolean,
): Unzipped {
  const zip = ArrayBuffer.isView(source) ? inspectArchive(source) : source
  return zip.read(entryFilter)
}

const XML_DECODER = new TextDecoder("utf-8", { fatal: true })
export function decodeOfficeXml(raw: Uint8Array): string {
  const text = XML_DECODER.decode(raw)
  if (text.includes("\0")) throw new Error("Unsupported XML encoding.")
  if (text.startsWith("<?xml")) {
    const end = text.indexOf("?>")
    if (end < 0 || end > 512) throw new Error("Invalid XML declaration.")
    const encoding = /\bencoding\s*=\s*['"]([^'"]+)['"]/iu.exec(text.slice(0, end))?.[1]
    if (encoding && encoding.toLowerCase() !== "utf-8") throw new Error("Unsupported XML encoding.")
  }
  return text
}

const PRECOMPRESSED_EXT_RE = /\.(?:png|jpe?g|gif|webp|zip|mp4|woff2)$/i

export function zipFiles(files: Record<string, Uint8Array>): Uint8Array<ArrayBuffer> {
  const names = Object.keys(files)
  const count = names.length
  const records: Array<{
    nameBytes: Uint8Array
    payload: Uint8Array
    crc: number
    expanded: number
    method: number
    offset: number
  }> = new Array(count)

  let localTotal = 0
  let cdTotal = 0
  for (let i = 0; i < count; i++) {
    const name = names[i] as string
    const data = files[name] as Uint8Array
    const nameBytes = UTF8_ENCODER.encode(name)
    const expanded = data.byteLength
    const crc = crc32(data)
    let method = 0
    let payload: Uint8Array = data
    if (expanded >= 64 && !PRECOMPRESSED_EXT_RE.test(name)) {
      const deflated = deflateRawNative(data, 1) ?? deflateSync(data, { level: 1 })
      if (deflated.byteLength > 0 && deflated.byteLength < expanded) {
        method = 8
        payload = deflated
      }
    }
    records[i] = { nameBytes, payload, crc, expanded, method, offset: localTotal }
    localTotal += 30 + nameBytes.byteLength + payload.byteLength
    cdTotal += 46 + nameBytes.byteLength
  }

  const out = new Uint8Array(localTotal + cdTotal + 22)
  const view = new DataView(out.buffer)
  let pos = 0

  for (let i = 0; i < count; i++) {
    const r = records[i] as (typeof records)[number]
    const nl = r.nameBytes.byteLength
    const cl = r.payload.byteLength
    view.setUint32(pos, 0x04034b50, true)
    view.setUint16(pos + 4, 20, true)
    view.setUint16(pos + 6, 0x0800, true)
    view.setUint16(pos + 8, r.method, true)
    view.setUint16(pos + 10, 0, true)
    view.setUint16(pos + 12, 0x0021, true)
    view.setUint32(pos + 14, r.crc, true)
    view.setUint32(pos + 18, cl, true)
    view.setUint32(pos + 22, r.expanded, true)
    view.setUint16(pos + 26, nl, true)
    view.setUint16(pos + 28, 0, true)
    pos += 30
    out.set(r.nameBytes, pos)
    pos += nl
    out.set(r.payload, pos)
    pos += cl
  }

  const cdOffset = pos
  for (let i = 0; i < count; i++) {
    const r = records[i] as (typeof records)[number]
    const nl = r.nameBytes.byteLength
    view.setUint32(pos, 0x02014b50, true)
    view.setUint16(pos + 4, 20, true)
    view.setUint16(pos + 6, 20, true)
    view.setUint16(pos + 8, 0x0800, true)
    view.setUint16(pos + 10, r.method, true)
    view.setUint16(pos + 12, 0, true)
    view.setUint16(pos + 14, 0x0021, true)
    view.setUint32(pos + 16, r.crc, true)
    view.setUint32(pos + 20, r.payload.byteLength, true)
    view.setUint32(pos + 24, r.expanded, true)
    view.setUint16(pos + 28, nl, true)
    view.setUint16(pos + 30, 0, true)
    view.setUint16(pos + 32, 0, true)
    view.setUint16(pos + 34, 0, true)
    view.setUint16(pos + 36, 0, true)
    view.setUint32(pos + 38, 0, true)
    view.setUint32(pos + 42, r.offset, true)
    pos += 46
    out.set(r.nameBytes, pos)
    pos += nl
  }

  view.setUint32(pos, 0x06054b50, true)
  view.setUint16(pos + 4, 0, true)
  view.setUint16(pos + 6, 0, true)
  view.setUint16(pos + 8, count, true)
  view.setUint16(pos + 10, count, true)
  view.setUint32(pos + 12, cdTotal, true)
  view.setUint32(pos + 16, cdOffset, true)
  view.setUint16(pos + 20, 0, true)
  return out
}

export function unescapeXml(value: string): string {
  if (!value.includes("&")) return value
  return value.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (m, e: string) => {
    if (e === "amp") return "&"
    if (e === "lt") return "<"
    if (e === "gt") return ">"
    if (e === "quot") return '"'
    if (e === "apos") return "'"
    if (e[0] === "#") {
      const hex = e[1] === "x" || e[1] === "X"
      const code = Number.parseInt(e.slice(hex ? 2 : 1), hex ? 16 : 10)
      return Number.isInteger(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : m
    }
    return m
  })
}

const ESCAPE_XML_SRC = "[&<>\"'\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f]"
const ESCAPE_XML_TEST_RE = new RegExp(ESCAPE_XML_SRC)
const ESCAPE_XML_RE = new RegExp(ESCAPE_XML_SRC, "g")
const XML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&apos;",
}

export function escapeXml(value: string): string {
  if (!ESCAPE_XML_TEST_RE.test(value)) return value
  return value.replace(ESCAPE_XML_RE, (ch) => XML_ESCAPES[ch] ?? "")
}

export interface XmlOpenTag {
  /** First capture group of the finder's regex. */
  name: string
  start: number
  /** Index of the closing `>`. */
  gt: number
}

/**
 * Finds open tags without `/` in their attributes. `openRe` is global and matches
 * from `<` through the tag name. The attribute lookahead only moves forward, so
 * unclosed tags cost O(N) in total where `<name[^>/]*>` costs O(N^2).
 */
export function openTagFinder(xml: string, openRe: RegExp): (from: number) => XmlOpenTag | null {
  let stop = -1
  return (from) => {
    openRe.lastIndex = from
    for (let m = openRe.exec(xml); m; m = openRe.exec(xml)) {
      const nameEnd = m.index + m[0].length
      if (stop < nameEnd) {
        stop = nameEnd
        while (stop < xml.length && xml[stop] !== ">" && xml[stop] !== "/") stop++
      }
      if (xml[stop] === ">") return { name: m[1] ?? "", start: m.index, gt: stop }
    }
    return null
  }
}

/**
 * Finds `</name>` at or after `from`, or -1. `from` must not decrease for a name.
 * A hit is reused until `from` passes it, and the first miss indexes the last close
 * tag of every name, so repeated questions never search the document again.
 */
export function closeTagFinder(xml: string): (name: string, from: number) => number {
  const hits = new Map<string, number>()
  let lastClose: Map<string, number> | null = null
  return (name, from) => {
    let at = hits.get(name) ?? -1
    if (at >= from) return at
    if (lastClose && (lastClose.get(name) ?? -1) < from) return -1
    at = xml.indexOf(`</${name}>`, from)
    if (at >= 0) hits.set(name, at)
    else if (!lastClose) {
      lastClose = new Map()
      for (const m of xml.matchAll(/<\/([^<>]*)>/g)) lastClose.set(m[1] as string, m.index)
    }
    return at
  }
}

export interface XmlTextNodeSpan {
  tagStart: number
  contentStart: number
  contentEnd: number
  openTag: string
  text: string
  combinedStart: number
  combinedEnd: number
}

export interface XmlRemovableTagSpan {
  start: number
  end: number
  combinedStart: number
  combinedEnd: number
}

export interface XmlTextContainer {
  text: string
  nodes: XmlTextNodeSpan[]
  removableTags?: XmlRemovableTagSpan[]
}

export interface TextReplacementSpan {
  start: number
  end: number
  replacement: string
}

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function isXmlNameChar(c: number): boolean {
  return (
    (c >= 97 && c <= 122) ||
    (c >= 65 && c <= 90) ||
    (c >= 48 && c <= 57) ||
    c === 58 ||
    c === 95 ||
    c === 45 ||
    c === 46
  )
}

function isXmlWs(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c === 13
}

/**
 * Strictly linear-time O(N) XML container/text-node scanner using `indexOf("<")`.
 * Handles XML comments (`<!--...-->`) and CDATA sections without regex
 * backtracking, avoiding ReDoS on malformed/unclosed tags and skipping
 * `openTag` allocations unless needed.
 */
export function extractXmlTextContainers(
  xml: string,
  containerTag: string,
  textTags: readonly string[],
  options?: {
    separatorTags?: Record<string, string>
    removableTags?: Record<string, string>
    allowPrefix?: boolean
  },
): XmlTextContainer[] {
  const sTags = options?.separatorTags ?? {}
  const rTags = options?.removableTags ?? {}
  const allowPrefix = options?.allowPrefix === true
  const textTagSet = new Set(textTags)
  const hasSep = Object.keys(sTags).length > 0
  const hasRem = Object.keys(rTags).length > 0

  const matchTag = (rawName: string): string => {
    if (!allowPrefix) return rawName
    const colon = rawName.indexOf(":")
    return colon >= 0 ? rawName.slice(colon + 1) : rawName
  }

  const containers: XmlTextContainer[] = []
  const stack: Array<{ nodes: XmlTextNodeSpan[]; rem: XmlRemovableTagSpan[]; text: string }> = []
  const len = xml.length
  let pos = 0
  const findCloseTag = closeTagFinder(xml)

  while (pos < len) {
    const lt = xml.indexOf("<", pos)
    if (lt < 0) break
    const nextCode = lt + 1 < len ? xml.charCodeAt(lt + 1) : 0

    // Skip comments, CDATA, PI, DOCTYPE in O(N).
    if (nextCode === 33) {
      if (xml.startsWith("<!--", lt)) {
        const end = xml.indexOf("-->", lt + 4)
        pos = end < 0 ? len : end + 3
        continue
      }
      if (xml.startsWith("<![CDATA[", lt)) {
        const end = xml.indexOf("]]>", lt + 9)
        pos = end < 0 ? len : end + 3
        continue
      }
      const gt = xml.indexOf(">", lt + 2)
      pos = gt < 0 ? len : gt + 1
      continue
    }
    if (nextCode === 63) {
      const end = xml.indexOf("?>", lt + 2)
      pos = end < 0 ? len : end + 2
      continue
    }

    const isClose = nextCode === 47 // '/'
    const nameStart = isClose ? lt + 2 : lt + 1
    let nameEnd = nameStart
    while (nameEnd < len && isXmlNameChar(xml.charCodeAt(nameEnd))) nameEnd++
    if (nameEnd === nameStart) {
      pos = lt + 1
      continue
    }

    const gt = xml.indexOf(">", nameEnd)
    if (gt < 0) break
    const afterNameCode = nameEnd < gt ? xml.charCodeAt(nameEnd) : 62
    const selfClose = !isClose && xml.charCodeAt(gt - 1) === 47
    if (afterNameCode !== 62 && !isXmlWs(afterNameCode) && !(selfClose && nameEnd === gt - 1)) {
      pos = gt + 1
      continue
    }

    const rawName = xml.slice(nameStart, nameEnd)
    const localName = matchTag(rawName)

    if (isClose) {
      if (localName === containerTag) {
        const f = stack.pop()
        if (f && f.nodes.length > 0) {
          containers.push({
            text: f.text,
            nodes: f.nodes,
            ...(f.rem.length > 0 ? { removableTags: f.rem } : {}),
          })
        }
      }
      pos = gt + 1
      continue
    }

    if (localName === containerTag) {
      if (!selfClose) stack.push({ nodes: [], rem: [], text: "" })
      pos = gt + 1
      continue
    }

    const top = stack[stack.length - 1]
    if (!top) {
      pos = gt + 1
      continue
    }

    if (textTagSet.has(localName)) {
      if (selfClose) {
        pos = gt + 1
        continue
      }
      const contentStart = gt + 1
      const closeIdx = findCloseTag(rawName, contentStart)
      if (closeIdx < 0) {
        pos = contentStart
        continue
      }
      const raw = xml.slice(contentStart, closeIdx)
      const text = unescapeXml(raw)
      const cs = top.text.length
      top.text += text
      top.nodes.push({
        tagStart: lt,
        contentStart,
        contentEnd: closeIdx,
        openTag: "",
        text,
        combinedStart: cs,
        combinedEnd: top.text.length,
      })
      pos = closeIdx + rawName.length + 3
      continue
    }

    if (hasRem && Object.hasOwn(rTags, localName)) {
      let tagEnd = gt + 1
      if (!selfClose) {
        const closeTag = `</${rawName}>`
        if (xml.startsWith(closeTag, tagEnd)) {
          tagEnd += closeTag.length
        } else {
          pos = gt + 1
          continue
        }
      }
      const cs = top.text.length
      top.text += rTags[localName] ?? ""
      top.rem.push({
        start: lt,
        end: tagEnd,
        combinedStart: cs,
        combinedEnd: top.text.length,
      })
      pos = tagEnd
      continue
    }

    if (hasSep && Object.hasOwn(sTags, localName)) {
      let tagEnd = gt + 1
      if (!selfClose) {
        const closeTag = `</${rawName}>`
        if (xml.startsWith(closeTag, tagEnd)) {
          tagEnd += closeTag.length
        } else {
          pos = gt + 1
          continue
        }
      }
      top.text += sTags[localName] ?? ""
      pos = tagEnd
      continue
    }

    pos = gt + 1
  }

  return containers
}

function ensurePreserveSpace(openTag: string, nextText: string): string {
  if (!nextText || !/^\s|\s$/.test(nextText) || openTag.includes("xml:space=")) return openTag
  return `${openTag.slice(0, -1)} xml:space="preserve">`
}

export function collectXmlContainerPatches(
  containers: readonly XmlTextContainer[],
  replacementsByContainer: ReadonlyMap<number, readonly TextReplacementSpan[]>,
  sourceXml?: string,
): RawPatch[] {
  const patches: RawPatch[] = []
  for (const [ci, spans] of replacementsByContainer.entries()) {
    const c = containers[ci]
    if (!c || spans.length === 0) continue
    const nodes = c.nodes
    const sorted = spans.length > 1 ? [...spans].sort((a, b) => a.start - b.start) : spans
    const editsByNode = new Map<number, Array<{ start: number; end: number; rep: string }>>()
    let ne = 0

    for (let s = 0; s < sorted.length; s++) {
      const sp = sorted[s]
      if (!sp || sp.end <= sp.start) continue
      while (ne < nodes.length && (nodes[ne] as XmlTextNodeSpan).combinedEnd <= sp.start) ne++
      let placed = false
      for (let n = ne; n < nodes.length; n++) {
        const node = nodes[n] as XmlTextNodeSpan
        if (node.combinedStart >= sp.end) break
        const os = Math.max(sp.start, node.combinedStart)
        const oe = Math.min(sp.end, node.combinedEnd)
        if (oe <= os) continue
        let list = editsByNode.get(n)
        if (!list) {
          list = []
          editsByNode.set(n, list)
        }
        list.push({
          start: os - node.combinedStart,
          end: oe - node.combinedStart,
          rep: placed ? "" : sp.replacement,
        })
        placed = true
      }
      if (c.removableTags) {
        for (const rt of c.removableTags) {
          const hit =
            rt.combinedEnd > rt.combinedStart
              ? rt.combinedEnd > sp.start && rt.combinedStart < sp.end
              : rt.combinedStart > sp.start && rt.combinedStart < sp.end
          if (hit) patches.push({ start: rt.start, end: rt.end, replacement: "" })
        }
      }
    }

    for (const [n, edits] of editsByNode.entries()) {
      const node = nodes[n] as XmlTextNodeSpan
      const orig = node.text
      const parts: string[] = []
      let cur = 0
      for (let i = 0; i < edits.length; i++) {
        const ed = edits[i] as { start: number; end: number; rep: string }
        if (ed.start < cur) continue
        if (ed.start > cur) parts.push(orig.slice(cur, ed.start))
        if (ed.rep.length > 0) parts.push(ed.rep)
        cur = ed.end
      }
      if (cur < orig.length) parts.push(orig.slice(cur))
      const nt = parts.join("")
      if (nt !== orig) {
        const openTag =
          node.openTag || (sourceXml ? sourceXml.slice(node.tagStart, node.contentStart) : "")
        patches.push({
          start: node.tagStart,
          end: node.contentEnd,
          replacement: `${ensurePreserveSpace(openTag, nt)}${escapeXml(nt)}`,
        })
      }
    }
  }
  return patches
}

export function applyXmlContainerReplacements(
  xml: string,
  containers: readonly XmlTextContainer[],
  replacementsByContainer: ReadonlyMap<number, readonly TextReplacementSpan[]>,
): string {
  return applyRawPatches(xml, collectXmlContainerPatches(containers, replacementsByContainer, xml))
}

const XML_REGEX_CACHE_MAX = 256
const xmlRegexCache = new Map<string, RegExp>()

function cachedXmlRegex(source: string, flags: string): RegExp {
  const key = `${flags}\0${source}`
  let re = xmlRegexCache.get(key)
  if (!re) {
    if (xmlRegexCache.size >= XML_REGEX_CACHE_MAX) xmlRegexCache.clear()
    re = new RegExp(source, flags)
    xmlRegexCache.set(key, re)
  }
  re.lastIndex = 0
  return re
}

/**
 * End of the last complete tag. `<tag[^>]*>` can only match up to here, so tag
 * regexes run on this prefix: an unclosed tail would otherwise rescan to the end
 * of the document from every `<`.
 */
const lastTagEnd = (xml: string): number => xml.lastIndexOf(">") + 1

export function scrubXmlMetadata(
  xml: string,
  tagNames: readonly string[],
): { xml: string; found: Record<string, string>; cleared: string[] } {
  const found: Record<string, string> = {}
  const cleared: string[] = []
  let nextXml = xml

  for (const tag of tagNames) {
    const closeToken = `</${tag}>`
    if (!nextXml.includes(closeToken)) continue
    const escaped = escapeRegexLiteral(tag)
    const openRe = cachedXmlRegex(`<${escaped}(?:\\s[^>]*)?>`, "g")
    let occurrence = 0
    const parts: string[] = []
    let cursor = 0
    let m: RegExpExecArray | null = openRe.exec(nextXml)
    while (m !== null) {
      const openStart = m.index
      const openEnd = openStart + m[0].length
      if (!m[0].endsWith("/>")) {
        const closeIdx = nextXml.indexOf(closeToken, openEnd)
        if (closeIdx < 0) break
        const inner = nextXml.slice(openEnd, closeIdx)
        const text = unescapeXml(inner).trim()
        if (text.length > 0) {
          found[occurrence === 0 ? tag : `${tag}#${occurrence + 1}`] = text
          cleared.push(tag)
          occurrence += 1
        }
        parts.push(nextXml.slice(cursor, openEnd), closeToken)
        cursor = closeIdx + closeToken.length
        openRe.lastIndex = cursor
      }
      m = openRe.exec(nextXml)
    }
    if (parts.length > 0) {
      parts.push(nextXml.slice(cursor))
      nextXml = parts.join("")
    }
  }

  return { xml: nextXml, found, cleared }
}

/** Clears specified attributes on every matching XML element (handling multiple attributes per tag). */
export function scrubXmlElementAttrs(
  xml: string,
  tagPattern: string,
  attrNames: readonly string[],
  collectValues = true,
): { xml: string; stripped: string[] } {
  const stripped: string[] = []
  const tagRe = cachedXmlRegex(`<${tagPattern}\\b[^>]*>`, "g")
  const attrRe = cachedXmlRegex(
    `(\\b(?:${attrNames.map(escapeRegexLiteral).join("|")})=)(?:"([^"]*)"|'([^']*)')`,
    "g",
  )
  const tagsEnd = lastTagEnd(xml)
  const next = xml.slice(0, tagsEnd).replace(tagRe, (tag) =>
    tag.replace(attrRe, (_m, open: string, dq: string | undefined, sq: string | undefined) => {
      const quote = dq !== undefined ? '"' : "'"
      if (collectValues) {
        const cleaned = unescapeXml(dq ?? sq ?? "").trim()
        if (cleaned) stripped.push(cleaned)
      }
      return `${open}${quote}${quote}`
    }),
  )
  return { xml: next + xml.slice(tagsEnd), stripped }
}

type RedactionLike = { start: number; end: number; value: string; replacement: string }

type RedactLike<R extends RedactionLike = RedactionLike> = (
  text: string,
) =>
  | Promise<{ text: string; redactions: readonly R[] }>
  | { text: string; redactions: readonly R[] }

export function spliceRedactions<R extends { start: number; end: number; replacement: string }>(
  val: string,
  base: number,
  sorted: readonly R[],
  rStart: number,
): { text: string; redactions: R[] } | null {
  const end = base + val.length
  let out = ""
  let c = 0
  let reds: R[] | null = null
  for (let j = rStart; j < sorted.length; j++) {
    const r = sorted[j]!
    if (r.start >= end) break
    const ls = Math.max(0, r.start - base)
    const le = Math.min(val.length, r.end - base)
    if (le <= ls || ls < c) continue
    out += val.slice(c, ls) + r.replacement
    c = le
    if (!reds) reds = []
    reds.push({ ...r, start: ls, end: le, value: val.slice(ls, le) })
  }
  return reds ? { text: out + val.slice(c), redactions: reds } : null
}

export async function redactBatchedStrings<R extends RedactionLike>(
  items: readonly string[],
  redactFn: RedactLike<R>,
): Promise<Array<{ text: string; redactions: R[] } | null>> {
  if (items.length === 0) return []
  const unique: string[] = []
  const seen = new Map<string, number>()
  const itemIdx = items.map((v) => {
    let u = seen.get(v)
    if (u === undefined) {
      u = unique.length
      seen.set(v, u)
      unique.push(v)
    }
    return u
  })

  const starts: number[] = []
  let cur = 0
  for (let i = 0; i < unique.length; i++) {
    if (i > 0) cur += 2
    starts.push(cur)
    cur += unique[i]!.length
  }

  const res = await redactFn(unique.join("\n\n"))
  if (res.redactions.length === 0) return items.map(() => null)

  const sorted =
    res.redactions.length > 1
      ? [...res.redactions].sort((a, b) => a.start - b.start)
      : res.redactions
  const uOut: Array<{ text: string; redactions: R[] } | null> = new Array(unique.length).fill(null)
  let rStart = 0
  for (let u = 0; u < unique.length; u++) {
    const st = starts[u]!
    while (rStart < sorted.length && sorted[rStart]!.end <= st) rStart++
    uOut[u] = spliceRedactions(unique[u]!, st, sorted, rStart)
  }
  return itemIdx.map((u) => uOut[u] ?? null)
}

export interface XmlAttributeRedactSpec {
  tag: string
  attr: string
  allowPrefix?: boolean
  filter?: (tag: string, value: string) => boolean
  decode?: (value: string) => string
  sanitize?: (redacted: string, original: string) => string
  renameTagTo?: string
}

export async function redactXmlAttributes(
  xml: string,
  specs: readonly XmlAttributeRedactSpec[],
  redactFn: RedactLike,
): Promise<{ xml: string; originalValues: string[]; matchedTags: string[] }> {
  const cands: Array<{
    spec: XmlAttributeRedactSpec
    tStart: number
    tName: string
    aStart: number
    aEnd: number
    q: string
    orig: string
    input: string
  }> = []

  const tags = xml.slice(0, lastTagEnd(xml))
  for (const spec of specs) {
    if (!xml.includes(spec.attr) || !xml.includes(spec.tag)) continue
    const usePrefix = Boolean(spec.allowPrefix) && xml.includes(`:${spec.tag}`)
    if (!usePrefix && !xml.includes(`<${spec.tag}`)) continue
    const tagPat = `${usePrefix ? "(?:[A-Za-z_][\\w.-]*:)?" : ""}${escapeRegexLiteral(spec.tag)}`
    const tagRe = cachedXmlRegex(`<(${tagPat})\\b[^>]*>`, "g")
    const attrRe = cachedXmlRegex(`\\b${escapeRegexLiteral(spec.attr)}=(?:"([^"]*)"|'([^']*)')`, "")
    let m: RegExpExecArray | null = tagRe.exec(tags)
    while (m !== null) {
      const fullTag = m[0]
      const am = attrRe.exec(fullTag)
      const rawVal = am?.[1] ?? am?.[2]
      if (am && rawVal) {
        const orig = unescapeXml(rawVal)
        if (orig.trim() && (!spec.filter || spec.filter(fullTag, orig))) {
          cands.push({
            spec,
            tStart: m.index,
            tName: m[1] ?? spec.tag,
            aStart: m.index + am.index,
            aEnd: m.index + am.index + am[0].length,
            q: am[1] !== undefined ? '"' : "'",
            orig,
            input: spec.decode ? spec.decode(orig) : orig,
          })
        }
      }
      m = tagRe.exec(tags)
    }
  }

  if (cands.length === 0) return { xml, originalValues: [], matchedTags: [] }
  const results = await redactBatchedStrings(
    cands.map((c) => c.input),
    redactFn,
  )
  const originalValues: string[] = []
  const matchedTags = new Set<string>()
  const patches: RawPatch[] = []

  for (let i = 0; i < cands.length; i++) {
    const hit = results[i]
    if (!hit) continue
    const c = cands[i]!
    for (const r of hit.redactions) originalValues.push(r.value)
    matchedTags.add(`${c.spec.tag}@${c.spec.attr}`)
    const val = c.spec.sanitize ? c.spec.sanitize(hit.text, c.orig) : hit.text
    patches.push({
      start: c.aStart,
      end: c.aEnd,
      replacement: `${c.spec.attr}=${c.q}${escapeXml(val)}${c.q}`,
    })
    if (c.spec.renameTagTo) {
      const pfx = c.tName.indexOf(":")
      patches.push({
        start: c.tStart + 1 + (pfx >= 0 ? pfx + 1 : 0),
        end: c.tStart + 1 + c.tName.length,
        replacement: c.spec.renameTagTo,
      })
    }
  }
  return { xml: applyRawPatches(xml, patches), originalValues, matchedTags: [...matchedTags] }
}

const EXACT_TAG_FILTER_RE = /^\^([A-Za-z_][\w:.-]*)\$$/

const ANY_LEAF_OPEN_RE = /<([A-Za-z_][\w:.-]*)(?=[\s>])/g

/**
 * Yields the content span of every `<name ...>text</name>` element without child
 * markup or `/` in its open tag.
 */
function* scanXmlLeaves(
  xml: string,
  exactTag?: string,
): Generator<{ name: string; start: number; end: number }> {
  const nextOpenTag = openTagFinder(
    xml,
    exactTag
      ? cachedXmlRegex(`<(${escapeRegexLiteral(exactTag)})(?=[\\s>])`, "g")
      : ANY_LEAF_OPEN_RE,
  )
  let nextLt = -1
  for (let tag = nextOpenTag(0); tag; ) {
    const { name, start, gt } = tag
    if (nextLt <= gt) {
      nextLt = xml.indexOf("<", gt + 1)
      if (nextLt < 0) return
    }
    const isLeaf = nextLt > gt + 1 && xml.startsWith(`</${name}>`, nextLt)
    if (isLeaf) yield { name, start: gt + 1, end: nextLt }
    tag = nextOpenTag(isLeaf ? nextLt + name.length + 3 : start + 1)
  }
}

export async function redactXmlLeafElements(
  xml: string,
  redactFn: RedactLike,
  tagFilterRe?: RegExp,
): Promise<{ xml: string; originalValues: string[] }> {
  const exactTag =
    tagFilterRe && !tagFilterRe.ignoreCase
      ? EXACT_TAG_FILTER_RE.exec(tagFilterRe.source)?.[1]
      : undefined
  if (exactTag && !xml.includes(`<${exactTag}`)) return { xml, originalValues: [] }
  const cands: Array<{ openEnd: number; len: number; text: string }> = []
  for (const { name, start, end } of scanXmlLeaves(xml, exactTag)) {
    const raw = xml.slice(start, end)
    if ((exactTag || !tagFilterRe || tagFilterRe.test(name)) && raw.trim()) {
      cands.push({ openEnd: start, len: raw.length, text: unescapeXml(raw) })
    }
  }
  if (cands.length === 0) return { xml, originalValues: [] }
  const results = await redactBatchedStrings(
    cands.map((c) => c.text),
    redactFn,
  )
  const originalValues: string[] = []
  const patches: RawPatch[] = []
  for (let i = 0; i < cands.length; i++) {
    const hit = results[i]
    if (!hit) continue
    const c = cands[i]!
    for (const r of hit.redactions) originalValues.push(r.value)
    patches.push({ start: c.openEnd, end: c.openEnd + c.len, replacement: escapeXml(hit.text) })
  }
  return { xml: applyRawPatches(xml, patches), originalValues }
}

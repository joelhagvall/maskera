import { type Unzipped, unzipSync, type Zippable, zipSync } from "fflate"

const MAX_ZIP_ENTRIES = 2_000
const MAX_ZIP_UNCOMPRESSED_BYTES = 100 * 1024 * 1024 // 100 MiB zip-bomb ceiling
const MAX_ZIP_COMPRESSION_RATIO = 200
const MIN_RATIO_CHECK_BYTES = 1024 * 1024 // 1 MiB threshold before ratio check applies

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

export function unzipSafely(bytes: Uint8Array, entryFilter?: (name: string) => boolean): Unzipped {
  let count = 0
  let total = 0
  const maxBytesErr = `Archive exceeds max allowed uncompressed size (${MAX_ZIP_UNCOMPRESSED_BYTES} bytes).`

  const files = unzipSync(bytes, {
    filter(file) {
      if (
        file.name.includes("\0") ||
        file.name.startsWith("/") ||
        file.name.startsWith("\\") ||
        file.name.split(/[\\/]/).includes("..")
      ) {
        throw new Error(`Archive contains unsafe entry path: ${file.name}`)
      }
      if (++count > MAX_ZIP_ENTRIES) {
        throw new Error(`Archive exceeds max allowed entry count (${MAX_ZIP_ENTRIES}).`)
      }
      total += file.originalSize
      if (total > MAX_ZIP_UNCOMPRESSED_BYTES) throw new Error(maxBytesErr)
      if (
        file.originalSize > MIN_RATIO_CHECK_BYTES &&
        file.originalSize > Math.max(file.size, 1) * MAX_ZIP_COMPRESSION_RATIO
      ) {
        throw new Error(
          `Archive entry exceeds max compression ratio (${MAX_ZIP_COMPRESSION_RATIO}:1).`,
        )
      }
      return entryFilter ? entryFilter(file.name) : true
    },
  })

  let actual = 0
  for (const data of Object.values(files)) {
    actual += data.byteLength
    if (actual > MAX_ZIP_UNCOMPRESSED_BYTES) throw new Error(maxBytesErr)
  }
  if (
    actual > MIN_RATIO_CHECK_BYTES &&
    actual > Math.max(bytes.byteLength, 1) * MAX_ZIP_COMPRESSION_RATIO
  ) {
    throw new Error(`Archive exceeds max decompression ratio (${MAX_ZIP_COMPRESSION_RATIO}:1).`)
  }
  return files
}

const PRECOMPRESSED_EXT_RE = /\.(?:png|jpe?g|gif|webp|zip|mp4|woff2)$/i

export function zipFiles(files: Record<string, Uint8Array>): Uint8Array<ArrayBuffer> {
  const entries: Zippable = {}
  for (const [name, data] of Object.entries(files)) {
    entries[name] = PRECOMPRESSED_EXT_RE.test(name) ? [data, { level: 0 }] : data
  }
  return zipSync(entries, { level: 1 }) as Uint8Array<ArrayBuffer>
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

const XML_SCAN_RE_CACHE = new Map<string, RegExp>()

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
  const simple = !xml.includes("<![CDATA[") && !xml.includes("<!--")
  const key = `${simple ? 1 : 0}${options?.allowPrefix ? 1 : 0}\0${containerTag}\0${textTags.join(",")}\0${Object.keys(sTags).join(",")}\0${Object.keys(rTags).join(",")}`
  let scanRe = XML_SCAN_RE_CACHE.get(key)
  if (!scanRe) {
    const pfx = options?.allowPrefix ? "(?:[A-Za-z_][\\w.-]*:)?" : ""
    const esc = (t: string) => `${pfx}${escapeRegexLiteral(t)}`
    const ec = esc(containerTag)
    const sepNames = [...Object.keys(sTags), ...Object.keys(rTags)]
    const sepAlt = sepNames.map(esc).join("|")
    const scAlt = [...textTags, ...sepNames].map(esc).join("|")
    const tAlt = textTags.map(esc).join("|")
    const parts = [
      `<(${ec})(?:\\s[^>]*)?>`,
      `<\\/(${ec})>`,
      `<(${scAlt})(?:\\s[^>]*)?\\/>`,
      `<(${tAlt})(\\s[^>]*)?>(${simple ? "[^<]*" : "[\\s\\S]*?"})<\\/\\4>`,
    ]
    if (sepAlt) parts.push(`<(${sepAlt})(?:\\s[^>]*)?><\\/\\7>`)
    scanRe = new RegExp(parts.join("|"), "g")
    if (XML_SCAN_RE_CACHE.size < 64) XML_SCAN_RE_CACHE.set(key, scanRe)
  }
  scanRe.lastIndex = 0

  const containers: XmlTextContainer[] = []
  const stack: Array<{ nodes: XmlTextNodeSpan[]; rem: XmlRemovableTagSpan[]; text: string }> = []
  let tok: RegExpExecArray | null = scanRe.exec(xml)
  while (tok !== null) {
    if (tok[1] !== undefined) {
      if (!tok[0].endsWith("/>")) stack.push({ nodes: [], rem: [], text: "" })
    } else if (tok[2] !== undefined) {
      const f = stack.pop()
      if (f && f.nodes.length > 0) {
        containers.push({
          text: f.text,
          nodes: f.nodes,
          ...(f.rem.length > 0 ? { removableTags: f.rem } : {}),
        })
      }
    } else if (tok[3] !== undefined || tok[7] !== undefined) {
      const top = stack[stack.length - 1]
      if (top) {
        let tag = tok[3] ?? tok[7] ?? ""
        if (options?.allowPrefix) {
          const ci = tag.indexOf(":")
          if (ci >= 0) tag = tag.slice(ci + 1)
        }
        if (Object.hasOwn(rTags, tag)) {
          const cs = top.text.length
          top.text += rTags[tag] ?? ""
          top.rem.push({
            start: tok.index,
            end: tok.index + tok[0].length,
            combinedStart: cs,
            combinedEnd: top.text.length,
          })
        } else if (sTags[tag]) top.text += sTags[tag]
      }
    } else if (tok[4] !== undefined) {
      const top = stack[stack.length - 1]
      if (top) {
        const openTag = `<${tok[4]}${tok[5] ?? ""}>`
        const raw = tok[6] ?? ""
        const text = unescapeXml(raw)
        const contentStart = tok.index + openTag.length
        const cs = top.text.length
        top.text += text
        top.nodes.push({
          tagStart: tok.index,
          contentStart,
          contentEnd: contentStart + raw.length,
          openTag,
          text,
          combinedStart: cs,
          combinedEnd: top.text.length,
        })
      }
    }
    tok = scanRe.exec(xml)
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
): RawPatch[] {
  const patches: RawPatch[] = []
  for (const [ci, spans] of replacementsByContainer.entries()) {
    const c = containers[ci]
    if (!c || spans.length === 0) continue
    const nodes = c.nodes
    const sorted = spans.length > 1 ? [...spans].sort((a, b) => a.start - b.start) : spans
    const nextTexts = nodes.map((n) => n.text)
    let ne = nodes.length - 1

    for (let s = sorted.length - 1; s >= 0; s--) {
      const sp = sorted[s]
      if (!sp || sp.end <= sp.start) continue
      while (ne + 1 < nodes.length && nodes[ne + 1]!.combinedStart < sp.end) ne++
      while (ne >= 0 && nodes[ne]!.combinedStart >= sp.end) ne--
      let ns = ne
      while (ns > 0 && nodes[ns - 1]!.combinedEnd > sp.start) ns--
      let placed = false
      for (let n = Math.max(0, ns); n <= ne; n++) {
        const node = nodes[n]!
        const os = Math.max(sp.start, node.combinedStart)
        const oe = Math.min(sp.end, node.combinedEnd)
        if (oe <= os) continue
        const cur = nextTexts[n] ?? ""
        nextTexts[n] =
          cur.slice(0, os - node.combinedStart) +
          (placed ? "" : sp.replacement) +
          cur.slice(oe - node.combinedStart)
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

    for (let n = 0; n < nodes.length; n++) {
      const node = nodes[n]!
      const nt = nextTexts[n]
      if (nt !== undefined && nt !== node.text) {
        patches.push({
          start: node.tagStart,
          end: node.contentEnd,
          replacement: `${ensurePreserveSpace(node.openTag, nt)}${escapeXml(nt)}`,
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
  return applyRawPatches(xml, collectXmlContainerPatches(containers, replacementsByContainer))
}

export function scrubXmlMetadata(
  xml: string,
  tagNames: readonly string[],
): { xml: string; found: Record<string, string>; cleared: string[] } {
  const found: Record<string, string> = {}
  const cleared: string[] = []
  let nextXml = xml

  for (const tag of tagNames) {
    const escaped = escapeRegexLiteral(tag)
    const re = new RegExp(`(<${escaped}(?:\\s[^>]*)?>)([\\s\\S]*?)(<\\/${escaped}>)`, "g")
    let occurrence = 0
    nextXml = nextXml.replace(re, (_match, open: string, inner: string, close: string) => {
      const text = unescapeXml(inner).trim()
      if (text.length > 0) {
        found[occurrence === 0 ? tag : `${tag}#${occurrence + 1}`] = text
        cleared.push(tag)
        occurrence += 1
      }
      return `${open}${close}`
    })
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
  const tagRe = new RegExp(`<${tagPattern}\\b[^>]*>`, "g")
  const attrRe = new RegExp(
    `(\\b(?:${attrNames.map(escapeRegexLiteral).join("|")})=)(?:"([^"]*)"|'([^']*)')`,
    "g",
  )
  const next = xml.replace(tagRe, (tag) =>
    tag.replace(attrRe, (_m, open: string, dq: string | undefined, sq: string | undefined) => {
      const quote = dq !== undefined ? '"' : "'"
      if (collectValues) {
        const cleaned = unescapeXml(dq ?? sq ?? "").trim()
        if (cleaned) stripped.push(cleaned)
      }
      return `${open}${quote}${quote}`
    }),
  )
  return { xml: next, stripped }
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

  for (const spec of specs) {
    if (!xml.includes(spec.attr) || (!spec.allowPrefix && !xml.includes(`<${spec.tag}`))) continue
    const tagPat = `${spec.allowPrefix ? "(?:[A-Za-z_][\\w.-]*:)?" : ""}${escapeRegexLiteral(spec.tag)}`
    const tagRe = new RegExp(`<(${tagPat})\\b[^>]*>`, "g")
    const attrRe = new RegExp(`\\b${escapeRegexLiteral(spec.attr)}=(?:"([^"]*)"|'([^']*)')`)
    let m: RegExpExecArray | null = tagRe.exec(xml)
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
      m = tagRe.exec(xml)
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

export async function redactXmlLeafElements(
  xml: string,
  redactFn: RedactLike,
  tagFilterRe?: RegExp,
): Promise<{ xml: string; originalValues: string[] }> {
  const leafRe = /<([A-Za-z_][\w:.-]*)(?:\s[^>/]*)?>([^<]+)<\/\1>/g
  const cands: Array<{ openEnd: number; len: number; text: string }> = []
  let m: RegExpExecArray | null = leafRe.exec(xml)
  while (m !== null) {
    const raw = m[2] ?? ""
    if ((!tagFilterRe || tagFilterRe.test(m[1] ?? "")) && raw.trim()) {
      cands.push({
        openEnd: m.index + m[0].indexOf(">") + 1,
        len: raw.length,
        text: unescapeXml(raw),
      })
    }
    m = leafRe.exec(xml)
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

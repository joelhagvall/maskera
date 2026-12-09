import { type Unzipped, unzipSync, zipSync } from "fflate"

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

export function unzipSafely(bytes: Uint8Array): Unzipped {
  let entryCount = 0
  let totalUncompressed = 0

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
      entryCount += 1
      if (entryCount > MAX_ZIP_ENTRIES) {
        throw new Error(`Archive exceeds max allowed entry count (${MAX_ZIP_ENTRIES}).`)
      }
      totalUncompressed += file.originalSize
      if (totalUncompressed > MAX_ZIP_UNCOMPRESSED_BYTES) {
        throw new Error(
          `Archive exceeds max allowed uncompressed size (${MAX_ZIP_UNCOMPRESSED_BYTES} bytes).`,
        )
      }
      if (
        file.originalSize > MIN_RATIO_CHECK_BYTES &&
        file.originalSize > Math.max(file.size, 1) * MAX_ZIP_COMPRESSION_RATIO
      ) {
        throw new Error(
          `Archive entry exceeds max compression ratio (${MAX_ZIP_COMPRESSION_RATIO}:1).`,
        )
      }
      return true
    },
  })

  let actualBytes = 0
  for (const data of Object.values(files)) {
    actualBytes += data.byteLength
    if (actualBytes > MAX_ZIP_UNCOMPRESSED_BYTES) {
      throw new Error(
        `Archive exceeds max allowed uncompressed size (${MAX_ZIP_UNCOMPRESSED_BYTES} bytes).`,
      )
    }
  }
  if (
    actualBytes > MIN_RATIO_CHECK_BYTES &&
    actualBytes > Math.max(bytes.byteLength, 1) * MAX_ZIP_COMPRESSION_RATIO
  ) {
    throw new Error(`Archive exceeds max decompression ratio (${MAX_ZIP_COMPRESSION_RATIO}:1).`)
  }

  return files
}

export function zipFiles(files: Record<string, Uint8Array>): Uint8Array<ArrayBuffer> {
  return zipSync(files as Unzipped, { level: 6 }) as Uint8Array<ArrayBuffer>
}

export function unescapeXml(value: string): string {
  return value.replace(
    /&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g,
    (match, entity: string) => {
      if (entity === "amp") return "&"
      if (entity === "lt") return "<"
      if (entity === "gt") return ">"
      if (entity === "quot") return '"'
      if (entity === "apos") return "'"
      if (entity.startsWith("#x") || entity.startsWith("#X")) {
        const code = Number.parseInt(entity.slice(2), 16)
        return Number.isInteger(code) && code >= 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : match
      }
      if (entity.startsWith("#")) {
        const code = Number.parseInt(entity.slice(1), 10)
        return Number.isInteger(code) && code >= 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : match
      }
      return match
    },
  )
}

export function escapeXml(value: string): string {
  let out = ""
  for (let i = 0; i < value.length; i++) {
    const ch = value[i] ?? ""
    const code = value.charCodeAt(i)
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) continue
    if (ch === "&") out += "&amp;"
    else if (ch === "<") out += "&lt;"
    else if (ch === ">") out += "&gt;"
    else if (ch === '"') out += "&quot;"
    else if (ch === "'") out += "&apos;"
    else out += ch
  }
  return out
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
  const sepTags = options?.separatorTags ?? {}
  const remTags = options?.removableTags ?? {}
  const cacheKey = `${options?.allowPrefix ? 1 : 0}\0${containerTag}\0${textTags.join(",")}\0${Object.keys(sepTags).join(",")}\0${Object.keys(remTags).join(",")}`
  let scanRe = XML_SCAN_RE_CACHE.get(cacheKey)
  if (!scanRe) {
    const pfx = options?.allowPrefix ? "(?:[A-Za-z_][\\w.-]*:)?" : ""
    const escapedContainer = `${pfx}${escapeRegexLiteral(containerTag)}`
    const sepTagNames = [...Object.keys(sepTags), ...Object.keys(remTags)]
    const sepAlt = sepTagNames.map((t) => `${pfx}${escapeRegexLiteral(t)}`).join("|")
    const allSelfClosing = [...textTags, ...sepTagNames]
      .map((t) => `${pfx}${escapeRegexLiteral(t)}`)
      .join("|")
    const textAlt = textTags.map((t) => `${pfx}${escapeRegexLiteral(t)}`).join("|")

    const scanParts = [
      `<(${escapedContainer})(?:\\s[^>]*)?>`,
      `<\\/(${escapedContainer})>`,
      `<(${allSelfClosing})(?:\\s[^>]*)?\\/>`,
      `<(${textAlt})(\\s[^>]*)?>([\\s\\S]*?)<\\/\\4>`,
    ]
    if (sepAlt) scanParts.push(`<(${sepAlt})(?:\\s[^>]*)?><\\/\\7>`)
    scanRe = new RegExp(scanParts.join("|"), "g")
    if (XML_SCAN_RE_CACHE.size < 64) XML_SCAN_RE_CACHE.set(cacheKey, scanRe)
  }
  scanRe.lastIndex = 0

  const stripPrefix = (tag: string): string => {
    if (!options?.allowPrefix) return tag
    const idx = tag.indexOf(":")
    return idx >= 0 ? tag.slice(idx + 1) : tag
  }

  interface Frame {
    nodes: XmlTextNodeSpan[]
    removableTags: XmlRemovableTagSpan[]
    combined: string
  }

  const containers: XmlTextContainer[] = []
  const stack: Frame[] = []
  let tok: RegExpExecArray | null = scanRe.exec(xml)
  while (tok !== null) {
    if (tok[1] !== undefined) {
      if (!tok[0].endsWith("/>")) stack.push({ nodes: [], removableTags: [], combined: "" })
    } else if (tok[2] !== undefined) {
      const frame = stack.pop()
      if (frame && frame.nodes.length > 0) {
        containers.push({
          text: frame.combined,
          nodes: frame.nodes,
          ...(frame.removableTags.length > 0 ? { removableTags: frame.removableTags } : {}),
        })
      }
    } else if (tok[3] !== undefined || tok[7] !== undefined) {
      const top = stack[stack.length - 1]
      const sepTag = stripPrefix(tok[3] ?? tok[7] ?? "")
      if (top) {
        if (Object.hasOwn(remTags, sepTag)) {
          const combinedStart = top.combined.length
          top.combined += remTags[sepTag] ?? ""
          top.removableTags.push({
            start: tok.index,
            end: tok.index + tok[0].length,
            combinedStart,
            combinedEnd: top.combined.length,
          })
        } else if (sepTags[sepTag]) {
          top.combined += sepTags[sepTag]
        }
      }
    } else if (tok[4] !== undefined) {
      const top = stack[stack.length - 1]
      if (top) {
        const openTag = `<${tok[4]}${tok[5] ?? ""}>`
        const rawContent = tok[6] ?? ""
        const unescaped = unescapeXml(rawContent)
        const tagStart = tok.index
        const contentStart = tagStart + openTag.length
        const contentEnd = contentStart + rawContent.length
        const combinedStart = top.combined.length
        top.combined += unescaped
        top.nodes.push({
          tagStart,
          contentStart,
          contentEnd,
          openTag,
          text: unescaped,
          combinedStart,
          combinedEnd: top.combined.length,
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

export function applyXmlContainerReplacements(
  xml: string,
  containers: readonly XmlTextContainer[],
  replacementsByContainer: ReadonlyMap<number, readonly TextReplacementSpan[]>,
): string {
  const rawPatches: RawPatch[] = []

  for (const [containerIndex, spans] of replacementsByContainer.entries()) {
    if (spans.length === 0) continue
    const container = containers[containerIndex]
    if (!container) continue

    const sortedSpans = [...spans].sort((a, b) => a.start - b.start)
    const nextNodeTexts = container.nodes.map((node) => node.text)

    for (let s = sortedSpans.length - 1; s >= 0; s--) {
      const span = sortedSpans[s]
      if (!span || span.end <= span.start) continue

      let placedReplacement = false
      for (let n = 0; n < container.nodes.length; n++) {
        const node = container.nodes[n]
        if (!node) continue
        const overlapStart = Math.max(span.start, node.combinedStart)
        const overlapEnd = Math.min(span.end, node.combinedEnd)
        if (overlapEnd <= overlapStart) continue

        const localStart = overlapStart - node.combinedStart
        const localEnd = overlapEnd - node.combinedStart
        const current = nextNodeTexts[n] ?? ""
        const insert = placedReplacement ? "" : span.replacement
        placedReplacement = true
        nextNodeTexts[n] = current.slice(0, localStart) + insert + current.slice(localEnd)
      }

      if (container.removableTags) {
        for (const rt of container.removableTags) {
          const overlaps =
            rt.combinedEnd > rt.combinedStart
              ? rt.combinedEnd > span.start && rt.combinedStart < span.end
              : rt.combinedStart > span.start && rt.combinedStart < span.end
          if (overlaps) rawPatches.push({ start: rt.start, end: rt.end, replacement: "" })
        }
      }
    }

    for (let n = 0; n < container.nodes.length; n++) {
      const node = container.nodes[n]
      const nextText = nextNodeTexts[n]
      if (!node || nextText === undefined || nextText === node.text) continue
      rawPatches.push({
        start: node.tagStart,
        end: node.contentEnd,
        replacement: `${ensurePreserveSpace(node.openTag, nextText)}${escapeXml(nextText)}`,
      })
    }
  }

  return applyRawPatches(xml, rawPatches)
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

type RedactLike = (
  text: string,
) =>
  | Promise<{ text: string; redactions: ReadonlyArray<{ value: string }> }>
  | { text: string; redactions: ReadonlyArray<{ value: string }> }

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
  const originalValues: string[] = []
  const matchedTags = new Set<string>()
  let nextXml = xml

  for (const spec of specs) {
    if (!nextXml.includes(spec.attr) || (!spec.allowPrefix && !nextXml.includes(`<${spec.tag}`))) {
      continue
    }
    const tagPat = spec.allowPrefix
      ? `(?:[A-Za-z_][\\w.-]*:)?${escapeRegexLiteral(spec.tag)}`
      : escapeRegexLiteral(spec.tag)
    const attrEsc = escapeRegexLiteral(spec.attr)
    const tagRe = new RegExp(`<(${tagPat})\\b[^>]*>`, "g")
    const attrRe = new RegExp(`\\b${attrEsc}=(?:"([^"]*)"|'([^']*)')`)
    const patches: RawPatch[] = []

    let m: RegExpExecArray | null = tagRe.exec(nextXml)
    while (m !== null) {
      const fullTag = m[0]
      const matchedTagName = m[1] ?? spec.tag
      const am = attrRe.exec(fullTag)
      const rawVal = am?.[1] ?? am?.[2]
      if (rawVal) {
        const quote = am?.[1] !== undefined ? '"' : "'"
        const unescaped = unescapeXml(rawVal)
        if (unescaped.trim().length > 0 && (!spec.filter || spec.filter(fullTag, unescaped))) {
          const input = spec.decode ? spec.decode(unescaped) : unescaped
          const res = await redactFn(input)
          if (res.redactions.length > 0) {
            for (const r of res.redactions) originalValues.push(r.value)
            matchedTags.add(`${spec.tag}@${spec.attr}`)
            const finalVal = spec.sanitize ? spec.sanitize(res.text, unescaped) : res.text
            const attrRepl = `${spec.attr}=${quote}${escapeXml(finalVal)}${quote}`
            let updatedTag = fullTag.replace(attrRe, () => attrRepl)
            if (spec.renameTagTo) {
              const pfxIdx = matchedTagName.indexOf(":")
              const pfx = pfxIdx >= 0 ? matchedTagName.slice(0, pfxIdx + 1) : ""
              updatedTag = `<${pfx}${spec.renameTagTo}${updatedTag.slice(1 + matchedTagName.length)}`
            }
            patches.push({ start: m.index, end: m.index + fullTag.length, replacement: updatedTag })
          }
        }
      }
      m = tagRe.exec(nextXml)
    }

    nextXml = applyRawPatches(nextXml, patches)
  }

  return { xml: nextXml, originalValues, matchedTags: [...matchedTags] }
}

export async function redactXmlLeafElements(
  xml: string,
  redactFn: RedactLike,
  tagFilterRe?: RegExp,
): Promise<{ xml: string; originalValues: string[] }> {
  const originalValues: string[] = []
  const leafRe = /<([A-Za-z_][\w:.-]*)(?:\s[^>/]*)?>([^<]+)<\/\1>/g
  const patches: RawPatch[] = []

  let m: RegExpExecArray | null = leafRe.exec(xml)
  while (m !== null) {
    const tag = m[1] ?? ""
    const rawInner = m[2] ?? ""
    if ((!tagFilterRe || tagFilterRe.test(tag)) && rawInner.trim().length > 0) {
      const res = await redactFn(unescapeXml(rawInner))
      if (res.redactions.length > 0) {
        for (const r of res.redactions) originalValues.push(r.value)
        const openEnd = m.index + m[0].indexOf(">") + 1
        patches.push({
          start: openEnd,
          end: openEnd + rawInner.length,
          replacement: escapeXml(res.text),
        })
      }
    }
    m = leafRe.exec(xml)
  }

  return { xml: applyRawPatches(xml, patches), originalValues }
}

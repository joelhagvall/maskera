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

/**
 * Unzips an Office archive with zip-bomb limits on entry count and total
 * uncompressed byte size.
 */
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

  // Also verify actual inflated byte sizes and expansion ratio in case header sizes were spoofed.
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
    // Strip illegal XML 1.0 control chars (keep \t, \n, \r).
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
  /** Start offset of the opening tag `<tag ...>` in the full XML string. */
  tagStart: number
  /** End offset of the opening tag (right after `>`) in the full XML string. */
  contentStart: number
  /** Start offset of the closing tag `</tag>` in the full XML string. */
  contentEnd: number
  /** Opening tag text (`<w:t ...>`). */
  openTag: string
  /** Unescaped text content of this node. */
  text: string
  /** Character start in the container's combined text. */
  combinedStart: number
  /** Character end in the container's combined text. */
  combinedEnd: number
}

export interface XmlTextContainer {
  text: string
  nodes: XmlTextNodeSpan[]
}

export interface TextReplacementSpan {
  start: number
  end: number
  replacement: string
}

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/**
 * Extracts text containers (e.g. `<w:p>` paragraphs in DOCX or `<si>` shared
 * strings in XLSX) while tracking exact run boundaries so spans split across
 * multiple XML runs (`"An"` + `"na Lind"` + `"qvist"`) are matched whole and
 * rewritten back in place without breaking document formatting.
 */
export function extractXmlTextContainers(
  xml: string,
  containerTag: string,
  textTags: readonly string[],
  options?: { separatorTags?: Record<string, string> },
): XmlTextContainer[] {
  const escapedContainer = escapeRegexLiteral(containerTag)
  const sepTags = options?.separatorTags ?? {}
  const sepTagNames = Object.keys(sepTags)
  const sepAlt = sepTagNames.map(escapeRegexLiteral).join("|")
  const allSelfClosing = [...textTags, ...sepTagNames].map(escapeRegexLiteral).join("|")
  const textAlt = textTags.map(escapeRegexLiteral).join("|")

  // Stack-based scan handles nested containers (e.g. DOCX <w:p> inside
  // <w:txbxContent> inside an outer <w:p>) without truncating outer runs or
  // double-counting inner runs.
  const scanParts = [
    `<(${escapedContainer})(?:\\s[^>]*)?>`,
    `<\\/(${escapedContainer})>`,
    `<(${allSelfClosing})(?:\\s[^>]*)?\\/>`,
    `<(${textAlt})(\\s[^>]*)?>([\\s\\S]*?)<\\/\\4>`,
  ]
  if (sepAlt) {
    // Also match explicit empty separator pairs like `<w:br></w:br>` / `<w:tab></w:tab>`.
    scanParts.push(`<(${sepAlt})(?:\\s[^>]*)?><\\/\\7>`)
  }
  const scanRe = new RegExp(scanParts.join("|"), "g")

  interface Frame {
    nodes: XmlTextNodeSpan[]
    combined: string
  }

  const containers: XmlTextContainer[] = []
  const stack: Frame[] = []
  let tok: RegExpExecArray | null = scanRe.exec(xml)
  while (tok !== null) {
    if (tok[1] !== undefined) {
      if (!tok[0].endsWith("/>")) {
        stack.push({ nodes: [], combined: "" })
      }
    } else if (tok[2] !== undefined) {
      const frame = stack.pop()
      if (frame && frame.nodes.length > 0) {
        containers.push({ text: frame.combined, nodes: frame.nodes })
      }
    } else if (tok[3] !== undefined || tok[7] !== undefined) {
      const top = stack[stack.length - 1]
      const sepTag = tok[3] ?? tok[7] ?? ""
      const sepChar = sepTags[sepTag]
      if (top && sepChar) {
        top.combined += sepChar
      }
    } else if (tok[4] !== undefined) {
      const top = stack[stack.length - 1]
      if (top) {
        const tagName = tok[4]
        const attrs = tok[5] ?? ""
        const rawContent = tok[6] ?? ""
        const openTag = `<${tagName}${attrs}>`
        const unescaped = unescapeXml(rawContent)

        const tagStart = tok.index
        const contentStart = tagStart + openTag.length
        const contentEnd = contentStart + rawContent.length
        const combinedStart = top.combined.length
        top.combined += unescaped
        const combinedEnd = top.combined.length

        top.nodes.push({
          tagStart,
          contentStart,
          contentEnd,
          openTag,
          text: unescaped,
          combinedStart,
          combinedEnd,
        })
      }
    }
    tok = scanRe.exec(xml)
  }

  return containers
}

function ensurePreserveSpace(openTag: string, nextText: string): string {
  if (!nextText) return openTag
  const needsPreserve = /^\s|\s$/.test(nextText)
  if (!needsPreserve || openTag.includes("xml:space=")) return openTag
  return `${openTag.slice(0, -1)} xml:space="preserve">`
}

/**
 * Rewrites XML text nodes in place given character-offset replacements inside
 * each container's combined text. Preserves styling, attributes, and XML tags.
 */
export function applyXmlContainerReplacements(
  xml: string,
  containers: readonly XmlTextContainer[],
  replacementsByContainer: ReadonlyMap<number, readonly TextReplacementSpan[]>,
): string {
  interface RawPatch {
    start: number
    end: number
    replacement: string
  }

  const rawPatches: RawPatch[] = []

  for (const [containerIndex, spans] of replacementsByContainer.entries()) {
    if (spans.length === 0) continue
    const container = containers[containerIndex]
    if (!container) continue

    const sortedSpans = [...spans].sort((a, b) => a.start - b.start)
    // Build next text for each XML text node in this container.
    const nextNodeTexts = container.nodes.map((node) => node.text)

    // Process from right to left so offsets within each node stay valid.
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
    }

    for (let n = 0; n < container.nodes.length; n++) {
      const node = container.nodes[n]
      const nextText = nextNodeTexts[n]
      if (!node || nextText === undefined || nextText === node.text) continue
      const nextOpenTag = ensurePreserveSpace(node.openTag, nextText)
      rawPatches.push({
        start: node.tagStart,
        end: node.contentEnd,
        replacement: `${nextOpenTag}${escapeXml(nextText)}`,
      })
    }
  }

  if (rawPatches.length === 0) return xml
  rawPatches.sort((a, b) => b.start - a.start)
  let out = xml
  for (const patch of rawPatches) {
    out = out.slice(0, patch.start) + patch.replacement + out.slice(patch.end)
  }
  return out
}

/**
 * Extracts and clears sensitive metadata elements (e.g. `dc:creator`, `Company`)
 * from Office `docProps/core.xml` and `docProps/app.xml`.
 */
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
        const key = occurrence === 0 ? tag : `${tag}#${occurrence + 1}`
        found[key] = text
        cleared.push(tag)
        occurrence += 1
      }
      return `${open}${close}`
    })
  }

  return { xml: nextXml, found, cleared }
}

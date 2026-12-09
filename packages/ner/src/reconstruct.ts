import type { Detection } from "@maskera/core"
import { isWholeWord } from "./chunking"
import { DIGIT, type LabelMap, LETTER, nextCodePoint, prevCodePoint, WHITESPACE } from "./constants"

export interface RawToken {
  entity?: string
  entity_group?: string
  score: number
  index?: number
  word: string
  start?: number | null
  end?: number | null
}

const baseType = (entity: string) => entity.replace(/^[BI]-/, "")
const identity = (s: string): string => s
const pieceOf = (t: RawToken) => (t.word.startsWith("##") ? t.word.slice(2) : t.word.trimStart())

const MAX_PIECE_GAP = 32
const LABEL_WORD_TAIL = 25
const MAX_DECODED_TOKEN_CACHE = 65_536
const WIDENED_HOUSE_NUMBER = /\s+(?:nr\s+)?\d{1,4}(?::\d{1,5}|\s?[A-Da-d])?$/u
const STREET_ADDRESS_TAIL =
  /^(?:gata(?:n)?|väg(?:en)?|gränd(?:en)?|allé(?:n)?|torg(?:et)?|plan)\s+\p{N}/iu

/** Position-stable lowercase (preserves code-unit length for characters like Turkish İ). */
const safeLower = (s: string): string => {
  let out = ""
  for (const ch of s) {
    const lc = ch.toLowerCase()
    out += lc.length === ch.length ? lc : ch
  }
  return out
}

export function reconstruct(
  text: string,
  tokens: RawToken[],
  labelMap: LabelMap,
  minScore: number,
): Detection[] {
  if (tokens.length === 0) return []
  let lowerCache: string | null = null
  const getLower = () => {
    if (lowerCache === null) lowerCache = safeLower(text)
    return lowerCache
  }
  const out: Detection[] = []
  let cursor = 0
  let prevIndex: number | null = null
  let cursorExact = false
  let i = 0

  while (i < tokens.length) {
    const tok = tokens[i]
    if (!tok) {
      i++
      continue
    }
    const tag = tok.entity ?? tok.entity_group ?? ""
    if (!tag || tag === "O") {
      const nextCursor = advancePastToken(text, getLower, tok, cursor)
      cursorExact = nextCursor !== cursor
      cursor = nextCursor
      prevIndex = typeof tok.index === "number" ? tok.index : null
      i++
      continue
    }
    const base = baseType(tag)
    const group: RawToken[] = [tok]
    let j = i + 1
    const surfaceOf = (t: RawToken): string =>
      typeof t.start === "number" &&
      typeof t.end === "number" &&
      t.end > t.start &&
      t.word.includes("\uFFFD")
        ? text.slice(t.start, t.end).trim()
        : pieceOf(t)
    while (j < tokens.length) {
      const next = tokens[j]
      const prev = tokens[j - 1]
      if (!next || !prev) break
      const isBpeSubword =
        typeof prev.end === "number" &&
        typeof next.start === "number" &&
        (next.start === prev.end || (prev.start === next.start && prev.end === next.end)) &&
        !WHITESPACE.test(next.word[0] ?? "") &&
        LETTER.test(surfaceOf(prev)) &&
        LETTER.test(surfaceOf(next))
      const isSubword = next.word.startsWith("##") || isBpeSubword
      const nextTag = next.entity ?? next.entity_group ?? ""
      const contiguous = (next.index ?? j) === (prev.index ?? j - 1) + 1
      const continuesEntity = nextTag.startsWith("I-") && baseType(nextTag) === base
      const bridgesConnector =
        nextTag.startsWith("B-") && baseType(nextTag) === base && !LETTER.test(surfaceOf(prev))
      if (contiguous && (isSubword || continuesEntity || bridgesConnector)) {
        group.push(next)
        j++
      } else {
        break
      }
    }

    while (group.length > 0) {
      const tail = surfaceOf(group[group.length - 1] as RawToken)
      const keepHouseNumber =
        base === "ADR" &&
        DIGIT.test(tail) &&
        group.slice(0, -1).some((part) => LETTER.test(surfaceOf(part)))
      if (LETTER.test(tail) || keepHouseNumber) break
      group.pop()
    }
    while (group.length > 0 && !LETTER.test(surfaceOf(group[0] as RawToken))) group.shift()
    if (group.length === 0) {
      i = j
      continue
    }

    const avg = group.reduce((s, p) => s + p.score, 0) / group.length
    const joined = group.map(surfaceOf).join("")
    let located = false
    if (joined && avg >= minScore && LETTER.test(joined)) {
      const headIndex = group[0]?.index
      const adjacentToPrev =
        cursorExact &&
        prevIndex !== null &&
        typeof headIndex === "number" &&
        headIndex === prevIndex + 1
      const span =
        spanFromOffsets(group, text.length) ??
        locateGroup(text, text, group, cursor, false, adjacentToPrev) ??
        locateGroup(text, getLower(), group, cursor, true, adjacentToPrev)
      if (span) {
        located = true
        let start = span.start
        let end = span.end
        while (start < end && WHITESPACE.test(text[start] as string)) start++
        while (end > start && WHITESPACE.test(text[end - 1] as string)) end--
        if (start >= end) {
          i = j
          continue
        }
        while (start > 0) {
          const before = prevCodePoint(text, start)
          if (!LETTER.test(before)) break
          start -= before.length
        }
        if ((text[end] === "s" || text[end] === "S") && !LETTER.test(nextCodePoint(text, end + 1)))
          end++
        if (base === "ADR" && DIGIT.test(prevCodePoint(text, end))) {
          const cadastral = text.slice(end).match(/^:\d{1,5}(?=$|[^\p{L}\p{N}:])/u)?.[0]
          if (cadastral) {
            end += cadastral.length
          } else {
            const suffix = text.slice(end).match(/^(\s+[A-Da-d])(?=$|[^\p{L}\p{N}])/u)
            const suffixText = suffix?.[1]
            if (suffixText) end += suffixText.length
          }
        }
        if (base === "ADR" && LETTER.test(prevCodePoint(text, end))) {
          const houseNumber = text
            .slice(end)
            .match(/^(\s+(?:nr\s+)?\d{1,4}(?::\d{1,5}|\s?[A-Da-d])?)(?=$|[^\p{L}\p{N}:])/u)
          const houseText = houseNumber?.[1]
          if (houseText) end += houseText.length
        }
        for (;;) {
          const labelWord = text
            .slice(Math.max(start, end - LABEL_WORD_TAIL), end)
            .match(/[\s,;:(]{1,16}(?:org|orgnr|pnr|personnr|nr)\.?$/iu)
          if (!labelWord) break
          end -= labelWord[0].length
        }
        const soloFragment = group.length === 1 && (group[0]?.word.startsWith("##") ?? false)
        if (!soloFragment && isWholeWord(text, start, end)) {
          const label = labelMap(base)
          if (label) {
            out.push({ start, end, value: text.slice(start, end), label })
          }
        }
        if (end > cursor) cursor = end
        cursorExact = cursor === end && end === span.end
      }
    }
    if (!located) {
      let exact = true
      for (const part of group) {
        const nextCursor = advancePastToken(text, getLower, part, cursor)
        if (nextCursor === cursor) exact = false
        cursor = nextCursor
      }
      cursorExact = exact
    }
    const lastToken = group[group.length - 1]
    prevIndex = typeof lastToken?.index === "number" ? lastToken.index : null
    i = j
  }
  const addressLabel = labelMap("ADR")
  if (!addressLabel) return out
  const merged: Detection[] = []
  for (const detection of out) {
    const previous = merged[merged.length - 1]
    const whitespaceSeparated =
      previous !== undefined && /^\s+$/u.test(text.slice(previous.end, detection.start))
    const continuesStreetAddress =
      detection.label === addressLabel && STREET_ADDRESS_TAIL.test(detection.value)
    if (
      whitespaceSeparated &&
      ((previous.label === addressLabel && detection.label === addressLabel) ||
        continuesStreetAddress)
    ) {
      previous.end = detection.end
      previous.value = text.slice(previous.start, previous.end)
      if (continuesStreetAddress) previous.label = addressLabel
    } else {
      merged.push(detection)
    }
  }
  return merged
}

/**
 * Drop detections matching the denylist. For denylisted label words followed
 * by a widened house number, narrow to the digits so potential PII stays masked.
 */
export function applyDenylist(detection: Detection, denySet: ReadonlySet<string>): Detection[] {
  if (denySet.has(detection.value.toLowerCase())) return []
  if (detection.label !== "ADRESS") return [detection]
  const number = detection.value.match(WIDENED_HOUSE_NUMBER)
  if (!number || number.index === undefined) return [detection]
  if (!denySet.has(detection.value.slice(0, number.index).toLowerCase())) return [detection]
  const offset = number.index + (number[0].length - number[0].trimStart().length)
  const start = detection.start + offset
  return [{ ...detection, start, value: detection.value.slice(offset) }]
}

/** Pin every token of a decoded stream to its exact character span in order. */
export function locateTokenStream(
  text: string,
  pieces: readonly string[],
): Array<{ start: number; end: number } | null> | null {
  let lower: string | null = null
  const spans: Array<{ start: number; end: number } | null> = []
  let cursor = 0
  const findAt = (candidate: string): number => {
    if (!candidate) return -1
    let pos = text.indexOf(candidate, cursor)
    if (pos < 0) {
      if (lower === null) lower = safeLower(text)
      pos = lower.indexOf(safeLower(candidate), cursor)
    }
    if (pos < 0 || pos - cursor > MAX_PIECE_GAP) return -1
    for (let k = cursor; k < pos; k++) {
      if (!WHITESPACE.test(text[k] as string)) return -1
    }
    return pos
  }
  for (const piece of pieces) {
    if (piece === "") {
      spans.push(null)
      continue
    }
    if (cursor === 0 && piece === " " && text[0] !== " ") {
      spans.push(null)
      continue
    }
    let needle = piece
    let at = findAt(needle)
    if (at < 0 && needle.length > 1 && needle[0] === " ") {
      needle = needle.slice(1)
      at = findAt(needle)
    }
    if (at < 0 && needle.startsWith("##") && needle.length > 2) {
      needle = needle.slice(2)
      at = findAt(needle)
    }
    if (at < 0) return null
    const end = at + needle.length
    spans.push({ start: at, end })
    cursor = end
  }
  return spans
}

export function enrichWithOffsets(
  decode: ((ids: number[], options?: { skip_special_tokens?: boolean }) => string) | undefined,
  ids: ArrayLike<number> | undefined,
  chunk: string,
  raw: RawToken[],
  decodedTokenCache?: Map<number, string>,
): void {
  if (!decode || !ids || ids.length === 0 || raw.length === 0) return
  const clusterPieces: string[] = []
  const tokenToCluster: number[] = new Array(ids.length)
  try {
    let k = 0
    while (k < ids.length) {
      const id = ids[k] as number
      let piece = decodedTokenCache?.get(id)
      if (piece === undefined) {
        piece = decode([id], { skip_special_tokens: true })
        if (decodedTokenCache && decodedTokenCache.size < MAX_DECODED_TOKEN_CACHE) {
          decodedTokenCache.set(id, piece)
        }
      }
      const cIdx = clusterPieces.length
      if (piece.includes("\uFFFD") && k + 1 < ids.length) {
        const groupIds = [id]
        let combined = piece
        let m = k + 1
        while (m < ids.length && m - k < 6 && combined.includes("\uFFFD")) {
          groupIds.push(ids[m] as number)
          combined = decode(groupIds, { skip_special_tokens: true })
          m++
        }
        clusterPieces.push(combined)
        for (let t = k; t < m; t++) tokenToCluster[t] = cIdx
        k = m
      } else {
        clusterPieces.push(piece)
        tokenToCluster[k] = cIdx
        k++
      }
    }
  } catch {
    return
  }
  const clusterSpans = locateTokenStream(chunk, clusterPieces)
  if (!clusterSpans) return
  for (const tok of raw) {
    const index = tok.index
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= ids.length)
      continue
    const span = clusterSpans[tokenToCluster[index] as number]
    if (span && span.end > span.start) {
      tok.start = span.start
      tok.end = span.end
    }
  }
}

function spanFromOffsets(group: RawToken[], length: number): { start: number; end: number } | null {
  const start = group[0]?.start
  const end = group[group.length - 1]?.end
  if (typeof start !== "number" || typeof end !== "number") return null
  if (!Number.isInteger(start) || !Number.isInteger(end)) return null
  if (start < 0 || end > length || start >= end) return null
  return { start, end }
}

function advancePastToken(
  text: string,
  getLower: () => string,
  token: RawToken,
  cursor: number,
): number {
  const end = token.end
  if (typeof end === "number" && Number.isInteger(end) && end > cursor && end <= text.length) {
    return end
  }
  const piece = pieceOf(token)
  if (!piece) return cursor
  let at = text.indexOf(piece, cursor)
  if (at < 0) at = getLower().indexOf(safeLower(piece), cursor)
  if (at < 0 || at - cursor > MAX_PIECE_GAP) return cursor
  for (let k = cursor; k < at; k++) {
    if (!WHITESPACE.test(text[k] as string)) return cursor
  }
  return at + piece.length
}

function locateGroup(
  text: string,
  haystack: string,
  group: RawToken[],
  cursor: number,
  fold: boolean,
  adjacentToCursor = false,
): { start: number; end: number } | null {
  const norm = fold ? safeLower : identity
  const head = group[0]
  if (!head) return null
  const first = norm(pieceOf(head))
  if (!first) return null

  let start = haystack.indexOf(first, cursor)
  while (start >= 0) {
    if (adjacentToCursor) {
      let hopsContent = false
      for (let k = cursor; k < start; k++) {
        if (!WHITESPACE.test(text[k] as string)) {
          hopsContent = true
          break
        }
      }
      if (hopsContent) {
        start = haystack.indexOf(first, start + 1)
        continue
      }
    }
    let pos = start + first.length
    let ok = true
    for (let k = 1; k < group.length; k++) {
      const tok = group[k]
      if (!tok) {
        ok = false
        break
      }
      if (!tok.word.startsWith("##")) {
        let skipped = 0
        while (skipped < MAX_PIECE_GAP && pos < text.length && WHITESPACE.test(text[pos] ?? "")) {
          pos++
          skipped++
        }
      }
      const piece = norm(pieceOf(tok))
      if (piece && haystack.startsWith(piece, pos)) {
        pos += piece.length
      } else {
        ok = false
        break
      }
    }
    if (ok) return { start, end: pos }
    start = haystack.indexOf(first, start + 1)
  }
  return null
}

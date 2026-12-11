import type { Detection } from "@maskera/core"
import { isWholeWord } from "./chunking"
import {
  DIGIT,
  isWhitespaceAt,
  type LabelMap,
  LETTER,
  nextCodePoint,
  prevCodePoint,
} from "./constants"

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
const MAX_DECODED_TOKEN_CACHE = 65_536
const WIDENED_HOUSE_NUMBER = /\s+(?:nr\s+)?\d{1,4}(?::\d{1,5}|\s?[A-Da-d])?$/u
const STREET_ADDRESS_TAIL =
  /^(?:gata(?:n)?|väg(?:en)?|gränd(?:en)?|allé(?:n)?|torg(?:et)?|plan)\s+\p{N}/iu

/** Position-stable lowercase (preserves code-unit length for characters like Turkish İ). */
const safeLower = (s: string): string => {
  const lc = s.toLowerCase()
  if (lc.length === s.length) return lc
  let out = ""
  for (const ch of s) {
    const c = ch.toLowerCase()
    out += c.length === ch.length ? c : ch
  }
  return out
}

const onlyWsBetween = (text: string, from: number, to: number): boolean => {
  for (let i = from; i < to; i++) if (!isWhitespaceAt(text, i)) return false
  return true
}

export function decodeTokenCached(
  decode: (ids: number[], options?: { skip_special_tokens?: boolean }) => string,
  id: number,
  cache?: Map<number, string>,
): string {
  let piece = cache?.get(id)
  if (piece === undefined) {
    piece = decode([id], { skip_special_tokens: true })
    if (cache && cache.size < MAX_DECODED_TOKEN_CACHE) cache.set(id, piece)
  }
  return piece
}

export function reconstruct(
  text: string,
  tokens: RawToken[],
  labelMap: LabelMap,
  minScore: number,
): Detection[] {
  if (tokens.length === 0) return []
  let lowerCache: string | null = null
  const getLower = () => (lowerCache ??= safeLower(text))
  const out: Detection[] = []
  let cursor = 0
  let prevIndex: number | null = null
  let cursorExact = false
  let i = 0

  const surfaceOf = (t: RawToken): string =>
    typeof t.start === "number" &&
    typeof t.end === "number" &&
    t.end > t.start &&
    t.word.includes("\uFFFD")
      ? text.slice(t.start, t.end).trim()
      : pieceOf(t)

  while (i < tokens.length) {
    const tok = tokens[i]
    if (!tok) {
      i++
      continue
    }
    const tag = tok.entity ?? tok.entity_group ?? ""
    if (!tag || tag === "O") {
      const next = advancePastToken(text, getLower, tok, cursor)
      cursorExact = next !== cursor
      cursor = next
      prevIndex = typeof tok.index === "number" ? tok.index : null
      i++
      continue
    }
    const base = baseType(tag)
    const group: RawToken[] = [tok]
    let j = i + 1
    while (j < tokens.length) {
      const next = tokens[j]
      const prev = tokens[j - 1]
      if (!next || !prev) break
      const isBpe =
        typeof prev.end === "number" &&
        typeof next.start === "number" &&
        (next.start === prev.end || (prev.start === next.start && prev.end === next.end)) &&
        !isWhitespaceAt(next.word, 0) &&
        LETTER.test(surfaceOf(prev)) &&
        LETTER.test(surfaceOf(next))
      const nextTag = next.entity ?? next.entity_group ?? ""
      const sameBase = baseType(nextTag) === base
      if (
        (next.index ?? j) === (prev.index ?? j - 1) + 1 &&
        (next.word.startsWith("##") ||
          isBpe ||
          (nextTag.startsWith("I-") && sameBase) ||
          (nextTag.startsWith("B-") && sameBase && !LETTER.test(surfaceOf(prev))))
      ) {
        group.push(next)
        j++
      } else {
        break
      }
    }

    while (group.length > 0) {
      const tail = surfaceOf(group[group.length - 1] as RawToken)
      if (LETTER.test(tail)) break
      let keepNum = false
      if (base === "ADR" && DIGIT.test(tail)) {
        for (let g = 0; g < group.length - 1; g++) {
          if (LETTER.test(surfaceOf(group[g] as RawToken))) {
            keepNum = true
            break
          }
        }
      }
      if (keepNum) break
      group.pop()
    }
    while (group.length > 0 && !LETTER.test(surfaceOf(group[0] as RawToken))) group.shift()
    if (group.length === 0) {
      i = j
      continue
    }

    let scoreSum = 0
    let joined = ""
    for (const p of group) {
      scoreSum += p.score
      joined += surfaceOf(p)
    }
    let located = false
    if (joined && scoreSum / group.length >= minScore && LETTER.test(joined)) {
      const headIndex = group[0]?.index
      const adj =
        cursorExact &&
        prevIndex !== null &&
        typeof headIndex === "number" &&
        headIndex === prevIndex + 1
      const span =
        spanFromOffsets(group, text.length) ??
        locateGroup(text, text, group, cursor, false, adj) ??
        locateGroup(text, getLower(), group, cursor, true, adj)
      if (span) {
        located = true
        let { start, end } = span
        while (start < end && isWhitespaceAt(text, start)) start++
        while (end > start && isWhitespaceAt(text, end - 1)) end--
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
        if (base === "ADR") {
          const prevCp = prevCodePoint(text, end)
          const tailSlice = text.slice(end, end + 32)
          if (DIGIT.test(prevCp)) {
            const extra =
              tailSlice.match(/^:\d{1,5}(?=$|[^\p{L}\p{N}:])/u)?.[0] ??
              tailSlice.match(/^(\s+[A-Da-d])(?=$|[^\p{L}\p{N}])/u)?.[1]
            if (extra) end += extra.length
          } else if (LETTER.test(prevCp)) {
            const num = tailSlice.match(
              /^(\s+(?:nr\s+)?\d{1,4}(?::\d{1,5}|\s?[A-Da-d])?)(?=$|[^\p{L}\p{N}:])/u,
            )?.[1]
            if (num) end += num.length
          }
        }
        for (;;) {
          const m = text
            .slice(Math.max(start, end - 25), end)
            .match(/[\s,;:(]{1,16}(?:org|orgnr|pnr|personnr|nr)\.?$/iu)
          if (!m) break
          end -= m[0].length
        }
        const soloFrag = group.length === 1 && (group[0]?.word.startsWith("##") ?? false)
        if (!soloFrag && isWholeWord(text, start, end)) {
          const label = labelMap(base)
          if (label) out.push({ start, end, value: text.slice(start, end), label })
        }
        if (end > cursor) cursor = end
        cursorExact = cursor === end && end === span.end
      }
    }
    if (!located) {
      let exact = true
      for (const part of group) {
        const next = advancePastToken(text, getLower, part, cursor)
        if (next === cursor) exact = false
        cursor = next
      }
      cursorExact = exact
    }
    const lastTok = group[group.length - 1]
    prevIndex = typeof lastTok?.index === "number" ? lastTok.index : null
    i = j
  }

  if (out.length <= 1) return out
  const addressLabel = labelMap("ADR")
  if (!addressLabel) return out
  const merged: Detection[] = []
  for (const det of out) {
    const prev = merged[merged.length - 1]
    const wsSep =
      prev !== undefined && prev.end < det.start && onlyWsBetween(text, prev.end, det.start)
    const contAddr = det.label === addressLabel && STREET_ADDRESS_TAIL.test(det.value)
    if (wsSep && ((prev.label === addressLabel && det.label === addressLabel) || contAddr)) {
      prev.end = det.end
      prev.value = text.slice(prev.start, prev.end)
      if (contAddr) prev.label = addressLabel
    } else {
      merged.push(det)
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
  const num = detection.value.match(WIDENED_HOUSE_NUMBER)
  if (!num || num.index === undefined) return [detection]
  if (!denySet.has(detection.value.slice(0, num.index).toLowerCase())) return [detection]
  const offset = num.index + (num[0].length - num[0].trimStart().length)
  return [{ ...detection, start: detection.start + offset, value: detection.value.slice(offset) }]
}

/** Pin every token of a decoded stream to its exact character span in order. */
export function locateTokenStream(
  text: string,
  pieces: readonly string[],
): Array<{ start: number; end: number } | null> | null {
  let lower: string | null = null
  const spans: Array<{ start: number; end: number } | null> = []
  let cursor = 0
  const findAt = (cand: string): number => {
    if (!cand) return -1
    let pos = text.indexOf(cand, cursor)
    if (pos < 0) {
      if (lower === null) lower = safeLower(text)
      pos = lower.indexOf(safeLower(cand), cursor)
    }
    if (pos < 0 || pos - cursor > MAX_PIECE_GAP || !onlyWsBetween(text, cursor, pos)) return -1
    return pos
  }
  for (const piece of pieces) {
    if (piece === "" || (cursor === 0 && piece === " " && text[0] !== " ")) {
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
  let maxIdx = -1
  let allHave = true
  for (const tok of raw) {
    if (typeof tok.start !== "number" || typeof tok.end !== "number") allHave = false
    const idx = tok.index
    if (
      typeof idx === "number" &&
      Number.isInteger(idx) &&
      idx >= 0 &&
      idx < ids.length &&
      idx > maxIdx
    )
      maxIdx = idx
  }
  if (allHave || maxIdx < 0) return

  const limit = maxIdx + 1
  const pieces: string[] = []
  const tokToCluster: number[] = new Array(Math.min(ids.length, limit + 6))
  try {
    let k = 0
    while (k < limit) {
      const id = ids[k] as number
      const piece = decodeTokenCached(decode, id, decodedTokenCache)
      const cIdx = pieces.length
      if (piece.includes("\uFFFD") && k + 1 < ids.length) {
        const gIds = [id]
        let combined = piece
        let m = k + 1
        while (m < ids.length && m - k < 6 && combined.includes("\uFFFD")) {
          gIds.push(ids[m] as number)
          combined = decode(gIds, { skip_special_tokens: true })
          m++
        }
        pieces.push(combined)
        for (let t = k; t < m; t++) tokToCluster[t] = cIdx
        k = m
      } else {
        pieces.push(piece)
        tokToCluster[k++] = cIdx
      }
    }
  } catch {
    return
  }
  const clusterSpans = locateTokenStream(chunk, pieces)
  if (!clusterSpans) return
  for (const tok of raw) {
    const idx = tok.index
    if (typeof idx !== "number" || !Number.isInteger(idx) || idx < 0 || idx >= limit) continue
    const span = clusterSpans[tokToCluster[idx] as number]
    if (span && span.end > span.start) {
      tok.start = span.start
      tok.end = span.end
    }
  }
}

function spanFromOffsets(group: RawToken[], length: number): { start: number; end: number } | null {
  const start = group[0]?.start
  const end = group[group.length - 1]?.end
  if (
    typeof start !== "number" ||
    typeof end !== "number" ||
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    end > length ||
    start >= end
  ) {
    return null
  }
  return { start, end }
}

function advancePastToken(
  text: string,
  getLower: () => string,
  token: RawToken,
  cursor: number,
): number {
  const end = token.end
  if (typeof end === "number" && Number.isInteger(end) && end > cursor && end <= text.length)
    return end
  const piece = pieceOf(token)
  if (!piece) return cursor
  let at = text.indexOf(piece, cursor)
  if (at < 0) at = getLower().indexOf(safeLower(piece), cursor)
  if (at < 0 || at - cursor > MAX_PIECE_GAP || !onlyWsBetween(text, cursor, at)) return cursor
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
    if (adjacentToCursor && !onlyWsBetween(text, cursor, start)) {
      start = haystack.indexOf(first, start + 1)
      continue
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
        while (skipped < MAX_PIECE_GAP && pos < text.length && isWhitespaceAt(text, pos)) {
          pos++
          skipped++
        }
      }
      const piece = norm(pieceOf(tok))
      if (piece && haystack.startsWith(piece, pos)) pos += piece.length
      else {
        ok = false
        break
      }
    }
    if (ok) return { start, end: pos }
    start = haystack.indexOf(first, start + 1)
  }
  return null
}

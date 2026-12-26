import { extractImageMetadata, isPng } from "./image"
import { extractPdf } from "./pdf"
import type { FileFormat, FileVerification, FileVerificationResult } from "./types"
import { decodeOfficeXml, decodeUtf8, encodeUtf8, unzipSafely } from "./xml"

const normLeak = (v: string) => v.replace(/\s+/g, " ").trim().toLowerCase()
const lowerL1 = (b: number) =>
  (b >= 65 && b <= 90) || (b >= 192 && b <= 214) || (b >= 216 && b <= 222) ? b + 32 : b
const L1_LO = Uint8Array.from({ length: 256 }, (_, i) => lowerL1(i))
const isWsU = (u: number) =>
  u === 32 ||
  (u >= 9 && u <= 13) ||
  u === 160 ||
  u === 0x1680 ||
  (u >= 0x2000 && u <= 0x200a) ||
  u === 0x2028 ||
  u === 0x2029 ||
  u === 0x202f ||
  u === 0x205f ||
  u === 0x3000 ||
  u === 0xfeff

function skipByteWs(b: Uint8Array, p: number, l1: boolean): number {
  const n = b.byteLength
  while (p < n) {
    const c = b[p] as number
    if (c === 32 || (c >= 9 && c <= 13) || (l1 && c === 160)) p++
    else if (c === 0xc2 && p + 1 < n && b[p + 1] === 0xa0) p += 2
    else if (
      (c === 0xe2 || c === 0xe3 || c === 0xef) &&
      p + 2 < n &&
      isWsU(((c & 15) << 12) | (((b[p + 1] as number) & 63) << 6) | ((b[p + 2] as number) & 63))
    )
      p += 3
    else break
  }
  return p
}

function matchAt(b: Uint8Array, p: number, pat: Uint8Array): boolean {
  if (p < 0 || p + pat.byteLength > b.byteLength) return false
  for (let i = 0; i < pat.byteLength; i++) if (b[p + i] !== pat[i]) return false
  return true
}

type Utf8Toks = Array<[Uint8Array, Uint8Array | null] | null>

function buildUtf8Toks(s: string): Utf8Toks {
  const toks: Utf8Toks = []
  for (const ch of s) {
    if (ch === " ") toks.push(null)
    else {
      const up = ch.toUpperCase()
      toks.push([encodeUtf8(ch), up !== ch && up.length === 1 ? encodeUtf8(up) : null])
    }
  }
  return toks
}

function buildUtf16Pair(s: string): { lo: Uint16Array; hi: Uint16Array } {
  const n = s.length
  const lo = new Uint16Array(n)
  const hi = new Uint16Array(n)
  for (let i = 0; i < n; i++) {
    const c = s.charCodeAt(i)
    const u = (s[i] ?? "").toUpperCase()
    lo[i] = c
    hi[i] = u.length === 1 ? u.charCodeAt(0) : c
  }
  return { lo, hi }
}

function matchL1Tail(b: Uint8Array, pos: number, s: string): boolean {
  const len = b.byteLength
  const n = s.length
  let p = pos + 1
  for (let j = 1; j < n; j++) {
    const w = s.charCodeAt(j)
    if (w === 32) {
      const q = skipByteWs(b, p, true)
      if (q === p) return false
      p = q
    } else if (p < len && L1_LO[b[p] as number] === w) p++
    else return false
  }
  return true
}

function matchUtf8At(b: Uint8Array, pos: number, toks: Utf8Toks): boolean {
  const t0 = toks[0]
  if (!t0) return false
  let p: number
  if (matchAt(b, pos, t0[0])) p = pos + t0[0].byteLength
  else if (t0[1] && matchAt(b, pos, t0[1])) p = pos + t0[1].byteLength
  else return false
  for (let j = 1; j < toks.length; j++) {
    const t = toks[j]
    if (!t) {
      const q = skipByteWs(b, p, false)
      if (q === p) return false
      p = q
    } else if (matchAt(b, p, t[0])) p += t[0].byteLength
    else if (t[1] && matchAt(b, p, t[1])) p += t[1].byteLength
    else return false
  }
  return true
}

function matchUtf16BeAt(b: Uint8Array, pos: number, lo: Uint16Array, hi: Uint16Array): boolean {
  const len = b.byteLength
  const n = lo.length
  if (pos + n * 2 > len) return false
  const cu0 = ((b[pos] as number) << 8) | (b[pos + 1] as number)
  if (cu0 !== lo[0] && cu0 !== hi[0]) return false
  let p = pos + 2
  for (let j = 1; j < n; j++) {
    const wl = lo[j] as number
    if (wl === 32) {
      const ws = p
      while (p + 1 < len && isWsU(((b[p] as number) << 8) | (b[p + 1] as number))) p += 2
      if (p === ws) return false
    } else {
      if (p + 1 >= len) return false
      const cu = ((b[p] as number) << 8) | (b[p + 1] as number)
      if (cu !== wl && cu !== (hi[j] as number)) return false
      p += 2
    }
  }
  return true
}

function hasL1(b: Uint8Array, s: string): boolean {
  const len = b.byteLength
  if (len < s.length) return false
  const lo = s.charCodeAt(0)
  const up = (s[0] ?? "").toUpperCase().charCodeAt(0)
  const hi = up <= 255 ? up : lo
  for (const f of lo === hi ? [lo] : [lo, hi]) {
    for (let i = b.indexOf(f); i !== -1; i = b.indexOf(f, i + 1)) {
      if (matchL1Tail(b, i, s)) return true
    }
  }
  return false
}

function hasUtf8(b: Uint8Array, s: string): boolean {
  const toks = buildUtf8Toks(s)
  const t0 = toks[0]
  if (!t0) return false
  for (const pat of t0[1] ? [t0[0], t0[1]] : [t0[0]]) {
    const last = pat.byteLength - 1
    const nd = pat[last] as number
    for (let i = b.indexOf(nd, last); i !== -1; i = b.indexOf(nd, i + 1)) {
      if (matchUtf8At(b, i - last, toks)) return true
    }
  }
  return false
}

function hasUtf16Be(b: Uint8Array, s: string): boolean {
  const len = b.byteLength
  if (len < s.length * 2) return false
  const { lo, hi } = buildUtf16Pair(s)
  const lo0 = lo[0] as number
  const hi0 = hi[0] as number
  for (const c0 of lo0 === hi0 ? [lo0] : [lo0, hi0]) {
    const hb = c0 >> 8
    const lb = c0 & 255
    const byLo = lb !== 0
    const nd = byLo ? lb : hb
    for (let i = b.indexOf(nd, byLo ? 1 : 0); i !== -1; i = b.indexOf(nd, i + 1)) {
      const st = byLo ? i - 1 : i
      if (matchUtf16BeAt(b, st, lo, hi)) return true
    }
  }
  return false
}

function rawBytesHaveSecret(b: Uint8Array, s: string): boolean {
  let na = false
  let l1 = true
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c >= 128) na = true
    if (c > 255) l1 = false
  }
  return (l1 && hasL1(b, s)) || (na && hasUtf8(b, s)) || hasUtf16Be(b, s)
}

interface LeakScanner {
  scanString(hay: string, hit: Uint8Array, rem: number): number
  scanRawBytes(b: Uint8Array, hit: Uint8Array, rem: number): number
  scanXml(xml: string, hit: Uint8Array, rem: number): number
}

function decodeXmlEntityAt(xml: string, ampIdx: number): { cp: number; nextIdx: number } | null {
  const semi = xml.indexOf(";", ampIdx + 1)
  if (semi === -1 || semi - ampIdx > 12) return null
  const len = semi - ampIdx - 1
  if (len === 2) {
    const c1 = xml.charCodeAt(ampIdx + 1)
    const c2 = xml.charCodeAt(ampIdx + 2)
    if (c1 === 108 && c2 === 116) return { cp: 60, nextIdx: semi + 1 } // lt
    if (c1 === 103 && c2 === 116) return { cp: 62, nextIdx: semi + 1 } // gt
  } else if (len === 3) {
    if (
      xml.charCodeAt(ampIdx + 1) === 97 &&
      xml.charCodeAt(ampIdx + 2) === 109 &&
      xml.charCodeAt(ampIdx + 3) === 112
    ) {
      return { cp: 38, nextIdx: semi + 1 } // amp
    }
  } else if (len === 4) {
    const c1 = xml.charCodeAt(ampIdx + 1)
    if (
      c1 === 113 &&
      xml.charCodeAt(ampIdx + 2) === 117 &&
      xml.charCodeAt(ampIdx + 3) === 111 &&
      xml.charCodeAt(ampIdx + 4) === 116
    ) {
      return { cp: 34, nextIdx: semi + 1 } // quot
    }
    if (
      c1 === 97 &&
      xml.charCodeAt(ampIdx + 2) === 112 &&
      xml.charCodeAt(ampIdx + 3) === 111 &&
      xml.charCodeAt(ampIdx + 4) === 115
    ) {
      return { cp: 39, nextIdx: semi + 1 } // apos
    }
  }
  if (xml.charCodeAt(ampIdx + 1) === 35 && len >= 2) {
    const second = xml.charCodeAt(ampIdx + 2)
    const hex = second === 120 || second === 88
    const start = ampIdx + (hex ? 3 : 2)
    if (start >= semi) return null
    let cp = 0
    if (hex) {
      for (let k = start; k < semi; k++) {
        const ch = xml.charCodeAt(k)
        let d = -1
        if (ch >= 48 && ch <= 57) d = ch - 48
        else if (ch >= 65 && ch <= 70) d = ch - 55
        else if (ch >= 97 && ch <= 102) d = ch - 87
        else return null
        cp = cp * 16 + d
        if (cp > 0x10ffff) return null
      }
    } else {
      for (let k = start; k < semi; k++) {
        const ch = xml.charCodeAt(k)
        if (ch < 48 || ch > 57) return null
        cp = cp * 10 + (ch - 48)
        if (cp > 0x10ffff) return null
      }
    }
    return { cp, nextIdx: semi + 1 }
  }
  return null
}

/**
 * Compact Structure-of-Arrays Aho-Corasick scanner for both normalized text
 * (text, Office XML, PDF text) and raw byte streams (Latin-1, UTF-8, UTF-16BE
 * with whitespace collapsing). Guarantees worst-case O(N) even when thousands
 * of secrets share identical prefixes (e.g. Swedish PNRs starting with "19" or
 * phones starting with "070"). Uses native SIMD `includes`/`indexOf` for <=3
 * non-XML candidates.
 */
function createLeakScanner(
  candidates: ReadonlyArray<{ raw: string; norm: string }>,
  alwaysBuildAutomaton = false,
): LeakScanner {
  const nCand = candidates.length
  const scanStringSmall = (hay: string, hit: Uint8Array, rem: number): number => {
    if (rem <= 0 || hay.length < 3) return rem
    for (let ci = 0; ci < nCand; ci++) {
      if (hit[ci]) continue
      const cand = candidates[ci]
      if (cand && hay.includes(cand.norm)) {
        hit[ci] = 1
        if (--rem === 0) return 0
      }
    }
    return rem
  }
  const scanRawSmall = (b: Uint8Array, hit: Uint8Array, rem: number): number => {
    if (rem <= 0 || b.byteLength < 3) return rem
    for (let ci = 0; ci < nCand; ci++) {
      if (hit[ci]) continue
      const cand = candidates[ci]
      if (cand && rawBytesHaveSecret(b, cand.norm)) {
        hit[ci] = 1
        if (--rem === 0) return 0
      }
    }
    return rem
  }

  if (nCand <= 3 && !alwaysBuildAutomaton) {
    return {
      scanString: scanStringSmall,
      scanRawBytes: scanRawSmall,
      scanXml: scanStringSmall,
    }
  }

  let cap = 256
  let size = 1
  let fail = new Int32Array(cap)
  let dictFail = new Int32Array(cap).fill(-1)
  let outCand = new Int32Array(cap).fill(-1)
  let edgeCode = new Int32Array(cap).fill(-1)
  let edgeNext = new Int32Array(cap)
  const multiEdges: Array<number[] | Map<number, number>> = []

  const grow = () => {
    const nextCap = cap * 2
    const resize = (src: Int32Array, fillVal: number) => {
      const dst = new Int32Array(nextCap)
      if (fillVal !== 0) dst.fill(fillVal, cap)
      dst.set(src)
      return dst
    }
    fail = resize(fail, 0)
    dictFail = resize(dictFail, -1)
    outCand = resize(outCand, -1)
    edgeCode = resize(edgeCode, -1)
    edgeNext = resize(edgeNext, 0)
    cap = nextCap
  }

  const getEdge = (u: number, code: number): number => {
    const ec = edgeCode[u] as number
    if (ec === code) return edgeNext[u] as number
    if (ec !== -2) return 0
    const m = multiEdges[edgeNext[u] as number] as number[] | Map<number, number>
    if (Array.isArray(m)) {
      for (let k = 0; k < m.length; k += 2) if (m[k] === code) return m[k + 1] as number
      return 0
    }
    return m.get(code) ?? 0
  }

  const setEdge = (u: number, code: number, target: number) => {
    const ec = edgeCode[u] as number
    if (ec === -1) {
      edgeCode[u] = code
      edgeNext[u] = target
      return
    }
    if (ec >= 0) {
      const idx = multiEdges.length
      multiEdges.push([ec, edgeNext[u] as number, code, target])
      edgeCode[u] = -2
      edgeNext[u] = idx
      return
    }
    const slot = edgeNext[u] as number
    const m = multiEdges[slot] as number[] | Map<number, number>
    if (Array.isArray(m)) {
      if (m.length >= 24) {
        const map = new Map<number, number>()
        for (let k = 0; k < m.length; k += 2) map.set(m[k] as number, m[k + 1] as number)
        map.set(code, target)
        multiEdges[slot] = map
      } else {
        m.push(code, target)
      }
    } else {
      m.set(code, target)
    }
  }

  const rootHighByte = new Uint8Array(256)
  const rootUtf8MultiLead = new Uint8Array(256)
  const candNonAscii = new Uint8Array(nCand)
  let anyNonAscii = false
  let upperMap: Map<number, number> | null = null

  const markUtf8Lead = (cp: number) => {
    if (cp >= 0x80 && cp <= 0x7ff) rootUtf8MultiLead[0xc0 | (cp >> 6)] = 1
    else if (cp >= 0x800 && cp <= 0xffff) rootUtf8MultiLead[0xe0 | (cp >> 12)] = 1
    else if (cp >= 0x10000 && cp <= 0x10ffff) rootUtf8MultiLead[0xf0 | (cp >> 18)] = 1
  }

  // `candidates` are deduplicated by `norm`, so each leaf maps to at most one `ci`.
  for (let ci = 0; ci < nCand; ci++) {
    const s = (candidates[ci] as { raw: string; norm: string }).norm
    let cur = 0
    for (let i = 0; i < s.length; i++) {
      const code = s.charCodeAt(i)
      if (code >= 128) {
        candNonAscii[ci] = 1
        anyNonAscii = true
        const ch = s[i] as string
        const up = ch.toUpperCase()
        if (up !== ch && up.length === 1) {
          const upCode = up.charCodeAt(0)
          if (upCode > 255) {
            if (!upperMap) upperMap = new Map()
            upperMap.set(upCode, code)
          }
        }
      }
      if (i === 0) {
        rootHighByte[code >> 8] = 1
        const cp0 = s.codePointAt(0) ?? code
        if (cp0 >= 128) markUtf8Lead(cp0)
        const ch0 = String.fromCodePoint(cp0)
        const up0 = ch0.toUpperCase()
        if (up0 !== ch0) {
          const upCp0 = up0.codePointAt(0)
          if (upCp0 !== undefined) {
            if (upCp0 <= 0xffff) rootHighByte[upCp0 >> 8] = 1
            if (upCp0 >= 128) markUtf8Lead(upCp0)
          }
        }
      }
      let nxt = getEdge(cur, code)
      if (nxt === 0) {
        if (size === cap) grow()
        nxt = size++
        setEdge(cur, code, nxt)
      }
      cur = nxt
    }
    outCand[cur] = ci
  }

  const rootAscii = new Int32Array(128)
  const queue = new Int32Array(size)
  let qHead = 0
  let qTail = 0
  const enqRoot = (code: number, child: number) => {
    if (code < 128) rootAscii[code] = child
    fail[child] = 0
    dictFail[child] = -1
    queue[qTail++] = child
  }
  const rEc = edgeCode[0] as number
  if (rEc >= 0) enqRoot(rEc, edgeNext[0] as number)
  else if (rEc === -2) {
    const m = multiEdges[edgeNext[0] as number] as number[] | Map<number, number>
    if (Array.isArray(m)) {
      for (let k = 0; k < m.length; k += 2) enqRoot(m[k] as number, m[k + 1] as number)
    } else {
      for (const [code, child] of m) enqRoot(code, child)
    }
  }

  const stepRoot = (u: number, code: number): number =>
    u === 0 && code < 128 ? (rootAscii[code] as number) : getEdge(u, code)

  // Fast root-state skip tables for raw-byte & streaming XML scans:
  // 0 = stays at root, >0 = direct child state, -1 = fallback to full decoder.
  const rootL1Raw = new Int32Array(256)
  const rootUtf8Lead = new Int32Array(256)
  for (let bVal = 0; bVal < 256; bVal++) {
    const isL1Ws = bVal === 32 || (bVal >= 9 && bVal <= 13) || bVal === 160
    const lo = L1_LO[bVal] as number
    rootL1Raw[bVal] = isL1Ws ? 0 : lo < 128 ? (rootAscii[lo] as number) : getEdge(0, lo)
    if (bVal < 128) {
      const isAsciiWs = bVal === 32 || (bVal >= 9 && bVal <= 13)
      rootUtf8Lead[bVal] = isAsciiWs
        ? 0
        : (rootAscii[bVal >= 65 && bVal <= 90 ? bVal + 32 : bVal] as number)
    } else if (rootUtf8MultiLead[bVal]) {
      rootUtf8Lead[bVal] = -1
    }
  }
  // Bytes that can begin multi-byte UTF-8 whitespace in Latin-1 Pass 1 must take the slow path.
  rootL1Raw[0xc2] = -1
  rootL1Raw[0xe2] = -1
  rootL1Raw[0xe3] = -1
  rootL1Raw[0xef] = -1

  const link = (uFail: number, code: number, v: number) => {
    let f = uFail
    let ft = stepRoot(f, code)
    while (ft === 0 && f !== 0) {
      f = fail[f] as number
      ft = stepRoot(f, code)
    }
    fail[v] = ft
    dictFail[v] = (outCand[ft] as number) >= 0 ? ft : (dictFail[ft] as number)
    queue[qTail++] = v
  }

  while (qHead < qTail) {
    const u = queue[qHead++] as number
    const uFail = fail[u] as number
    const ec = edgeCode[u] as number
    if (ec >= 0) link(uFail, ec, edgeNext[u] as number)
    else if (ec === -2) {
      const m = multiEdges[edgeNext[u] as number] as number[] | Map<number, number>
      if (Array.isArray(m)) {
        for (let k = 0; k < m.length; k += 2) link(uFail, m[k] as number, m[k + 1] as number)
      } else {
        for (const [code, v] of m) link(uFail, code, v)
      }
    }
  }

  const advance = (state: number, code: number): number => {
    if (state === 0) return code < 128 ? (rootAscii[code] as number) : getEdge(0, code)
    let cur = state
    for (;;) {
      if (cur === 0) return code < 128 ? (rootAscii[code] as number) : getEdge(0, code)
      const ec = edgeCode[cur] as number
      if (ec === code) return edgeNext[cur] as number
      if (ec === -2) {
        const m = multiEdges[edgeNext[cur] as number] as number[] | Map<number, number>
        let nxt = 0
        if (Array.isArray(m)) {
          for (let k = 0; k < m.length; k += 2) {
            if (m[k] === code) {
              nxt = m[k + 1] as number
              break
            }
          }
        } else {
          nxt = m.get(code) ?? 0
        }
        if (nxt !== 0) return nxt
      }
      cur = fail[cur] as number
    }
  }

  const record = (state: number, hit: Uint8Array, rem: number): number => {
    let cur = (outCand[state] as number) >= 0 ? state : (dictFail[state] as number)
    while (cur >= 0) {
      const ci = outCand[cur] as number
      if (ci >= 0 && !hit[ci]) {
        hit[ci] = 1
        if (--rem === 0) return 0
      }
      cur = dictFail[cur] as number
    }
    return rem
  }

  const scanString = (hay: string, hit: Uint8Array, rem: number): number => {
    if (rem <= 0 || hay.length < 3) return rem
    if (rem <= 3) return scanStringSmall(hay, hit, rem)
    let state = 0
    for (let i = 0, len = hay.length; i < len; i++) {
      state = advance(state, hay.charCodeAt(i))
      if ((outCand[state] as number) >= 0 || (dictFail[state] as number) >= 0) {
        rem = record(state, hit, rem)
        if (rem === 0) return 0
      }
    }
    return rem
  }

  const scanRawBytes = (b: Uint8Array, hit: Uint8Array, rem: number): number => {
    const len = b.byteLength
    if (rem <= 0 || len < 3) return rem

    // Pass 1: Latin-1 (case-folded via L1_LO, whitespace-collapsed).
    let state = 0
    let i = 0
    while (i < len) {
      if (state === 0) {
        while (i < len) {
          const next = rootL1Raw[b[i] as number] as number
          if (next !== 0) {
            if (next > 0) {
              state = next
              if ((outCand[state] as number) >= 0 || (dictFail[state] as number) >= 0) {
                rem = record(state, hit, rem)
                if (rem === 0) return 0
              }
              i++
            }
            break
          }
          i++
        }
        if (i >= len) break
        if (state !== 0) continue
      }
      const c = b[i] as number
      if (c === 32 || (c >= 9 && c <= 13) || c === 160) {
        if (state !== 0) state = advance(state, 32)
        i = skipByteWs(b, i + 1, true)
        continue
      }
      if (c === 0xc2 && i + 1 < len && b[i + 1] === 0xa0) {
        if (state !== 0) {
          const probe = advance(state, 0xe2)
          if ((outCand[probe] as number) >= 0 || (dictFail[probe] as number) >= 0) {
            rem = record(probe, hit, rem)
            if (rem === 0) return 0
          }
          state = advance(state, 32)
        }
        i = skipByteWs(b, i + 2, true)
        continue
      }
      if (
        (c === 0xe2 || c === 0xe3 || c === 0xef) &&
        i + 2 < len &&
        isWsU(((c & 15) << 12) | (((b[i + 1] as number) & 63) << 6) | ((b[i + 2] as number) & 63))
      ) {
        if (state !== 0) {
          const probe = advance(state, c)
          if ((outCand[probe] as number) >= 0 || (dictFail[probe] as number) >= 0) {
            rem = record(probe, hit, rem)
            if (rem === 0) return 0
          }
          state = advance(state, 32)
        }
        i = skipByteWs(b, i + 3, true)
        continue
      }
      state = advance(state, L1_LO[c] as number)
      if ((outCand[state] as number) >= 0 || (dictFail[state] as number) >= 0) {
        rem = record(state, hit, rem)
        if (rem === 0) return 0
      }
      i++
    }

    // Pass 2: UTF-8 (only needed when at least one unhit candidate has non-ASCII chars).
    if (rem > 0 && anyNonAscii) {
      let needUtf8 = false
      for (let ci = 0; ci < nCand; ci++) {
        if (candNonAscii[ci] && !hit[ci]) {
          needUtf8 = true
          break
        }
      }
      if (needUtf8) {
        state = 0
        i = 0
        while (i < len) {
          if (state === 0) {
            while (i < len) {
              const next = rootUtf8Lead[b[i] as number] as number
              if (next !== 0) {
                if (next > 0) {
                  state = next
                  if ((outCand[state] as number) >= 0 || (dictFail[state] as number) >= 0) {
                    rem = record(state, hit, rem)
                    if (rem === 0) return 0
                  }
                  i++
                }
                break
              }
              i++
            }
            if (i >= len) break
            if (state !== 0) continue
          }
          const c0 = b[i] as number
          if (c0 < 128) {
            if (c0 === 32 || (c0 >= 9 && c0 <= 13)) {
              if (state !== 0) state = advance(state, 32)
              i = skipByteWs(b, i + 1, false)
              continue
            }
            const code = c0 >= 65 && c0 <= 90 ? c0 + 32 : c0
            state = advance(state, code)
            if ((outCand[state] as number) >= 0 || (dictFail[state] as number) >= 0) {
              rem = record(state, hit, rem)
              if (rem === 0) return 0
            }
            i++
            continue
          }
          if (c0 >= 0xc2 && c0 <= 0xdf && i + 1 < len) {
            const c1 = b[i + 1] as number
            if ((c1 & 0xc0) === 0x80) {
              const cp = ((c0 & 0x1f) << 6) | (c1 & 0x3f)
              if (cp === 0xa0) {
                if (state !== 0) state = advance(state, 32)
                i = skipByteWs(b, i + 2, false)
                continue
              }
              const code = cp <= 255 ? (L1_LO[cp] as number) : (upperMap?.get(cp) ?? cp)
              state = advance(state, code)
              if ((outCand[state] as number) >= 0 || (dictFail[state] as number) >= 0) {
                rem = record(state, hit, rem)
                if (rem === 0) return 0
              }
              i += 2
              continue
            }
          } else if (c0 >= 0xe0 && c0 <= 0xef && i + 2 < len) {
            const c1 = b[i + 1] as number
            const c2 = b[i + 2] as number
            if ((c1 & 0xc0) === 0x80 && (c2 & 0xc0) === 0x80) {
              const cp = ((c0 & 0x0f) << 12) | ((c1 & 0x3f) << 6) | (c2 & 0x3f)
              if (cp >= 0x800 && !(cp >= 0xd800 && cp <= 0xdfff)) {
                if (isWsU(cp)) {
                  if (state !== 0) state = advance(state, 32)
                  i = skipByteWs(b, i + 3, false)
                  continue
                }
                const code = upperMap?.get(cp) ?? cp
                state = advance(state, code)
                if ((outCand[state] as number) >= 0 || (dictFail[state] as number) >= 0) {
                  rem = record(state, hit, rem)
                  if (rem === 0) return 0
                }
                i += 3
                continue
              }
            }
          } else if (c0 >= 0xf0 && c0 <= 0xf4 && i + 3 < len) {
            const c1 = b[i + 1] as number
            const c2 = b[i + 2] as number
            const c3 = b[i + 3] as number
            if ((c1 & 0xc0) === 0x80 && (c2 & 0xc0) === 0x80 && (c3 & 0xc0) === 0x80) {
              const cp =
                ((c0 & 0x07) << 18) | ((c1 & 0x3f) << 12) | ((c2 & 0x3f) << 6) | (c3 & 0x3f)
              if (cp >= 0x10000 && cp <= 0x10ffff) {
                const off = cp - 0x10000
                state = advance(state, 0xd800 + (off >> 10))
                if ((outCand[state] as number) >= 0 || (dictFail[state] as number) >= 0) {
                  rem = record(state, hit, rem)
                  if (rem === 0) return 0
                }
                state = advance(state, 0xdc00 + (off & 0x3ff))
                if ((outCand[state] as number) >= 0 || (dictFail[state] as number) >= 0) {
                  rem = record(state, hit, rem)
                  if (rem === 0) return 0
                }
                i += 4
                continue
              }
            }
          }
          state = 0
          i++
        }
      }
    }

    // Pass 3: UTF-16BE (both even and odd byte alignments).
    if (rem > 0 && len >= 6) {
      for (let parity = 0; parity <= 1; parity++) {
        state = 0
        for (let p = parity, lim = len - 1; p < lim; p += 2) {
          if (state === 0) {
            while (p < lim) {
              const hi = b[p] as number
              if (rootHighByte[hi] !== 0) {
                if (hi !== 0 || (rootL1Raw[b[p + 1] as number] as number) !== 0) break
              }
              p += 2
            }
            if (p >= lim) break
          }
          const hi = b[p] as number
          const cu = (hi << 8) | (b[p + 1] as number)
          if (isWsU(cu)) {
            while (p + 3 < len && isWsU(((b[p + 2] as number) << 8) | (b[p + 3] as number))) {
              p += 2
            }
            if (state !== 0) state = advance(state, 32)
            continue
          }
          const code = cu <= 255 ? (L1_LO[cu] as number) : (upperMap?.get(cu) ?? cu)
          state = advance(state, code)
          if ((outCand[state] as number) >= 0 || (dictFail[state] as number) >= 0) {
            rem = record(state, hit, rem)
            if (rem === 0) return 0
          }
        }
      }
    }

    return rem
  }

  /**
   * Single-pass zero-copy XML scanner maintaining two Aho-Corasick states in
   * parallel: `stateRaw` over entity-decoded full XML (including attributes)
   * and `stateText` over entity-decoded XML with `<[^>]+>` tags stripped.
   * Performs inline whitespace collapsing and case folding with zero full-file
   * string copies.
   */
  const scanXml = (xml: string, hit: Uint8Array, rem: number): number => {
    const len = xml.length
    if (rem <= 0 || len < 3) return rem
    let stateRaw = 0
    let stateText = 0
    let prevWsRaw = true
    let prevWsText = true
    let tagEnd = -1
    let tagsLeft = true

    const feedUnit = (u: number, inTag: boolean): boolean => {
      const ws = u === 32 || (u >= 9 && u <= 13) || (u >= 160 && isWsU(u))
      if (ws) {
        if (!prevWsRaw) {
          prevWsRaw = true
          if (stateRaw !== 0) stateRaw = advance(stateRaw, 32)
        }
        if (!inTag && !prevWsText) {
          prevWsText = true
          if (stateText !== 0) stateText = advance(stateText, 32)
        }
        return false
      }
      const code =
        u < 128
          ? u >= 65 && u <= 90
            ? u + 32
            : u
          : u <= 255
            ? (L1_LO[u] as number)
            : (upperMap?.get(u) ?? u)
      prevWsRaw = false
      stateRaw = advance(stateRaw, code)
      if ((outCand[stateRaw] as number) >= 0 || (dictFail[stateRaw] as number) >= 0) {
        rem = record(stateRaw, hit, rem)
        if (rem === 0) return true
      }
      if (!inTag) {
        prevWsText = false
        stateText = advance(stateText, code)
        if ((outCand[stateText] as number) >= 0 || (dictFail[stateText] as number) >= 0) {
          rem = record(stateText, hit, rem)
          if (rem === 0) return true
        }
      }
      return false
    }

    let i = 0
    while (i < len) {
      let inTag = i <= tagEnd
      const c = xml.charCodeAt(i)
      if (tagsLeft && !inTag && c === 60) {
        // Match `<[^>]+>` tag regions for the stripped text stream while still
        // feeding every character to `stateRaw`.
        const gt = xml.indexOf(">", i + 1)
        if (gt > i + 1) {
          tagEnd = gt
          inTag = true
        } else if (gt < 0) tagsLeft = false
      }
      if (c === 38) {
        const dec = decodeXmlEntityAt(xml, i)
        if (dec !== null) {
          const cp = dec.cp
          if (cp <= 0xffff) {
            if (feedUnit(cp, inTag)) return 0
          } else {
            const off = cp - 0x10000
            if (feedUnit(0xd800 + (off >> 10), inTag)) return 0
            if (feedUnit(0xdc00 + (off & 0x3ff), inTag)) return 0
          }
          i = dec.nextIdx
          continue
        }
      }
      if (feedUnit(c, inTag)) return 0
      i++
    }
    return rem
  }

  return { scanString, scanRawBytes, scanXml }
}

function diagnostic(verification: FileVerification, leaks: string[] = []): FileVerificationResult {
  return { verified: false, verification: Object.freeze(verification), leaks }
}

export function skippedVerification(): FileVerificationResult {
  return diagnostic({
    state: "unverified",
    reason: "disabled",
    checkedValues: 0,
    excludedValues: 0,
  })
}

/** A search can find a residual but cannot rule out missed values, fragments or visible pixels. */
export async function verifyRedactedFile(
  bytes: Uint8Array,
  format: FileFormat,
  originalSecrets: readonly string[],
  options?: { pdfWorkerSrc?: string },
): Promise<FileVerificationResult> {
  const none = { checkedValues: 0, excludedValues: 0 }
  if (!["text", "docx", "xlsx", "pdf", "image"].includes(format)) {
    return diagnostic({ state: "unsupported", reason: "unknown-format", ...none })
  }
  if (format === "image") {
    if (!isPng(bytes))
      return diagnostic({ state: "failed", reason: "invalid-output", ...none }, [
        "invalid-png-output",
      ])
    const metaKeys = Object.keys(extractImageMetadata(bytes))
    if (metaKeys.length > 0)
      return diagnostic({ state: "failed", reason: "residual", ...none }, metaKeys)
  }

  const seen = new Set<string>()
  const candidates: Array<{ raw: string; norm: string }> = []
  let excludedValues = 0
  for (const raw of originalSecrets) {
    const norm = normLeak(raw)
    if (norm.length < 3) {
      excludedValues++
      continue
    }
    if (seen.has(norm)) continue
    seen.add(norm)
    candidates.push({ raw: raw.trim(), norm })
  }
  const counts = { checkedValues: candidates.length, excludedValues }
  if (candidates.length === 0)
    return diagnostic({ state: "unverified", reason: "no-values", ...counts })

  const leaks: string[] = []
  try {
    const isOffice = format === "docx" || format === "xlsx"
    const scanner = createLeakScanner(candidates, isOffice)
    const hit = new Uint8Array(candidates.length)
    let rem = candidates.length
    if (format === "text") {
      const hay = normLeak(decodeUtf8(bytes))
      scanner.scanString(hay, hit, rem)
    } else if (isOffice) {
      const archive = unzipSafely(bytes, (name) => /\.(?:xml|rels)$/i.test(name))
      for (const data of Object.values(archive)) {
        if (rem === 0) break
        const xml = decodeOfficeXml(data)
        rem = scanner.scanXml(xml, hit, rem)
      }
    } else if (format === "pdf") {
      const ext = await extractPdf(bytes, {
        pdfWorkerSrc: options?.pdfWorkerSrc,
        leaveScannedPagesUnreported: true,
      })
      const hay = normLeak(`${ext.text}\n${Object.values(ext.metadata).join("\n")}`)
      rem = scanner.scanString(hay, hit, rem)
      if (rem > 0) {
        scanner.scanRawBytes(bytes, hit, rem)
      }
    } else {
      scanner.scanRawBytes(bytes, hit, rem)
    }
    for (let i = 0; i < candidates.length; i++) {
      const c = candidates[i]
      if (c && hit[i]) leaks.push(c.raw)
    }
  } catch {
    return diagnostic({ state: "failed", reason: "invalid-output", ...counts })
  }

  if (leaks.length) return diagnostic({ state: "failed", reason: "residual", ...counts }, leaks)
  return diagnostic({
    state: "unverified",
    reason: excludedValues ? "partial" : "known-values-only",
    ...counts,
  })
}

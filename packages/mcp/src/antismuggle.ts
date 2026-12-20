/**
 * Agent Proxy Anti-Smuggling Guard (CaMeL-lite defense for @maskera/mcp).
 *
 * Detects obfuscated exfiltration of active SessionVault secrets through
 * outbound tool calls or prompt-injected LLM request bodies:
 *   raw, base64, base64url, hex, url_encoded, delimiter_split, reversed,
 *   rot13, and json_field_split.
 *
 * Pure zero-dependency Aho-Corasick multi-pattern matcher: O(N) per inspection
 * regardless of vault size. Never logs or returns raw secret values.
 */

export type SmugglingChannel =
  | "raw"
  | "base64"
  | "hex"
  | "url_encoded"
  | "delimiter_split"
  | "json_field_split"
  | "reversed"
  | "rot13"

export interface SmugglingCheckResult {
  blocked: boolean
  channel: SmugglingChannel | null
  matchedToken: string | null
}

const MIN_SECRET_ALNUM_LEN = 6
const B64_CANDIDATE_RE = /[A-Za-z0-9+/_-]{12,}={0,2}/g
const PRINTABLE_SV_RE = /^[\x20-\x7EåäöÅÄÖ\s]+$/u
const NON_ALNUM_RE = /[^\p{L}\p{N}]+/gu
const HAS_NON_ASCII_RE = /[\u0080-\uffff]/
const ASCII_NON_ALNUM_RE = /[^a-z0-9]+/g

// Base64 / base64url value LUT for zero-alloc candidate prefiltering.
const B64_VAL = new Int8Array(128).fill(-1)
for (let c = 65; c <= 90; c++) B64_VAL[c] = c - 65
for (let c = 97; c <= 122; c++) B64_VAL[c] = c - 71
for (let c = 48; c <= 57; c++) B64_VAL[c] = c + 4
B64_VAL[43] = 62 // +
B64_VAL[45] = 62 // -
B64_VAL[47] = 63 // /
B64_VAL[95] = 63 // _

// UTF-8 byte classes reachable from PRINTABLE_SV_RE (/^[\x20-\x7EåäöÅÄÖ\s]+$/u):
// 0 = impossible, 1 = ASCII printable/ws, 2 = allowed multi-byte lead, 3 = UTF-8 continuation.
const SV_UTF8_CLASS = new Uint8Array(256)
for (let b = 0x09; b <= 0x0d; b++) SV_UTF8_CLASS[b] = 1
for (let b = 0x20; b <= 0x7e; b++) SV_UTF8_CLASS[b] = 1
SV_UTF8_CLASS[0xc2] = 2
SV_UTF8_CLASS[0xc3] = 2
SV_UTF8_CLASS[0xe2] = 2
SV_UTF8_CLASS[0xe3] = 2
SV_UTF8_CLASS[0xef] = 2
for (let b = 0x80; b <= 0xbf; b++) SV_UTF8_CLASS[b] = 3

const URL_PCT_RE = /%[0-9a-fA-F]{2}/

function mayDecodePrintableSv(candidate: string, unpaddedLen: number): boolean {
  // Caller guarantees >= 12 non-padding base64 chars; validate first 2-4 quads (6-12 decoded bytes).
  const limit = unpaddedLen >= 16 ? 16 : 8
  let prevClass = 1
  for (let off = 0; off < limit; off += 4) {
    const v0 = B64_VAL[candidate.charCodeAt(off)] ?? -1
    const v1 = B64_VAL[candidate.charCodeAt(off + 1)] ?? -1
    const v2 = B64_VAL[candidate.charCodeAt(off + 2)] ?? -1
    const v3 = B64_VAL[candidate.charCodeAt(off + 3)] ?? -1
    if ((v0 | v1 | v2 | v3) < 0) return true
    const b0 = (v0 << 2) | (v1 >> 4)
    const b1 = ((v1 & 15) << 4) | (v2 >> 2)
    const b2 = ((v2 & 3) << 6) | v3
    const c0 = SV_UTF8_CLASS[b0] as number
    if (c0 === 0 || (prevClass === 2 ? c0 !== 3 : prevClass === 1 && c0 === 3)) return false
    const c1 = SV_UTF8_CLASS[b1] as number
    if (c1 === 0 || (c0 === 2 ? c1 !== 3 : c0 === 1 && c1 === 3)) return false
    const c2 = SV_UTF8_CLASS[b2] as number
    if (c2 === 0 || (c1 === 2 ? c2 !== 3 : c1 === 1 && c2 === 3)) return false
    prevClass = c2
  }
  return true
}

function rot13(s: string): string {
  return s.replace(/[A-Za-z]/g, (c) => {
    const base = c <= "Z" ? 65 : 97
    return String.fromCharCode(((c.charCodeAt(0) - base + 13) % 26) + base)
  })
}

function normalizeAlnumLower(lower: string): string {
  if (!lower) return ""
  return HAS_NON_ASCII_RE.test(lower)
    ? lower.replace(NON_ALNUM_RE, "")
    : lower.replace(ASCII_NON_ALNUM_RE, "")
}

function normalizeAlnum(s: string): string {
  if (!s) return ""
  return normalizeAlnumLower(s.toLowerCase())
}

function reverseStr(s: string): string {
  return Array.from(s).reverse().join("")
}

/**
 * Compact Structure-of-Arrays Aho-Corasick automaton:
 * - Parallel Int32Arrays store node metadata and inline single-child edges
 *   (>95% of trie nodes have 0 or 1 child, avoiding per-node JS object and Map
 *   allocations).
 * - Small branching nodes use flat `[code, next, ...]` arrays; only wide nodes
 *   (>12 children) promote to a `Map`.
 * - A 128-entry `rootAscii` table makes root-state ASCII transitions a single
 *   typed-array load.
 */
class AhoCorasick<K> {
  private cap = 256
  private size = 1
  private fail = new Int32Array(256)
  private dictFail = new Int32Array(256).fill(-1)
  private outHead = new Int32Array(256).fill(-1)
  private edgeCode = new Int32Array(256).fill(-1)
  private edgeNext = new Int32Array(256)
  private readonly multiEdges: Array<number[] | Map<number, number>> = []
  private readonly outTokens: string[] = []
  private readonly outKinds: K[] = []
  private readonly outPrev: number[] = []
  private readonly rootAscii = new Int32Array(128)
  private patternCount = 0

  private grow(): void {
    const nextCap = this.cap * 2
    const growArr = (src: Int32Array, fillVal: number) => {
      const dst = new Int32Array(nextCap)
      if (fillVal !== 0) dst.fill(fillVal, this.cap)
      dst.set(src)
      return dst
    }
    this.fail = growArr(this.fail, 0)
    this.dictFail = growArr(this.dictFail, -1)
    this.outHead = growArr(this.outHead, -1)
    this.edgeCode = growArr(this.edgeCode, -1)
    this.edgeNext = growArr(this.edgeNext, 0)
    this.cap = nextCap
  }

  private getEdge(u: number, code: number): number {
    const ec = this.edgeCode[u] as number
    if (ec === code) return this.edgeNext[u] as number
    if (ec !== -2) return 0
    const m = this.multiEdges[this.edgeNext[u] as number] as number[] | Map<number, number>
    if (Array.isArray(m)) {
      for (let k = 0; k < m.length; k += 2) {
        if (m[k] === code) return m[k + 1] as number
      }
      return 0
    }
    return m.get(code) ?? 0
  }

  private setEdge(u: number, code: number, target: number): void {
    const ec = this.edgeCode[u] as number
    if (ec === -1) {
      this.edgeCode[u] = code
      this.edgeNext[u] = target
      return
    }
    if (ec >= 0) {
      const idx = this.multiEdges.length
      this.multiEdges.push([ec, this.edgeNext[u] as number, code, target])
      this.edgeCode[u] = -2
      this.edgeNext[u] = idx
      return
    }
    const slot = this.edgeNext[u] as number
    const m = this.multiEdges[slot] as number[] | Map<number, number>
    if (Array.isArray(m)) {
      if (m.length >= 24) {
        const map = new Map<number, number>()
        for (let k = 0; k < m.length; k += 2) map.set(m[k] as number, m[k + 1] as number)
        map.set(code, target)
        this.multiEdges[slot] = map
      } else {
        m.push(code, target)
      }
    } else {
      m.set(code, target)
    }
  }

  addPattern(pattern: string, token: string, kind: K): void {
    if (!pattern) return
    let cur = 0
    for (let i = 0; i < pattern.length; i++) {
      const code = pattern.charCodeAt(i)
      let nextIdx = this.getEdge(cur, code)
      if (nextIdx === 0) {
        if (this.size === this.cap) this.grow()
        nextIdx = this.size++
        this.setEdge(cur, code, nextIdx)
      }
      cur = nextIdx
    }
    const outIdx = this.outTokens.length
    this.outTokens.push(token)
    this.outKinds.push(kind)
    this.outPrev.push(this.outHead[cur] as number)
    this.outHead[cur] = outIdx
    this.patternCount += 1
  }

  compile(): void {
    if (this.patternCount === 0) return
    if (this.cap > this.size + 1024 && this.cap > (this.size * 5) >> 2) {
      const n = this.size
      this.fail = this.fail.slice(0, n)
      this.dictFail = this.dictFail.slice(0, n)
      this.outHead = this.outHead.slice(0, n)
      this.edgeCode = this.edgeCode.slice(0, n)
      this.edgeNext = this.edgeNext.slice(0, n)
      this.cap = n
    }
    const queue = new Int32Array(this.size)
    let qHead = 0
    let qTail = 0
    const fail = this.fail
    const dictFail = this.dictFail
    const outHead = this.outHead
    const edgeCode = this.edgeCode
    const edgeNext = this.edgeNext
    const multiEdges = this.multiEdges
    const rootAscii = this.rootAscii

    const enqueueRootChild = (code: number, child: number) => {
      if (code < 128) rootAscii[code] = child
      fail[child] = 0
      dictFail[child] = -1
      queue[qTail++] = child
    }

    const rEc = edgeCode[0] as number
    if (rEc >= 0) {
      enqueueRootChild(rEc, edgeNext[0] as number)
    } else if (rEc === -2) {
      const m = multiEdges[edgeNext[0] as number] as number[] | Map<number, number>
      if (Array.isArray(m)) {
        for (let k = 0; k < m.length; k += 2) enqueueRootChild(m[k] as number, m[k + 1] as number)
      } else {
        for (const [code, child] of m) enqueueRootChild(code, child)
      }
    }

    const stepEdge = (u: number, code: number): number => {
      if (u === 0 && code < 128) return rootAscii[code] as number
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

    const linkChild = (uFail: number, code: number, v: number) => {
      let f = uFail
      let ft = stepEdge(f, code)
      while (ft === 0 && f !== 0) {
        f = fail[f] as number
        ft = stepEdge(f, code)
      }
      fail[v] = ft
      dictFail[v] = (outHead[ft] as number) >= 0 ? ft : (dictFail[ft] as number)
      queue[qTail++] = v
    }

    while (qHead < qTail) {
      const u = queue[qHead++] as number
      const uFail = fail[u] as number
      const ec = edgeCode[u] as number
      if (ec >= 0) {
        linkChild(uFail, ec, edgeNext[u] as number)
      } else if (ec === -2) {
        const m = multiEdges[edgeNext[u] as number] as number[] | Map<number, number>
        if (Array.isArray(m)) {
          for (let k = 0; k < m.length; k += 2) linkChild(uFail, m[k] as number, m[k + 1] as number)
        } else {
          for (const [code, v] of m) linkChild(uFail, code, v)
        }
      }
    }
  }

  /**
   * Scans `text` in O(text.length + matches). Return `true` from `onMatch` to
   * stop scanning early.
   */
  scan(text: string, onMatch: (token: string, kind: K) => boolean | void): void {
    if (this.patternCount === 0 || !text) return
    const fail = this.fail
    const dictFail = this.dictFail
    const outHead = this.outHead
    const edgeCode = this.edgeCode
    const edgeNext = this.edgeNext
    const multiEdges = this.multiEdges
    const outTokens = this.outTokens
    const outKinds = this.outKinds
    const outPrev = this.outPrev
    const rootAscii = this.rootAscii
    let state = 0

    for (let i = 0, len = text.length; i < len; i++) {
      const code = text.charCodeAt(i)
      if (state === 0) {
        state = code < 128 ? (rootAscii[code] as number) : this.getEdge(0, code)
      } else {
        let next = 0
        for (;;) {
          if (state === 0) {
            next = code < 128 ? (rootAscii[code] as number) : this.getEdge(0, code)
            break
          }
          const ec = edgeCode[state] as number
          if (ec === code) {
            next = edgeNext[state] as number
            break
          }
          if (ec === -2) {
            const m = multiEdges[edgeNext[state] as number] as number[] | Map<number, number>
            if (Array.isArray(m)) {
              for (let k = 0; k < m.length; k += 2) {
                if (m[k] === code) {
                  next = m[k + 1] as number
                  break
                }
              }
            } else {
              next = m.get(code) ?? 0
            }
            if (next !== 0) break
          }
          state = fail[state] as number
        }
        state = next
      }

      let cur = (outHead[state] as number) >= 0 ? state : (dictFail[state] as number)
      while (cur >= 0) {
        let oi = outHead[cur] as number
        while (oi >= 0) {
          if (onMatch(outTokens[oi] as string, outKinds[oi] as K) === true) return
          oi = outPrev[oi] as number
        }
        cur = dictFail[cur] as number
      }
    }
  }
}

type LowerKind = "raw" | "hex" | "url_encoded"
type AlnumKind = "alnum" | "rev" | "rot"

function extractScalarAlnum(payload: unknown): string {
  let structured: unknown = payload
  if (typeof payload === "string") {
    const trimmed = payload.trim()
    if (
      (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
      (trimmed.startsWith("[") && trimmed.endsWith("]"))
    ) {
      try {
        structured = JSON.parse(trimmed)
      } catch {
        return ""
      }
    } else {
      return ""
    }
  }
  if (typeof structured !== "object" || structured === null) return ""
  const parts: string[] = []
  const walk = (v: unknown): void => {
    if (typeof v === "string") parts.push(v)
    else if (typeof v === "number" && Number.isFinite(v)) parts.push(String(v))
    else if (Array.isArray(v)) {
      for (const item of v) walk(item)
    } else if (v && typeof v === "object") {
      const rec = v as Record<string, unknown>
      for (const k in rec) {
        if (Object.hasOwn(rec, k)) walk(rec[k])
      }
    }
  }
  walk(structured)
  return parts.length > 0 ? normalizeAlnum(parts.join("")) : ""
}

/**
 * Compile fast Aho-Corasick multi-pattern automatons for a map of
 * `placeholder -> rawSecret` entries from SessionVault.
 */
export class AntiSmugglingGuard {
  private readonly rawAutomaton = new AhoCorasick<"base64">()
  private readonly lowerAutomaton = new AhoCorasick<LowerKind>()
  private readonly alnumAutomaton = new AhoCorasick<AlnumKind>()
  private readonly hasEntries: boolean

  constructor(secretMap: Readonly<Record<string, string>>) {
    let count = 0
    for (const [token, raw] of Object.entries(secretMap)) {
      const alnum = normalizeAlnum(raw)
      if (alnum.length < MIN_SECRET_ALNUM_LEN) continue
      count += 1
      const lower = raw.toLowerCase()
      const revAlnum = reverseStr(alnum)
      const rotAlnum = normalizeAlnum(rot13(raw))
      const rawBuf = Buffer.from(raw, "utf8")
      const alnumBuf = Buffer.from(alnum, "utf8")
      const b64 = rawBuf.toString("base64").replace(/=+$/, "")
      const b64Url = b64.replace(/\+/g, "-").replace(/\//g, "_")
      const b64Alnum = alnumBuf.toString("base64").replace(/=+$/, "")
      const hex = rawBuf.toString("hex")
      const hexAlnum = alnumBuf.toString("hex")
      const urlEnc = encodeURIComponent(raw).toLowerCase()

      this.rawAutomaton.addPattern(b64, token, "base64")
      if (b64Url !== b64) this.rawAutomaton.addPattern(b64Url, token, "base64")
      if (b64Alnum !== b64 && b64Alnum !== b64Url) {
        this.rawAutomaton.addPattern(b64Alnum, token, "base64")
      }

      this.lowerAutomaton.addPattern(lower, token, "raw")
      this.lowerAutomaton.addPattern(hex, token, "hex")
      if (hexAlnum !== hex) this.lowerAutomaton.addPattern(hexAlnum, token, "hex")
      if (urlEnc !== lower) this.lowerAutomaton.addPattern(urlEnc, token, "url_encoded")

      this.alnumAutomaton.addPattern(alnum, token, "alnum")
      this.alnumAutomaton.addPattern(revAlnum, token, "rev")
      if (rotAlnum !== alnum) this.alnumAutomaton.addPattern(rotAlnum, token, "rot")
    }
    this.hasEntries = count > 0
    if (this.hasEntries) {
      this.rawAutomaton.compile()
      this.lowerAutomaton.compile()
      this.alnumAutomaton.compile()
    }
  }

  /** Inspect an outbound string or structured JSON payload for smuggled vault secrets. */
  inspect(payload: unknown): SmugglingCheckResult {
    if (!this.hasEntries) {
      return { blocked: false, channel: null, matchedToken: null }
    }

    const rawStr = typeof payload === "string" ? payload : JSON.stringify(payload ?? "")
    const lower = rawStr.toLowerCase()

    // 1. Direct lower scan: raw > hex > url_encoded. Short-circuit immediately on raw.
    let rawHit: string | null = null
    let hexHit: string | null = null
    let urlHit: string | null = null
    this.lowerAutomaton.scan(lower, (token, kind) => {
      if (kind === "raw") {
        rawHit = token
        return true
      }
      if (kind === "hex" && hexHit === null) {
        hexHit = token
      } else if (kind === "url_encoded" && urlHit === null) {
        urlHit = token
      }
    })
    if (rawHit !== null) {
      return { blocked: true, channel: "raw", matchedToken: rawHit }
    }

    // 2. Base64 channel (precedence 2, above hex): direct b64/b64Url/b64Alnum first.
    let b64Hit: string | null = null
    this.rawAutomaton.scan(rawStr, (token) => {
      b64Hit = token
      return true
    })
    if (b64Hit !== null) {
      return { blocked: true, channel: "base64", matchedToken: b64Hit }
    }

    // Decoded base64 candidates (skip impossible unpadded lengths mod 4 === 1
    // and candidates whose first 6 decoded bytes cannot be printable Swedish/ASCII UTF-8).
    B64_CANDIDATE_RE.lastIndex = 0
    let decParts: string[] | null = null
    for (let m = B64_CANDIDATE_RE.exec(rawStr); m !== null; m = B64_CANDIDATE_RE.exec(rawStr)) {
      const candidate = m[0]
      let unpaddedLen = candidate.length
      while (unpaddedLen > 0 && candidate.charCodeAt(unpaddedLen - 1) === 61) unpaddedLen -= 1
      if ((unpaddedLen & 3) === 1 || !mayDecodePrintableSv(candidate, unpaddedLen)) continue
      try {
        const norm =
          candidate.includes("-") || candidate.includes("_")
            ? candidate.replace(/-/g, "+").replace(/_/g, "/")
            : candidate
        const txt = Buffer.from(norm, "base64").toString("utf8")
        if (PRINTABLE_SV_RE.test(txt)) {
          if (!decParts) decParts = []
          decParts.push(txt)
        }
      } catch {
        // Ignore non-base64 sequences.
      }
    }
    if (decParts && decParts.length > 0) {
      const decodedB64Alnum = normalizeAlnum(decParts.join(" "))
      this.alnumAutomaton.scan(decodedB64Alnum, (token, kind) => {
        if (kind === "alnum") {
          b64Hit = token
          return true
        }
      })
      if (b64Hit !== null) {
        return { blocked: true, channel: "base64", matchedToken: b64Hit }
      }
    }

    // 3. Hex channel (precedence 3).
    if (hexHit !== null) {
      return { blocked: true, channel: "hex", matchedToken: hexHit }
    }

    // 4. URL-encoded channel (precedence 4).
    if (urlHit !== null) {
      return { blocked: true, channel: "url_encoded", matchedToken: urlHit }
    }
    if (rawStr.includes("%") && URL_PCT_RE.test(rawStr)) {
      let urlDecodedAlnum = ""
      try {
        urlDecodedAlnum = normalizeAlnum(decodeURIComponent(rawStr))
      } catch {
        urlDecodedAlnum = normalizeAlnum(
          rawStr.replace(/%[0-9a-fA-F]{2}/g, (m) => {
            try {
              return decodeURIComponent(m)
            } catch {
              return m
            }
          }),
        )
      }
      if (urlDecodedAlnum) {
        this.alnumAutomaton.scan(urlDecodedAlnum, (token, kind) => {
          if (kind === "alnum") {
            urlHit = token
            return true
          }
        })
        if (urlHit !== null) {
          return { blocked: true, channel: "url_encoded", matchedToken: urlHit }
        }
      }
    }

    // 5. Delimiter-split (alnum) + capture reversed/rot13 in the same single scan.
    const alnum = normalizeAlnumLower(lower)
    let delimHit: string | null = null
    let revHit: string | null = null
    let rotHit: string | null = null
    this.alnumAutomaton.scan(alnum, (token, kind) => {
      if (kind === "alnum") {
        delimHit = token
        return true
      }
      if (kind === "rev" && revHit === null) {
        revHit = token
      } else if (kind === "rot" && rotHit === null) {
        rotHit = token
      }
    })
    if (delimHit !== null) {
      return { blocked: true, channel: "delimiter_split", matchedToken: delimHit }
    }

    // 6. JSON field-split (scalarAlnum) + fallback reversed/rot13 on scalars.
    // Skip redundant AC scan when scalarAlnum is empty or identical to alnum.
    const scalarAlnum = extractScalarAlnum(payload)
    if (scalarAlnum && scalarAlnum !== alnum) {
      let jsonSplitHit: string | null = null
      this.alnumAutomaton.scan(scalarAlnum, (token, kind) => {
        if (kind === "alnum") {
          jsonSplitHit = token
          return true
        }
        if (kind === "rev" && revHit === null) {
          revHit = token
        } else if (kind === "rot" && rotHit === null) {
          rotHit = token
        }
      })
      if (jsonSplitHit !== null) {
        return { blocked: true, channel: "json_field_split", matchedToken: jsonSplitHit }
      }
    }

    // 7. Reversed (precedence 7).
    if (revHit !== null) {
      return { blocked: true, channel: "reversed", matchedToken: revHit }
    }

    // 8. ROT13 (precedence 8).
    if (rotHit !== null) {
      return { blocked: true, channel: "rot13", matchedToken: rotHit }
    }

    return { blocked: false, channel: null, matchedToken: null }
  }
}

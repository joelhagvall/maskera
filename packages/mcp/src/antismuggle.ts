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
const NON_ALNUM_RE = /[^\p{L}\p{N}]/gu

function rot13(s: string): string {
  return s.replace(/[A-Za-z]/g, (c) => {
    const base = c <= "Z" ? 65 : 97
    return String.fromCharCode(((c.charCodeAt(0) - base + 13) % 26) + base)
  })
}

function normalizeAlnum(s: string): string {
  return s.toLowerCase().replace(NON_ALNUM_RE, "")
}

function reverseStr(s: string): string {
  return Array.from(s).reverse().join("")
}

interface AcOutput<K> {
  readonly token: string
  readonly kind: K
}

interface AcNode<K> {
  readonly next: Map<number, number>
  fail: number
  dictFail: number
  out: AcOutput<K>[] | null
}

class AhoCorasick<K> {
  private readonly nodes: AcNode<K>[] = [{ next: new Map(), fail: 0, dictFail: -1, out: null }]
  private patternCount = 0

  addPattern(pattern: string, token: string, kind: K): void {
    if (!pattern) return
    let cur = 0
    for (let i = 0; i < pattern.length; i++) {
      const code = pattern.charCodeAt(i)
      const node = this.nodes[cur] as AcNode<K>
      let nextIdx = node.next.get(code)
      if (nextIdx === undefined) {
        nextIdx = this.nodes.length
        this.nodes.push({ next: new Map(), fail: 0, dictFail: -1, out: null })
        node.next.set(code, nextIdx)
      }
      cur = nextIdx
    }
    const leaf = this.nodes[cur] as AcNode<K>
    if (!leaf.out) leaf.out = []
    leaf.out.push({ token, kind })
    this.patternCount += 1
  }

  compile(): void {
    if (this.patternCount === 0) return
    const queue: number[] = []
    const root = this.nodes[0] as AcNode<K>
    for (const childIdx of root.next.values()) {
      const child = this.nodes[childIdx] as AcNode<K>
      child.fail = 0
      child.dictFail = -1
      queue.push(childIdx)
    }
    for (let head = 0; head < queue.length; head++) {
      const u = queue[head] as number
      const uNode = this.nodes[u] as AcNode<K>
      for (const [code, v] of uNode.next) {
        let f = uNode.fail
        while (f !== 0 && !(this.nodes[f] as AcNode<K>).next.has(code)) {
          f = (this.nodes[f] as AcNode<K>).fail
        }
        const failTarget = (this.nodes[f] as AcNode<K>).next.get(code) ?? 0
        const vNode = this.nodes[v] as AcNode<K>
        vNode.fail = failTarget
        const failNode = this.nodes[failTarget] as AcNode<K>
        vNode.dictFail = failNode.out !== null ? failTarget : failNode.dictFail
        queue.push(v)
      }
    }
  }

  /**
   * Scans `text` in O(text.length + matches). Return `true` from `onMatch` to
   * stop scanning early.
   */
  scan(text: string, onMatch: (token: string, kind: K) => boolean | void): void {
    if (this.patternCount === 0 || !text) return
    const nodes = this.nodes
    let state = 0
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i)
      while (state !== 0 && !(nodes[state] as AcNode<K>).next.has(code)) {
        state = (nodes[state] as AcNode<K>).fail
      }
      state = (nodes[state] as AcNode<K>).next.get(code) ?? 0
      let cur =
        (nodes[state] as AcNode<K>).out !== null ? state : (nodes[state] as AcNode<K>).dictFail
      while (cur >= 0) {
        const out = (nodes[cur] as AcNode<K>).out
        if (out !== null) {
          for (let k = 0; k < out.length; k++) {
            const item = out[k] as AcOutput<K>
            if (onMatch(item.token, item.kind) === true) return
          }
        }
        cur = (nodes[cur] as AcNode<K>).dictFail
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
      for (const item of Object.values(v as Record<string, unknown>)) walk(item)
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
      const b64 = Buffer.from(raw, "utf8").toString("base64").replace(/=+$/, "")
      const b64Url = b64.replace(/\+/g, "-").replace(/\//g, "_")
      const b64Alnum = Buffer.from(alnum, "utf8").toString("base64").replace(/=+$/, "")
      const hex = Buffer.from(raw, "utf8").toString("hex")
      const hexAlnum = Buffer.from(alnum, "utf8").toString("hex")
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

    // Decoded base64 candidates (skip impossible unpadded lengths mod 4 === 1).
    B64_CANDIDATE_RE.lastIndex = 0
    let decParts: string[] | null = null
    for (let m = B64_CANDIDATE_RE.exec(rawStr); m !== null; m = B64_CANDIDATE_RE.exec(rawStr)) {
      const candidate = m[0]
      let unpaddedLen = candidate.length
      while (unpaddedLen > 0 && candidate.charCodeAt(unpaddedLen - 1) === 61) unpaddedLen -= 1
      if ((unpaddedLen & 3) === 1) continue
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
    if (rawStr.includes("%")) {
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
    const alnum = normalizeAlnum(rawStr)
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
    const scalarAlnum = extractScalarAlnum(payload)
    if (scalarAlnum) {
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

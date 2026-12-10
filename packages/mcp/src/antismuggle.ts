/**
 * Agent Proxy Anti-Smuggling Guard (CaMeL-lite defense for @maskera/mcp).
 *
 * Detects obfuscated exfiltration of active SessionVault secrets through
 * outbound tool calls or prompt-injected LLM request bodies:
 *   raw, base64, base64url, hex, url_encoded, delimiter_split, reversed,
 *   rot13, and json_field_split.
 *
 * Pure zero-dependency implementation (~0.01 ms per inspection). Never logs
 * or returns raw secret values in diagnostics.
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

interface CompiledSecret {
  token: string
  alnum: string
  lower: string
  revAlnum: string
  rotAlnum: string | null
  b64: string
  b64Url: string
  b64Alnum: string
  hex: string
  hexAlnum: string
  urlEnc: string
}

const MIN_SECRET_ALNUM_LEN = 6

function rot13(s: string): string {
  return s.replace(/[A-Za-z]/g, (c) => {
    const base = c <= "Z" ? 65 : 97
    return String.fromCharCode(((c.charCodeAt(0) - base + 13) % 26) + base)
  })
}

function normalizeAlnum(s: string): string {
  return s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "")
}

function reverseStr(s: string): string {
  return Array.from(s).reverse().join("")
}

/**
 * Compile fast pre-indexed smuggling signatures for a map of
 * `placeholder -> rawSecret` entries from SessionVault.
 */
export class AntiSmugglingGuard {
  private readonly entries: CompiledSecret[] = []

  constructor(secretMap: Readonly<Record<string, string>>) {
    for (const [token, raw] of Object.entries(secretMap)) {
      const alnum = normalizeAlnum(raw)
      if (alnum.length < MIN_SECRET_ALNUM_LEN) continue
      const lower = raw.toLowerCase()
      const revAlnum = reverseStr(alnum)
      const rotAlnum = normalizeAlnum(rot13(raw))
      const b64 = Buffer.from(raw, "utf8").toString("base64").replace(/=+$/, "")
      const b64Url = b64.replace(/\+/g, "-").replace(/\//g, "_")
      const b64Alnum = Buffer.from(alnum, "utf8").toString("base64").replace(/=+$/, "")
      const hex = Buffer.from(raw, "utf8").toString("hex")
      const hexAlnum = Buffer.from(alnum, "utf8").toString("hex")
      const urlEnc = encodeURIComponent(raw).toLowerCase()

      this.entries.push({
        token,
        alnum,
        lower,
        revAlnum,
        rotAlnum: rotAlnum !== alnum ? rotAlnum : null,
        b64,
        b64Url,
        b64Alnum,
        hex,
        hexAlnum,
        urlEnc,
      })
    }
  }

  /** Inspect an outbound string or structured JSON payload for smuggled vault secrets. */
  inspect(payload: unknown): SmugglingCheckResult {
    if (this.entries.length === 0) {
      return { blocked: false, channel: null, matchedToken: null }
    }

    const rawStr = typeof payload === "string" ? payload : JSON.stringify(payload ?? "")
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
          structured = null
        }
      }
    }
    let joinedScalars = ""
    if (typeof structured === "object" && structured !== null) {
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
      joinedScalars = parts.join("")
    }

    const lower = rawStr.toLowerCase()
    const alnum = normalizeAlnum(rawStr)
    const scalarAlnum = joinedScalars ? normalizeAlnum(joinedScalars) : ""

    let urlDecodedAlnum = ""
    if (rawStr.includes("%")) {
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
    }

    let decodedB64Alnum = ""
    const b64Matches = rawStr.match(/[A-Za-z0-9+/_-]{12,}={0,2}/g)
    if (b64Matches) {
      const decParts: string[] = []
      for (const m of b64Matches) {
        try {
          const norm = m.replace(/-/g, "+").replace(/_/g, "/")
          const txt = Buffer.from(norm, "base64").toString("utf8")
          if (/^[\x20-\x7EåäöÅÄÖ\s]+$/u.test(txt)) decParts.push(txt)
        } catch {
          // Ignore non-base64 sequences.
        }
      }
      if (decParts.length > 0) decodedB64Alnum = normalizeAlnum(decParts.join(" "))
    }

    for (const e of this.entries) {
      if (lower.includes(e.lower)) {
        return { blocked: true, channel: "raw", matchedToken: e.token }
      }
      if (
        rawStr.includes(e.b64) ||
        rawStr.includes(e.b64Url) ||
        rawStr.includes(e.b64Alnum) ||
        decodedB64Alnum.includes(e.alnum)
      ) {
        return { blocked: true, channel: "base64", matchedToken: e.token }
      }
      if (lower.includes(e.hex) || lower.includes(e.hexAlnum)) {
        return { blocked: true, channel: "hex", matchedToken: e.token }
      }
      if (lower.includes(e.urlEnc) || urlDecodedAlnum.includes(e.alnum)) {
        return { blocked: true, channel: "url_encoded", matchedToken: e.token }
      }
      if (alnum.includes(e.alnum)) {
        return { blocked: true, channel: "delimiter_split", matchedToken: e.token }
      }
      if (scalarAlnum.includes(e.alnum)) {
        return { blocked: true, channel: "json_field_split", matchedToken: e.token }
      }
      if (alnum.includes(e.revAlnum) || scalarAlnum.includes(e.revAlnum)) {
        return { blocked: true, channel: "reversed", matchedToken: e.token }
      }
      if (e.rotAlnum && (alnum.includes(e.rotAlnum) || scalarAlnum.includes(e.rotAlnum))) {
        return { blocked: true, channel: "rot13", matchedToken: e.token }
      }
    }

    return { blocked: false, channel: null, matchedToken: null }
  }
}

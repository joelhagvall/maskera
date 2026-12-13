import { extractImageMetadata, isPng } from "./image"
import { extractPdf } from "./pdf"
import type { FileFormat, FileVerification, FileVerificationResult } from "./types"
import { decodeOfficeXml, decodeUtf8, encodeUtf8, unescapeXml, unzipSafely } from "./xml"

const normLeak = (v: string) => v.replace(/\s+/g, " ").trim().toLowerCase()
const lowerL1 = (b: number) =>
  (b >= 65 && b <= 90) || (b >= 192 && b <= 214) || (b >= 216 && b <= 222) ? b + 32 : b
const isWsU = (u: number) =>
  u === 32 ||
  (u >= 9 && u <= 13) ||
  u === 160 ||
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

function hasL1(b: Uint8Array, s: string): boolean {
  const len = b.byteLength
  const n = s.length
  if (len < n) return false
  const lo = s.charCodeAt(0)
  const up = (s[0] ?? "").toUpperCase().charCodeAt(0)
  const hi = up <= 255 ? up : lo
  for (const f of lo === hi ? [lo] : [lo, hi]) {
    for (let i = b.indexOf(f); i !== -1; i = b.indexOf(f, i + 1)) {
      let p = i + 1
      let j = 1
      for (; j < n; j++) {
        const w = s.charCodeAt(j)
        if (w === 32) {
          const q = skipByteWs(b, p, true)
          if (q === p) break
          p = q
        } else if (p < len && lowerL1(b[p] as number) === w) p++
        else break
      }
      if (j === n) return true
    }
  }
  return false
}

function hasUtf8(b: Uint8Array, s: string): boolean {
  const toks: Array<[Uint8Array, Uint8Array | null] | null> = []
  for (const ch of s) {
    if (ch === " ") toks.push(null)
    else {
      const up = ch.toUpperCase()
      toks.push([encodeUtf8(ch), up !== ch && up.length === 1 ? encodeUtf8(up) : null])
    }
  }
  const t0 = toks[0]
  if (!t0) return false
  for (const pat of t0[1] ? [t0[0], t0[1]] : [t0[0]]) {
    const last = pat.byteLength - 1
    const nd = pat[last]!
    for (let i = b.indexOf(nd, last); i !== -1; i = b.indexOf(nd, i + 1)) {
      if (!matchAt(b, i - last, pat)) continue
      let p = i + 1
      let j = 1
      for (; j < toks.length; j++) {
        const t = toks[j]
        if (!t) {
          const q = skipByteWs(b, p, false)
          if (q === p) break
          p = q
        } else if (matchAt(b, p, t[0])) p += t[0].byteLength
        else if (t[1] && matchAt(b, p, t[1])) p += t[1].byteLength
        else break
      }
      if (j === toks.length) return true
    }
  }
  return false
}

function hasUtf16Be(b: Uint8Array, s: string): boolean {
  const len = b.byteLength
  const n = s.length
  if (len < n * 2) return false
  const lo = new Uint16Array(n)
  const hi = new Uint16Array(n)
  for (let i = 0; i < n; i++) {
    const c = s.charCodeAt(i)
    const u = s[i]!.toUpperCase()
    lo[i] = c
    hi[i] = u.length === 1 ? u.charCodeAt(0) : c
  }
  for (const c0 of lo[0] === hi[0] ? [lo[0]!] : [lo[0]!, hi[0]!]) {
    const hb = c0 >> 8
    const lb = c0 & 255
    const byLo = lb !== 0
    const nd = byLo ? lb : hb
    for (let i = b.indexOf(nd, byLo ? 1 : 0); i !== -1; i = b.indexOf(nd, i + 1)) {
      const st = byLo ? i - 1 : i
      if (st + 2 > len || b[st] !== hb || b[st + 1] !== lb) continue
      let p = st + 2
      let j = 1
      for (; j < n; j++) {
        const wl = lo[j]!
        if (wl === 32) {
          const ws = p
          while (p + 1 < len && isWsU((b[p]! << 8) | b[p + 1]!)) p += 2
          if (p === ws) break
        } else {
          if (p + 1 >= len) break
          const cu = (b[p]! << 8) | b[p + 1]!
          if (cu !== wl && cu !== hi[j]!) break
          p += 2
        }
      }
      if (j === n) return true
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
    if (format === "text") {
      const hay = normLeak(decodeUtf8(bytes))
      for (const c of candidates) if (hay.includes(c.norm)) leaks.push(c.raw)
    } else if (format === "docx" || format === "xlsx") {
      const archive = unzipSafely(bytes, (name) => /\.(?:xml|rels)$/i.test(name))
      const found = new Set<string>()
      const rem = new Set(candidates)
      for (const data of Object.values(archive)) {
        if (rem.size === 0) break
        const xml = decodeOfficeXml(data)
        const h1 = normLeak(unescapeXml(xml))
        const h2 = normLeak(unescapeXml(xml.replace(/<[^>]+>/g, "")))
        for (const c of rem) {
          if (h1.includes(c.norm) || h2.includes(c.norm)) {
            found.add(c.norm)
            rem.delete(c)
          }
        }
      }
      for (const c of candidates) if (found.has(c.norm)) leaks.push(c.raw)
    } else if (format === "pdf") {
      const ext = await extractPdf(bytes, {
        pdfWorkerSrc: options?.pdfWorkerSrc,
        skipScannedDetection: true,
      })
      const hay = normLeak(`${ext.text}\n${Object.values(ext.metadata).join("\n")}`)
      for (const c of candidates) {
        if (hay.includes(c.norm) || rawBytesHaveSecret(bytes, c.norm)) leaks.push(c.raw)
      }
    } else {
      for (const c of candidates) if (rawBytesHaveSecret(bytes, c.norm)) leaks.push(c.raw)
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

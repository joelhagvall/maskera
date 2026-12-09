import { LETTER, nextCodePoint, prevCodePoint, WHITESPACE } from "./constants"

/**
 * Cut an over-long chunk in two with overlap so entities on the seam appear
 * whole in one half, while guaranteeing strict progress (`leftEnd < len`, `0 < rightStart`).
 */
export function splitPoint(chunk: string): { leftEnd: number; rightStart: number } {
  const half = Math.floor(chunk.length / 2)
  const overlap = Math.min(100, Math.floor(chunk.length / 8))
  let mid = half
  for (let i = half; i > half - 200 && i > 1; i--) {
    if (WHITESPACE.test(chunk[i] ?? "")) {
      mid = i
      break
    }
  }
  if (mid + overlap >= chunk.length || mid <= overlap) mid = half
  return { leftEnd: mid + overlap, rightStart: mid - overlap }
}

export function splitParagraphSpans(text: string): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = []
  const sep = /\r?\n[ \t]*\r?\n+/g
  let last = 0
  for (let m = sep.exec(text); m !== null; m = sep.exec(text)) {
    if (m.index > last) spans.push({ start: last, end: m.index })
    last = m.index + m[0].length
  }
  if (last < text.length) spans.push({ start: last, end: text.length })
  return spans
}

/**
 * Snap a proposed chunk end back to the nearest sentence boundary within 200
 * chars, else nearest whitespace within 200 chars.
 */
export function snapChunkEnd(text: string, start: number, proposedEnd: number): number {
  if (proposedEnd >= text.length) return text.length
  const floor = Math.max(start + 1, proposedEnd - 200)
  let wsFallback = -1
  for (let i = proposedEnd; i > floor; i--) {
    const ch = text[i - 1] ?? ""
    if (ch === "\n") return i
    if ((ch === "." || ch === "!" || ch === "?") && WHITESPACE.test(text[i] ?? "")) {
      return i
    }
    if (wsFallback < 0 && WHITESPACE.test(text[i] ?? "")) {
      wsFallback = i
    }
  }
  return wsFallback > start ? wsFallback : proposedEnd
}

export function endsAtSentenceBoundary(text: string, end: number): boolean {
  if (end <= 0 || end >= text.length) return true
  const prev = text[end - 1] ?? ""
  if (prev === "\n") return true
  return (prev === "." || prev === "!" || prev === "?") && WHITESPACE.test(text[end] ?? "")
}

export function skipSpaces(text: string, index: number): number {
  let i = index
  while (i < text.length && WHITESPACE.test(text[i] ?? "")) i++
  return i
}

export function snapOverlapStart(text: string, minIndex: number, proposedStart: number): number {
  if (proposedStart <= minIndex) return minIndex
  const ceil = Math.min(text.length, proposedStart + 40)
  for (let i = proposedStart; i < ceil; i++) {
    if (WHITESPACE.test(text[i] ?? "")) return i + 1
  }
  return proposedStart
}

export function isWholeWord(text: string, start: number, end: number): boolean {
  return !LETTER.test(prevCodePoint(text, start)) && !LETTER.test(nextCodePoint(text, end))
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])
const SHA256_W = new Uint32Array(64)
const UTF8_ENCODER = new TextEncoder()

/** Synchronous, zero-dependency FIPS 180-4 SHA-256 hex digest for chunk caching. */
export function sha256Hex(input: string): string {
  const bytes = UTF8_ENCODER.encode(input)
  const bitLen = bytes.length * 8
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64
  const padded = new Uint8Array(paddedLen)
  padded.set(bytes)
  padded[bytes.length] = 0x80
  const view = new DataView(padded.buffer)
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false)
  view.setUint32(paddedLen - 4, bitLen >>> 0, false)

  let h0 = 0x6a09e667
  let h1 = 0xbb67ae85
  let h2 = 0x3c6ef372
  let h3 = 0xa54ff53a
  let h4 = 0x510e527f
  let h5 = 0x9b05688c
  let h6 = 0x1f83d9ab
  let h7 = 0x5be0cd19

  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) SHA256_W[i] = view.getUint32(off + i * 4, false)
    for (let i = 16; i < 64; i++) {
      const w15 = SHA256_W[i - 15] as number
      const w2 = SHA256_W[i - 2] as number
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3)
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10)
      SHA256_W[i] = ((SHA256_W[i - 16] as number) + s0 + (SHA256_W[i - 7] as number) + s1) >>> 0
    }
    let a = h0
    let b = h1
    let c = h2
    let d = h3
    let e = h4
    let f = h5
    let g = h6
    let h = h7
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))
      const ch = (e & f) ^ (~e & g)
      const t1 = (h + S1 + ch + (SHA256_K[i] as number) + (SHA256_W[i] as number)) >>> 0
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const t2 = (S0 + maj) >>> 0
      h = g
      g = f
      f = e
      e = (d + t1) >>> 0
      d = c
      c = b
      b = a
      a = (t1 + t2) >>> 0
    }
    h0 = (h0 + a) >>> 0
    h1 = (h1 + b) >>> 0
    h2 = (h2 + c) >>> 0
    h3 = (h3 + d) >>> 0
    h4 = (h4 + e) >>> 0
    h5 = (h5 + f) >>> 0
    h6 = (h6 + g) >>> 0
    h7 = (h7 + h) >>> 0
  }

  return (
    h0.toString(16).padStart(8, "0") +
    h1.toString(16).padStart(8, "0") +
    h2.toString(16).padStart(8, "0") +
    h3.toString(16).padStart(8, "0") +
    h4.toString(16).padStart(8, "0") +
    h5.toString(16).padStart(8, "0") +
    h6.toString(16).padStart(8, "0") +
    h7.toString(16).padStart(8, "0")
  )
}

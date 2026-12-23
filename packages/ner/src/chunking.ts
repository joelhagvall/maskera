import { isWhitespaceAt, LETTER, nextCodePoint, prevCodePoint } from "./constants"

/**
 * Cut an over-long chunk in two with overlap so entities on the seam appear
 * whole in one half, while guaranteeing strict progress (`leftEnd < len`, `0 < rightStart`).
 */
export function splitPoint(chunk: string): { leftEnd: number; rightStart: number } {
  const half = chunk.length >> 1
  const overlap = Math.min(100, chunk.length >> 3)
  let mid = half
  for (let i = half; i > half - 200 && i > 1; i--) {
    if (isWhitespaceAt(chunk, i)) {
      mid = i
      break
    }
  }
  if (mid + overlap >= chunk.length || mid <= overlap) mid = half
  return { leftEnd: mid + overlap, rightStart: mid - overlap }
}

const ABBREV_NL =
  /(?:^|[\s(,])(?:ab|bl\.a|ca|d\.v\.s|dr|ev|fr|kl|kr|m\.fl|m\.m|nr|o\.s\.v|obs|org\.nr|p\.g\.a|s:t|st|t\.ex|tel|\p{Lu})\.$/iu

/**
 * Shorter paragraphs stay whole: the model needs the surrounding lines to tell a name
 * from a word. Splitting from 400 characters left 12 more values unmasked on the
 * independent benchmark than splitting from 1 200.
 */
const MIN_LINE_SPLIT_CHARS = 1200

export function splitParagraphSpans(text: string): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = []
  const push = (s: number, e: number) => {
    if (e - s <= MIN_LINE_SPLIT_CHARS || text.indexOf("\n", s) < 0) {
      spans.push({ start: s, end: e })
      return
    }
    let cur = s
    for (let nl = text.indexOf("\n", cur); nl !== -1 && nl < e; nl = text.indexOf("\n", nl + 1)) {
      let p = nl
      while (
        p > cur &&
        (text.charCodeAt(p - 1) === 13 ||
          text.charCodeAt(p - 1) === 32 ||
          text.charCodeAt(p - 1) === 9)
      )
        p--
      const ch = p > cur ? text.charCodeAt(p - 1) : 0
      if (
        ch === 33 ||
        ch === 63 ||
        (ch === 46 && !ABBREV_NL.test(text.slice(Math.max(cur, p - 12), p)))
      ) {
        const segEnd = nl > cur && text.charCodeAt(nl - 1) === 13 ? nl - 1 : nl
        if (segEnd > cur) spans.push({ start: cur, end: segEnd })
        cur = nl + 1
        while (cur < e && (text.charCodeAt(cur) === 32 || text.charCodeAt(cur) === 9)) cur++
      }
    }
    if (cur < e) spans.push({ start: cur, end: e })
  }
  const sep = /\r?\n[ \t]*\r?\n+/g
  let last = 0
  for (let m = sep.exec(text); m !== null; m = sep.exec(text)) {
    if (m.index > last) push(last, m.index)
    last = m.index + m[0].length
  }
  if (last < text.length) push(last, text.length)
  return spans
}

/**
 * Snap a proposed chunk end back to the nearest sentence boundary within 200
 * chars, else nearest whitespace within 200 chars.
 */
export function snapChunkEnd(text: string, start: number, proposedEnd: number): number {
  if (proposedEnd >= text.length) return text.length
  const floor = Math.max(start + 1, proposedEnd - 200)
  let ws = -1
  for (let i = proposedEnd; i > floor; i--) {
    const ch = text.charCodeAt(i - 1)
    if (ch === 10) return i
    if (isWhitespaceAt(text, i)) {
      if (ch === 46 || ch === 33 || ch === 63) return i
      if (ws < 0) ws = i
    }
  }
  return ws > start ? ws : proposedEnd
}

export function endsAtSentenceBoundary(text: string, end: number): boolean {
  if (end <= 0 || end >= text.length) return true
  const prev = text.charCodeAt(end - 1)
  return prev === 10 || ((prev === 46 || prev === 33 || prev === 63) && isWhitespaceAt(text, end))
}

export function skipSpaces(text: string, index: number): number {
  let i = index
  while (i < text.length && isWhitespaceAt(text, i)) i++
  return i
}

export function snapOverlapStart(text: string, minIndex: number, proposedStart: number): number {
  if (proposedStart <= minIndex) return minIndex
  const ceil = Math.min(text.length, proposedStart + 40)
  for (let i = proposedStart; i < ceil; i++) {
    if (isWhitespaceAt(text, i)) return i + 1
  }
  return proposedStart
}

export function isWholeWord(text: string, start: number, end: number): boolean {
  return !LETTER.test(prevCodePoint(text, start)) && !LETTER.test(nextCodePoint(text, end))
}

const K = new Uint32Array(
  "428a2f98 71374491 b5c0fbcf e9b5dba5 3956c25b 59f111f1 923f82a4 ab1c5ed5 d807aa98 12835b01 243185be 550c7dc3 72be5d74 80deb1fe 9bdc06a7 c19bf174 e49b69c1 efbe4786 0fc19dc6 240ca1cc 2de92c6f 4a7484aa 5cb0a9dc 76f988da 983e5152 a831c66d b00327c8 bf597fc7 c6e00bf3 d5a79147 06ca6351 14292967 27b70a85 2e1b2138 4d2c6dfc 53380d13 650a7354 766a0abb 81c2c92e 92722c85 a2bfe8a1 a81a664b c24b8b70 c76c51a3 d192e819 d6990624 f40e3585 106aa070 19a4c116 1e376c08 2748774c 34b0bcb5 391c0cb3 4ed8aa4a 5b9cca4f 682e6ff3 748f82ee 78a5636f 84c87814 8cc70208 90befffa a4506ceb bef9a3f7 c67178f2"
    .split(" ")
    .map((x) => parseInt(x, 16)),
)
const W = new Uint32Array(64)
const ENC = new TextEncoder()
let sBuf = new Uint8Array(4096)
const rr = (x: number, n: number) => (x >>> n) | (x << (32 - n))

/** Synchronous, zero-dependency FIPS 180-4 SHA-256 hex digest for chunk caching. */
export function sha256Hex(input: string): string {
  const maxU = input.length * 3 + 9
  let buf: Uint8Array, bl: number
  if (maxU <= 65536) {
    const cap = ((maxU + 63) >> 6) << 6
    if (cap > sBuf.length) sBuf = new Uint8Array(cap)
    bl = ENC.encodeInto(input, sBuf).written
    buf = sBuf
  } else {
    const b = ENC.encode(input)
    bl = b.length
    buf = new Uint8Array(((bl + 72) >> 6) << 6)
    buf.set(b)
  }
  const bits = bl * 8,
    pl = ((bl + 72) >> 6) << 6,
    hi = Math.floor(bits / 0x100000000),
    lo = bits >>> 0
  buf[bl] = 0x80
  buf.fill(0, bl + 1, pl - 8)
  buf[pl - 8] = hi >>> 24
  buf[pl - 7] = hi >>> 16
  buf[pl - 6] = hi >>> 8
  buf[pl - 5] = hi
  buf[pl - 4] = lo >>> 24
  buf[pl - 3] = lo >>> 16
  buf[pl - 2] = lo >>> 8
  buf[pl - 1] = lo

  let h0 = 0x6a09e667,
    h1 = 0xbb67ae85,
    h2 = 0x3c6ef372,
    h3 = 0xa54ff53a,
    h4 = 0x510e527f,
    h5 = 0x9b05688c,
    h6 = 0x1f83d9ab,
    h7 = 0x5be0cd19
  for (let o = 0; o < pl; o += 64) {
    for (let i = 0, p = o; i < 16; i++, p += 4)
      W[i] = ((buf[p]! << 24) | (buf[p + 1]! << 16) | (buf[p + 2]! << 8) | buf[p + 3]!) >>> 0
    for (let i = 16; i < 64; i++) {
      const x = W[i - 15]!,
        y = W[i - 2]!
      W[i] =
        (W[i - 16]! +
          (rr(x, 7) ^ rr(x, 18) ^ (x >>> 3)) +
          W[i - 7]! +
          (rr(y, 17) ^ rr(y, 19) ^ (y >>> 10))) >>>
        0
    }
    let a = h0,
      b = h1,
      c = h2,
      d = h3,
      e = h4,
      f = h5,
      g = h6,
      h = h7
    for (let i = 0; i < 64; i++) {
      const t1 =
          (h + (rr(e, 6) ^ rr(e, 11) ^ rr(e, 25)) + ((e & f) ^ (~e & g)) + K[i]! + W[i]!) >>> 0,
        t2 = ((rr(a, 2) ^ rr(a, 13) ^ rr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0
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
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((x) => x.toString(16).padStart(8, "0")).join("")
}

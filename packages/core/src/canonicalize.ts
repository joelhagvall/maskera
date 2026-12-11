export interface CanonicalText {
  readonly text: string
  readonly identity: boolean
  span(start: number, end: number): [number, number]
}

const INV_SRC =
  "[\\p{Cf}\\p{Me}\\u034f\\ufe00-\\ufe0f\\u{e0100}-\\u{e01ef}\\u2800\\u115f\\u1160\\u3164\\uffa0\\u0000-\\u0008\\u000b\\u000e-\\u001f\\u007f-\\u009f]"
const INV = new RegExp(INV_SRC, "u")
const INV_G = new RegExp(`${INV_SRC}+`, "gu")
const MARK = /\p{M}/u
const UG = /[^\t\n\f\r\x20-\x7e\xc0-\xff]/g
const FC = new Map<number, string | null>()

const identityView = (t: string): CanonicalText => ({
  text: t,
  identity: true,
  span: (s, e) => clamp(s, e, t.length),
})

function clamp(s: number, e: number, n: number): [number, number] {
  const lo = s < 0 || !Number.isFinite(s) ? 0 : s > n ? n : s
  return [lo, e > n || !Number.isFinite(e) ? n : e < lo ? lo : e]
}

export function canonicalize(input: string): CanonicalText {
  UG.lastIndex = 0
  let m = UG.exec(input)
  if (!m) return identityView(input)

  const len = input.length
  const seg: number[] = []
  let text = ""
  let last = 0
  let chg = false

  const emit = (s: number, e: number, r: string) => {
    chg = true
    if (s > last) {
      seg.push(text.length, last, -1)
      text += input.slice(last, s)
    }
    if (r) {
      seg.push(text.length, s, e)
      text += r
    }
    last = e
  }

  for (; m; m = UG.exec(input)) {
    const i = m.index
    const c0 = input.charCodeAt(i)
    const cp = c0 < 0xd800 || c0 > 0xdbff ? c0 : (input.codePointAt(i) ?? c0)
    const sz = cp > 0xffff ? 2 : 1
    const nx = i + sz
    let cv = FC.get(cp)
    if (cv !== undefined && (nx >= len || input.charCodeAt(nx) < 0x300)) {
      if (cv !== null) emit(i, nx, cv)
      if (sz > 1) UG.lastIndex = nx
      continue
    }
    const ch = input.slice(i, nx)
    const mk = cp >= 0x300 && MARK.test(ch)
    const s = mk && i > last ? i - 1 : i
    let j = nx
    while (j < len && input.charCodeAt(j) >= 0x300) {
      const ns = (input.codePointAt(j) ?? 0) > 0xffff ? 2 : 1
      if (!MARK.test(input.slice(j, j + ns))) break
      j += ns
    }
    if (s === i && j === nx) {
      if (cv === undefined) {
        const f = INV.test(ch) ? "" : ch.normalize("NFKC")
        cv = f === ch ? null : f
        if (!mk && FC.size < 4096) FC.set(cp, cv)
      }
      if (cv !== null) emit(i, j, cv)
    } else {
      const raw = input.slice(s, j)
      const res = raw.replace(INV_G, "").normalize("NFKC")
      if (res !== raw) emit(s, j, res)
    }
    UG.lastIndex = j
  }

  if (!chg) return identityView(input)
  if (last < len) emit(len, len, "")

  const pos = (o: number, end: boolean) => {
    const t = end ? o - 1 : o
    let l = 0
    let r = seg.length / 3 - 1
    while (l < r) {
      const mid = (l + r + 1) >> 1
      if ((seg[mid * 3] ?? 0) <= t) l = mid
      else r = mid - 1
    }
    const k = l * 3
    const e = seg[k + 2] ?? -1
    return e < 0 ? (seg[k + 1] ?? 0) + o - (seg[k] ?? 0) : end ? e : (seg[k + 1] ?? 0)
  }

  return {
    text,
    identity: text === input,
    span(start, end) {
      const [lo, hi] = clamp(start, end, text.length)
      if (!seg.length) return [0, 0]
      const ms = pos(lo, false)
      if (hi <= lo) return [ms, ms]
      const me = pos(hi, true)
      return [ms, me < ms ? ms : me]
    },
  }
}

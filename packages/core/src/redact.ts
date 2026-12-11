import { canonicalize } from "./canonicalize"
import {
  defaultDetectors,
  INTERNAL,
  type InternalDetector,
  type ScanHints,
  scanPnrRuns,
} from "./detectors"
import type { Detection, Detector, PiiLabel, Redaction, RedactOptions, RedactResult } from "./types"

const defaultPh = (l: PiiLabel, i: number): string => `[${l}_${i}]`
const PRIO: Partial<Record<PiiLabel, number>> = {
  JOURNALNUMMER: -10,
  KONTONUMMER: -10,
  FODELSEDATUM: -10,
  FASTIGHETSBETECKNING: -10,
  TELEFON: 0,
  PERSONNUMMER: 10,
  SAMORDNINGSNUMMER: 11,
}
const WC = /[\p{L}\p{N}]/u
const hasOwn = Object.prototype.hasOwnProperty

function resolveOverlaps(dets: Detection[], input: string, inPlace: boolean): Detection[] {
  if (dets.length <= 1) return dets
  const sorted = inPlace ? dets : dets.slice()
  sorted.sort(
    (a, b) =>
      a.start - b.start ||
      b.end - b.start - (a.end - a.start) ||
      (PRIO[a.label] ?? 5) - (PRIO[b.label] ?? 5) ||
      (a.label < b.label ? -1 : a.label > b.label ? 1 : 0),
  )
  const kept: Detection[] = []
  let cur = -1
  for (const d of sorted) {
    if (d.start >= cur) {
      kept.push(d)
      cur = d.end
    } else if (d.end > cur) {
      let s = cur > 0 ? cur : 0
      let e = d.end
      while (s < e && !WC.test(input[s] ?? "")) s++
      while (e > s && !WC.test(input[e - 1] ?? "")) e--
      if (e - s >= 2) {
        kept.push({ start: s, end: e, value: input.slice(s, e), label: d.label })
        cur = e
      }
    }
  }
  return kept
}

function createProbe(
  input: string,
  ph: (l: PiiLabel, i: number) => string,
  ownPh: boolean,
): (l: PiiLabel, t: string) => boolean {
  if (ownPh && input.indexOf("[") === -1) return () => false
  const m = new Map<
    PiiLabel,
    { p: string; at: number[]; bl: Map<number, Set<string>> | null } | null
  >()
  return (lbl, tok) => {
    let e = m.get(lbl)
    if (e === undefined) {
      const a = ph(lbl, 1)
      const b = ph(lbl, 2)
      let n = 0
      while (n < a.length && n < b.length && a[n] === b[n]) n++
      const p = a.slice(0, n)
      if (p) {
        const at: number[] = []
        for (let i = input.indexOf(p); i !== -1; i = input.indexOf(p, i + 1)) at.push(i)
        e = { p, at, bl: null }
      } else e = null
      m.set(lbl, e)
    }
    if (!e || !tok.startsWith(e.p)) return input.includes(tok)
    if (!e.at.length) return false
    if (!e.bl) e.bl = new Map()
    let set = e.bl.get(tok.length)
    if (!set) {
      if (e.bl.size >= 24) return e.at.some((i) => input.startsWith(tok, i))
      set = new Set<string>()
      for (const i of e.at)
        if (i + tok.length <= input.length) set.add(input.slice(i, i + tok.length))
      e.bl.set(tok.length, set)
    }
    return set.has(tok)
  }
}

function runCore(input: string, dets: Detector[]): { dets: Detection[]; trusted: boolean } {
  const can = canonicalize(input)
  const text = can.text
  const hints: ScanHints = { m: 0, v: 0, maxRun: -1 }
  const all: Detection[] = []
  let pnr = 0
  let trusted = true
  let shared = false
  for (const d of dets) {
    const m = (d as InternalDetector)[INTERNAL]
    if (!m?.trusted) trusted = false
    if (m?.pnrKind) pnr |= m.pnrKind
  }
  for (const d of dets) {
    const m = (d as InternalDetector)[INTERNAL]
    if (!m) for (const x of d.detect(text)) all.push({ ...x, label: d.label })
    else if (pnr === 3 && m.pnrKind) {
      if (!shared) {
        shared = true
        scanPnrRuns(
          text,
          hints,
          (start, end, value) => all.push({ start, end, value, label: "PERSONNUMMER" }),
          (start, end, value) => all.push({ start, end, value, label: "SAMORDNINGSNUMMER" }),
        )
      }
    } else m.detectInto(text, all, hints)
  }
  if (!can.identity) {
    for (const d of all) {
      const [s, e] = can.span(d.start, d.end)
      d.start = s
      d.end = e
      d.value = input.slice(s, e)
    }
  }
  return { dets: all, trusted }
}

export function redact(input: string, options: RedactOptions = {}): RedactResult {
  const r = runCore(input, options.detectors ?? defaultDetectors)
  return redactCore(input, r.dets, options, r.trusted, true)
}

export const runDetectors = (
  input: string,
  detectors: Detector[] = defaultDetectors,
): Detection[] => runCore(input, detectors).dets

function redactCore(
  input: string,
  dets: Detection[],
  opts: Pick<RedactOptions, "placeholder" | "canonicalKey" | "canonicalValue">,
  trusted: boolean,
  ownArr: boolean,
): RedactResult {
  if (!dets.length) return { text: input, redactions: [], map: {}, restore: (s: string) => s }
  const ph = opts.placeholder ?? defaultPh,
    ownPh = opts.placeholder === undefined,
    { canonicalKey: ck, canonicalValue: cv } = opts

  if (!trusted) {
    for (const d of dets) {
      if (
        !Number.isInteger(d.start) ||
        !Number.isInteger(d.end) ||
        d.start < 0 ||
        d.end > input.length ||
        d.start >= d.end
      )
        throw new Error(`maskera: span out of range for "${d.label}"`)
      if (d.value.length !== d.end - d.start || !input.startsWith(d.value, d.start))
        throw new Error(`maskera: value for "${d.label}" does not match its span`)
      if (ownPh && (d.label.includes("[") || d.label.includes("]")))
        throw new Error(`maskera: label ${JSON.stringify(d.label)} contains a bracket`)
    }
  }

  const res = resolveOverlaps(dets, input, ownArr),
    slots = new Map<PiiLabel, { bv: Map<string, string>; nx: number; ml: number }>(),
    map: Record<string, string> = {},
    reds = new Array<Redaction>(res.length),
    probe = createProbe(input, ph, ownPh)

  for (let i = 0; i < res.length; i++) {
    const d = res[i] as Detection,
      l = d.label,
      vk = ck ? ck(d) : d.value
    let sl = slots.get(l)
    if (!sl) {
      sl = { bv: new Map(), nx: 0, ml: Infinity }
      slots.set(l, sl)
    }
    let tok = sl.bv.get(vk)
    if (!tok) {
      let tr = 0
      for (;;) {
        tok = ph(l, ++sl.nx)
        tr++
        if (tok.length < sl.ml) sl.ml = tok.length
        if (tok && !probe(l, tok) && !(tok in map)) break
        if (!tok || tr > 8 + input.length / sl.ml)
          throw new Error("maskera: placeholder() must return a unique token")
      }
      sl.bv.set(vk, tok)
      map[tok] = cv ? cv(d) : d.value
    }
    reds[i] = { start: d.start, end: d.end, value: d.value, label: l, replacement: tok }
  }

  let text = "",
    last = 0
  for (const r of reds) {
    text += input.slice(last, r.start) + r.replacement
    last = r.end
  }
  return {
    text: text + input.slice(last),
    redactions: reds,
    map,
    restore: (s: string) => restore(s, map),
  }
}

export const redactFromDetections = (
  input: string,
  detections: Detection[],
  options: Pick<RedactOptions, "placeholder" | "canonicalKey" | "canonicalValue"> = {},
): RedactResult => redactCore(input, detections, options, false, false)

export function restore(text: string, map: Record<string, string>): string {
  const keys = Object.keys(map)
  let open = ""
  let close = ""
  let minL = Infinity
  let maxL = 0
  let cnt = 0
  let delim = true
  for (const t of keys) {
    const n = t.length
    if (!n) continue
    cnt++
    if (n < minL) minL = n
    if (n > maxL) maxL = n
    if (delim) {
      if (n < 2) delim = false
      else {
        if (!open) {
          open = t[0] as string
          close = t[n - 1] as string
        }
        if (t[0] !== open || t[n - 1] !== close || t.indexOf(close, 1) !== n - 1) delim = false
      }
    }
  }
  if (!cnt) return text

  let out = ""
  let last = 0
  let i = 0
  if (delim) {
    for (let cp = -1; ; ) {
      const p = text.indexOf(open, i)
      if (p < 0) break
      if (cp <= p) {
        cp = text.indexOf(close, p + 1)
        if (cp < 0) break
      }
      const n = cp - p + 1
      if (n >= minL && n <= maxL) {
        const c = text.slice(p, cp + 1)
        if (hasOwn.call(map, c)) {
          out += text.slice(last, p) + (map[c] as string)
          i = last = cp + 1
          continue
        }
      }
      i = p + 1
    }
    return last ? out + text.slice(last) : text
  }

  const root: TrieNode = { next: new Map() }
  let lead: string | null = null
  for (const t of keys) {
    if (!t) continue
    lead = lead === null ? (t[0] ?? "") : lead && t[0] === lead ? lead : ""
    let nd = root
    for (let k = 0; k < t.length; k++) {
      const c = t.charCodeAt(k)
      let ch = nd.next.get(c)
      if (!ch) {
        ch = { next: new Map() }
        nd.next.set(c, ch)
      }
      nd = ch
    }
    nd.value = map[t]
  }
  for (const len = text.length; i < len; ) {
    if (lead) {
      i = text.indexOf(lead, i)
      if (i < 0) break
    }
    let nd = root.next.get(text.charCodeAt(i))
    let me = -1
    let mv: string | undefined
    for (let j = i; nd; nd = j < len ? nd.next.get(text.charCodeAt(j)) : undefined) {
      j++
      if (nd.value !== undefined) {
        me = j
        mv = nd.value
      }
    }
    if (mv === undefined) i++
    else {
      out += text.slice(last, i) + mv
      i = last = me
    }
  }
  return last ? out + text.slice(last) : text
}

type TrieNode = { value?: string; next: Map<number, TrieNode> }

import type { Redaction } from "@maskera/core"
import {
  buildOcrNormalizedText,
  buildOcrTextAndWords,
  computePixelRedactionBoxes,
  context2d,
  copyStyle,
  drawPixelRedactionBoxes,
  MAX_IMAGE_DIMENSION,
  prepareCanvasForOcr,
  resolveDefaultImageCanvasProvider,
  scaleOcrWords,
  supportsPgmOcr,
  type TrackedOcrWord,
} from "./image"
import type {
  Canvas2DLike,
  ExtractedFile,
  ExtractedSection,
  OcrProvider,
  PdfCanvasProvider,
  PdfRedactionStyle,
  TextRedactor,
} from "./types"
import { countByLabel, unescapeXml } from "./xml"

type PdfjsModule = typeof import("pdfjs-dist/legacy/build/pdf.mjs")
type PdfLibModule = typeof import("pdf-lib")

interface PdfTextItemLike {
  str: string
  width: number
  height: number
  transform: number[]
  fontName?: string
  hasEOL?: boolean
}

interface PdfTextStyleLike {
  fontFamily?: string
}

interface TrackedPdfItem {
  str: string
  start: number
  end: number
  x1: number
  y1: number
  x2: number
  y2: number
  fontHeight: number
  fontFamily: string
  width: number
  transform: [number, number, number, number, number, number]
  isHorizontal: boolean
}

interface PdfAnnotationInfo {
  text: string
  rect?: [number, number, number, number]
}

interface ExtractedPdfPage {
  page: Awaited<ReturnType<LoadedPdf["getPage"]>>
  pageNumber: number
  text: string
  items: TrackedPdfItem[]
  annotations: PdfAnnotationInfo[]
  scanned: boolean
  /** Length of the page's drawing list, when it was read. */
  drawnOps?: number
  ocrPage?: {
    canvasWidth: number
    canvasHeight: number
    scale: number
    tracked: TrackedOcrWord[]
    ocrTextLength: number
    normToOrig: number[]
    vectorTextOffset?: number
    renderedCanvas?: Canvas2DLike
  }
}

interface PdfRedactionBox {
  x1: number
  y1: number
  x2: number
  y2: number
  replacement: string
}

interface Canvas2DContextLike {
  fillStyle: string
  font: string
  textAlign: string
  textBaseline: string
  fillRect(x: number, y: number, w: number, h: number): void
  fillText(text: string, x: number, y: number, maxWidth?: number): void
  drawImage?(image: unknown, dx: number, dy: number, dw?: number, dh?: number): void
  measureText?(text: string): { width: number }
  save(): void
  restore(): void
  beginPath(): void
  rect(x: number, y: number, w: number, h: number): void
  clip(): void
}

let configuredWorkerSrc: string | undefined
let cachedPdfjsPromise: Promise<PdfjsModule> | null = null
let cachedPdfLibPromise: Promise<PdfLibModule> | null = null

async function loadPdfLib(): Promise<PdfLibModule> {
  if (!cachedPdfLibPromise) {
    cachedPdfLibPromise = import("pdf-lib")
  }
  return cachedPdfLibPromise
}

/**
 * Configures the PDF.js worker URL for browser environments (e.g. Vite `?url`
 * import of `pdfjs-dist/build/pdf.worker.min.mjs`). Not required in Node.
 */
export function configurePdfWorker(workerSrc: string): void {
  configuredWorkerSrc = workerSrc
}

/**
 * pdfjs-dist v6 calls ES2024 `Promise.withResolvers`, which is missing in
 * Node 20 and older browser builds. Install a minimal spec-compliant polyfill
 * once before importing pdf.js so PDF extraction/redaction stays compatible.
 */
export function ensurePromiseWithResolvers(): void {
  const promiseCtor = Promise as PromiseConstructor & {
    withResolvers?: <T>() => {
      promise: Promise<T>
      resolve: (value: T | PromiseLike<T>) => void
      reject: (reason?: unknown) => void
    }
  }
  if (typeof promiseCtor.withResolvers === "function") return
  promiseCtor.withResolvers = <T>() => {
    let resolve!: (value: T | PromiseLike<T>) => void
    let reject!: (reason?: unknown) => void
    const promise = new Promise<T>((res, rej) => {
      resolve = res
      reject = rej
    })
    return { promise, resolve, reject }
  }
}

async function loadPdfjs(workerSrcOverride?: string): Promise<PdfjsModule> {
  ensurePromiseWithResolvers()
  if (!cachedPdfjsPromise) {
    cachedPdfjsPromise = import("pdfjs-dist/legacy/build/pdf.mjs")
  }
  const pdfjs = await cachedPdfjsPromise
  const workerSrc = workerSrcOverride ?? configuredWorkerSrc
  if (workerSrc && pdfjs.GlobalWorkerOptions.workerSrc !== workerSrc) {
    pdfjs.GlobalWorkerOptions.workerSrc = workerSrc
  }
  return pdfjs
}

function isPdfTextItem(item: unknown): item is PdfTextItemLike {
  if (!item || typeof item !== "object") return false
  const rec = item as Record<string, unknown>
  return typeof rec.str === "string" && Array.isArray(rec.transform) && rec.transform.length >= 6
}

function rotatedRectBounds(
  transform: readonly number[],
  d1: number,
  d2: number,
  desc: number,
  asc: number,
  scaleX?: number,
  scaleY?: number,
): { x1: number; y1: number; x2: number; y2: number } {
  const [a = 12, b = 0, c = 0, d = 12, e = 0, f = 0] = transform
  const lenX = scaleX ?? (Math.hypot(a, b) || 1)
  const lenY = scaleY ?? (Math.hypot(c, d) || 1)
  const ux = a / lenX
  const uy = b / lenX
  const vx = c / lenY
  const vy = d / lenY
  let x1 = Number.POSITIVE_INFINITY
  let y1 = Number.POSITIVE_INFINITY
  let x2 = Number.NEGATIVE_INFINITY
  let y2 = Number.NEGATIVE_INFINITY
  for (const dist of [d1, d2]) {
    for (const off of [desc, asc]) {
      const cx = e + ux * dist + vx * off
      const cy = f + uy * dist + vy * off
      if (cx < x1) x1 = cx
      if (cy < y1) y1 = cy
      if (cx > x2) x2 = cx
      if (cy > y2) y2 = cy
    }
  }
  return { x1, y1, x2, y2 }
}

function computeItemBounds(item: PdfTextItemLike): {
  x1: number
  y1: number
  x2: number
  y2: number
  fontHeight: number
  width: number
  scaleX: number
  scaleY: number
  isHorizontal: boolean
} {
  const [a = 12, b = 0, c = 0, d = 12, e = 0, f = 0] = item.transform
  const lenX = Math.hypot(a, b)
  const lenY = Math.hypot(c, d)
  const scaleX = lenX || 1
  const scaleY = lenY || 1
  const fontHeight = Math.max(lenY, lenX, item.height || 0, 6)
  const width =
    typeof item.width === "number" && item.width > 0
      ? item.width
      : fontHeight * 0.55 * Math.max(1, item.str.length)

  if (Math.abs(b) < 0.05 && Math.abs(c) < 0.05 && a > 0 && d > 0) {
    return {
      x1: e,
      y1: f - fontHeight * 0.3,
      x2: e + width,
      y2: f + fontHeight * 1.08,
      fontHeight,
      width,
      scaleX,
      scaleY,
      isHorizontal: true,
    }
  }

  return {
    ...rotatedRectBounds(
      item.transform,
      0,
      width,
      -fontHeight * 0.3,
      fontHeight * 1.08,
      scaleX,
      scaleY,
    ),
    fontHeight,
    width,
    scaleX,
    scaleY,
    isHorizontal: false,
  }
}

const isWsCode = (c: number) =>
  c === 32 || (c >= 9 && c <= 13) || c === 160 || c === 0xfeff || (c >= 0x2000 && c <= 0x200a)

function isWrappedIdentifierContinuation(prevText: string, nextStr: string): "" | " " | null {
  const tail = prevText.length > 80 ? prevText.slice(-80) : prevText
  const trimmedNext = nextStr.trimStart()
  if (/(?:\b\d{6}|\b\d{8})[-\u2010-\u2013\u2212]$/.test(tail) && /^\d{4}\b/.test(trimmedNext)) {
    return ""
  }
  if (/[A-Za-z0-9._%+-]+@$/.test(tail) && /^[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(trimmedNext)) {
    return ""
  }
  if (
    /\b0\d{1,3}[-\u2010-\u2013\u2212]\d{2,3}$/.test(tail) &&
    /^\d{2}\s?\d{2}\b/.test(trimmedNext)
  ) {
    return " "
  }
  return null
}

function tailFromChunks(chunks: readonly string[], maxLen = 80): string {
  let rem = maxLen
  let i = chunks.length - 1
  if (i < 0) return ""
  const last = chunks[i] as string
  if (last.length >= maxLen) return last.slice(-maxLen)
  const out: string[] = []
  while (i >= 0 && rem > 0) {
    const c = chunks[i] as string
    if (c.length <= rem) {
      out.push(c)
      rem -= c.length
    } else {
      out.push(c.slice(c.length - rem))
      rem = 0
    }
    i--
  }
  return out.reverse().join("")
}

function buildPageTextAndMap(
  rawItems: readonly unknown[],
  styles?: Record<string, PdfTextStyleLike>,
): { text: string; items: TrackedPdfItem[] } {
  const items: TrackedPdfItem[] = []
  const chunks: string[] = []
  let textLen = 0
  let lastCode = 0
  const pushStr = (s: string) => {
    if (!s.length) return
    chunks.push(s)
    textLen += s.length
    lastCode = s.charCodeAt(s.length - 1)
  }
  let pOx = 0,
    pOy = 0,
    pEx = 0,
    pEy = 0,
    pUx = 1,
    pUy = 0,
    pVx = 0,
    pVy = 1,
    pLx = 0,
    pLy = 0
  let hasPrev = false
  let prevEol = false

  for (const raw of rawItems) {
    if (!isPdfTextItem(raw)) continue
    if (raw.str.length === 0) {
      if (raw.hasEOL) prevEol = true
      continue
    }

    const b = computeItemBounds(raw)
    const [a = 12, b0 = 0, c = 0, d = 12, e = 0, f = 0] = raw.transform
    const ux = a / b.scaleX
    const uy = b0 / b.scaleX
    const vx = c / b.scaleY
    const vy = d / b.scaleY
    const endX = e + ux * b.width
    const endY = f + uy * b.width
    const fontFamily =
      (raw.fontName ? styles?.[raw.fontName]?.fontFamily : undefined) || "sans-serif"

    let newLine = !hasPrev
    if (hasPrev && textLen > 0) {
      const sameDir = ux * pUx + uy * pUy > 0.95
      const perp = sameDir ? Math.abs((e - pOx) * pVx + (f - pOy) * pVy) : Number.POSITIVE_INFINITY
      const lineChg = prevEol || !sameDir || perp > b.fontHeight * 0.6
      const endsWs = isWsCode(lastCode)
      const startsWs = isWsCode(raw.str.charCodeAt(0))

      if (lineChg) {
        const join =
          sameDir &&
          perp <= b.fontHeight * 2.8 &&
          Math.abs((e - pLx) * pUx + (f - pLy) * pUy) <= b.fontHeight * 4
            ? isWrappedIdentifierContinuation(tailFromChunks(chunks, 80), raw.str)
            : null
        if (join !== null) {
          if (join && !endsWs && !startsWs) pushStr(join)
        } else {
          if (lastCode !== 10) pushStr("\n")
          newLine = true
        }
      } else {
        const gap = (e - pEx) * pUx + (f - pEy) * pUy
        if (gap < -b.fontHeight * 0.5) {
          if (!endsWs && !startsWs) pushStr(gap < -b.fontHeight * 1.5 ? "\n" : " ")
          newLine = true
        } else if (gap > b.fontHeight * 0.16 && !endsWs && !startsWs) {
          pushStr(" ")
        }
      }
    }

    const start = textLen
    pushStr(raw.str)
    items.push({
      str: raw.str,
      start,
      end: textLen,
      x1: b.x1,
      y1: b.y1,
      x2: b.x2,
      y2: b.y2,
      fontHeight: b.fontHeight,
      fontFamily,
      width: b.width,
      transform: [a, b0, c, d, e, f],
      isHorizontal: b.isHorizontal,
    })

    if (newLine) {
      pLx = e
      pLy = f
    }
    pOx = e
    pOy = f
    pEx = endX
    pEy = endY
    pUx = ux
    pUy = uy
    pVx = vx
    pVy = vy
    hasPrev = true
    prevEol = raw.hasEOL === true
  }

  return { text: chunks.length <= 1 ? (chunks[0] ?? "") : chunks.join(""), items }
}

function extractAnnotationTexts(annotations: readonly unknown[]): PdfAnnotationInfo[] {
  const out: PdfAnnotationInfo[] = []
  for (const raw of annotations) {
    if (!raw || typeof raw !== "object") continue
    const rec = raw as Record<string, unknown>
    const snippets: string[] = []
    const pushStr = (v: unknown) => {
      if (typeof v !== "string") return
      const s = v.trim()
      if (s && !snippets.includes(s)) snippets.push(s)
    }

    pushStr(rec.url)
    pushStr(rec.unsafeUrl)
    if (Array.isArray(rec.fieldValue)) {
      for (const v of rec.fieldValue) pushStr(v)
    } else {
      pushStr(rec.fieldValue)
    }
    if (rec.contentsObj && typeof rec.contentsObj === "object") {
      pushStr((rec.contentsObj as Record<string, unknown>).str)
    }
    if (rec.titleObj && typeof rec.titleObj === "object") {
      pushStr((rec.titleObj as Record<string, unknown>).str)
    }
    pushStr(rec.alternativeText)
    if (snippets.length === 0) continue

    let rect: [number, number, number, number] | undefined
    if (
      Array.isArray(rec.rect) &&
      rec.rect.length === 4 &&
      rec.rect.every((n) => typeof n === "number" && Number.isFinite(n))
    ) {
      rect = [rec.rect[0], rec.rect[1], rec.rect[2], rec.rect[3]]
    }
    out.push({ text: snippets.join(" "), rect })
  }
  return out
}

function collectPdfMetadataStrings(meta: {
  info?: unknown
  metadata?: unknown
}): Record<string, string> {
  const out: Record<string, string> = {}
  const info =
    meta.info && typeof meta.info === "object" ? (meta.info as Record<string, unknown>) : null
  if (info) {
    for (const key of ["Title", "Author", "Subject", "Keywords", "Creator", "Producer"]) {
      const v = info[key]
      if (typeof v === "string" && v.trim()) out[key] = v.trim()
    }
    const custom = info.Custom
    const entries =
      custom instanceof Map
        ? [...custom.entries()]
        : custom && typeof custom === "object"
          ? Object.entries(custom as Record<string, unknown>)
          : []
    for (const [k, v] of entries) {
      if (typeof k === "string" && typeof v === "string" && v.trim()) out[k] = v.trim()
    }
  }
  const md =
    meta.metadata && typeof meta.metadata === "object"
      ? (meta.metadata as { getAll?: () => Record<string, unknown>; getRaw?: () => unknown })
      : null
  if (md) {
    let hasXmp = false
    if (typeof md.getAll === "function") {
      for (const [k, raw] of Object.entries(md.getAll())) {
        const joined = (Array.isArray(raw) ? raw : [raw])
          .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
          .map((v) => v.trim())
          .join(" ")
        if (joined) {
          out[`xmp:${k}`] = joined
          hasXmp = true
        }
      }
    }
    if (!hasXmp && typeof md.getRaw === "function") {
      const rawXml = md.getRaw()
      if (typeof rawXml === "string" && rawXml.trim()) {
        const stripped = stripXmlCommentsAndPis(rawXml)
        const frags: string[] = []
        const seen = new Set<string>()
        const push = (v: string) => {
          const clean = unescapeXml(v).replace(/\s+/g, " ").trim()
          if (clean && !seen.has(clean)) {
            seen.add(clean)
            frags.push(clean)
          }
        }
        for (let gt = stripped.indexOf(">"); gt >= 0; ) {
          const lt = stripped.indexOf("<", gt + 1)
          if (lt < 0) break
          push(stripped.slice(gt + 1, lt))
          gt = stripped.indexOf(">", lt + 1)
        }
        const skip = new Set([
          "xmlns",
          "rdf:about",
          "rdf:parsetype",
          "rdf:resource",
          "x:xmptk",
          "xml:lang",
        ])
        for (const m of stripped.matchAll(XMP_ATTRIBUTE_RE)) {
          const name = (m[1] ?? "").toLowerCase()
          if (!name.startsWith("xmlns:") && !skip.has(name)) push(m[2] ?? m[3] ?? "")
        }
        if (frags.length > 0) out["xmp:raw"] = frags.join(" ")
      }
    }
  }
  return out
}

/**
 * XML attributes. The lookbehind starts each name token once and the prefix skips
 * characters that cannot start a name, so long hyphenated runs stay O(N).
 */
const XMP_ATTRIBUTE_RE =
  /(?<![\w:.-])(?:[:.-]|\d\w*(?!\w))*([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g

/** Replaces comments and processing instructions with a space; unclosed ones stay as text. */
function stripXmlCommentsAndPis(xml: string): string {
  const parts: string[] = []
  let cursor = 0
  let commentsLeft = true
  let pisLeft = true
  for (let lt = xml.indexOf("<"); lt >= 0; ) {
    let end = -1
    if (commentsLeft && xml.startsWith("<!--", lt)) {
      end = xml.indexOf("-->", lt + 4)
      if (end < 0) commentsLeft = false
      else end += 3
    } else if (pisLeft && xml.startsWith("<?", lt)) {
      end = xml.indexOf("?>", lt + 2)
      if (end < 0) pisLeft = false
      else end += 2
    }
    if (end >= 0) {
      parts.push(xml.slice(cursor, lt), " ")
      cursor = end
    }
    lt = xml.indexOf("<", end >= 0 ? end : lt + 1)
  }
  return parts.length === 0 ? xml : parts.join("") + xml.slice(cursor)
}

const resolveDefaultCanvasProvider = (): Promise<PdfCanvasProvider> =>
  resolveDefaultImageCanvasProvider()

function mergeLineBoxes(boxes: readonly PdfRedactionBox[]): PdfRedactionBox[] {
  if (boxes.length <= 1) return [...boxes]
  const sorted = [...boxes].sort((a, b) => {
    const cyA = (a.y1 + a.y2) / 2
    const cyB = (b.y1 + b.y2) / 2
    return Math.abs(cyA - cyB) > Math.min(a.y2 - a.y1, b.y2 - b.y1) * 0.5 ? cyB - cyA : a.x1 - b.x1
  })
  const merged: PdfRedactionBox[] = []
  for (const box of sorted) {
    const prev = merged[merged.length - 1]
    if (prev && prev.replacement === box.replacement) {
      const hp = prev.y2 - prev.y1
      const hc = box.y2 - box.y1
      const minH = Math.min(hp, hc)
      if (
        minH > 0 &&
        Math.min(prev.y2, box.y2) - Math.max(prev.y1, box.y1) > minH * 0.45 &&
        box.x1 - prev.x2 <= Math.max(hp, hc) * 1.5
      ) {
        prev.x1 = Math.min(prev.x1, box.x1)
        prev.y1 = Math.min(prev.y1, box.y1)
        prev.x2 = Math.max(prev.x2, box.x2)
        prev.y2 = Math.max(prev.y2, box.y2)
        continue
      }
    }
    merged.push({ ...box })
  }
  return merged
}

const FALLBACK_MEASURE_FONTS = [
  "100px Helvetica, Arial, sans-serif",
  "100px Times New Roman, Times, serif",
] as const

interface MeasureState {
  ctx: Canvas2DContextLike
  curFont: string
  widthCache: Map<string, number>
}

function measureWithCache(st: MeasureState, font: string, text: string): number {
  const key = `${font}\0${text}`
  const hit = st.widthCache.get(key)
  if (hit !== undefined) return hit
  if (st.curFont !== font) {
    st.ctx.font = font
    st.curFont = font
  }
  const w = (st.ctx.measureText as (t: string) => { width: number })(text).width
  st.widthCache.set(key, w)
  return w
}

function measureSubspanFractions(
  st: MeasureState | null,
  str: string,
  localStart: number,
  localEnd: number,
  fontFamily: string,
): { startFrac: number; endFrac: number } {
  const len = Math.max(1, str.length)
  if (localStart <= 0 && localEnd >= len) return { startFrac: 0, endFrac: 1 }
  if (/\bmono/i.test(fontFamily) || !st) {
    return { startFrac: localStart / len, endFrac: localEnd / len }
  }
  const prefix = localStart > 0 ? str.slice(0, localStart) : ""
  const uptoEnd = localEnd < len ? str.slice(0, localEnd) : str
  let minStart = 1
  let maxEnd = 0
  let measured = false
  const primaryFont = `100px ${fontFamily}`
  for (let fi = 0; fi < 3; fi++) {
    const font = fi === 0 ? primaryFont : (FALLBACK_MEASURE_FONTS[fi - 1] as string)
    if (fi > 0 && font === primaryFont) continue
    const fullW = measureWithCache(st, font, str)
    if (!(fullW > 0)) continue
    const startW = localStart > 0 ? measureWithCache(st, font, prefix) : 0
    const endW = localEnd < len ? measureWithCache(st, font, uptoEnd) : fullW
    const sf = Math.max(0, startW / fullW)
    const ef = Math.min(1, endW / fullW)
    if (sf < minStart) minStart = sf
    if (ef > maxEnd) maxEnd = ef
    measured = true
  }
  return !measured || maxEnd <= minStart
    ? { startFrac: localStart / len, endFrac: localEnd / len }
    : { startFrac: minStart, endFrac: maxEnd }
}

function computePageRedactionBoxes(
  items: readonly TrackedPdfItem[],
  pageRedactions: ReadonlyArray<{ start: number; end: number; replacement: string }>,
  ctx: Canvas2DContextLike | null,
): PdfRedactionBox[] {
  if (items.length === 0 || pageRedactions.length === 0) return []
  const sorted =
    pageRedactions.length > 1
      ? [...pageRedactions].sort((a, b) => a.start - b.start)
      : pageRedactions
  const boxes: PdfRedactionBox[] = []
  let startIdx = 0
  const measureState: MeasureState | null = ctx?.measureText
    ? { ctx, curFont: "", widthCache: new Map() }
    : null
  if (measureState) ctx?.save()
  try {
    for (const r of sorted) {
      while (startIdx < items.length && (items[startIdx] as TrackedPdfItem).end <= r.start)
        startIdx++
      const rawForSpan: PdfRedactionBox[] = []
      for (let i = startIdx; i < items.length; i++) {
        const item = items[i] as TrackedPdfItem
        if (item.start >= r.end) break
        const len = Math.max(1, item.str.length)
        const localStart = Math.max(0, r.start - item.start)
        const localEnd = Math.min(len, r.end - item.start)
        const padX = Math.max(3, item.fontHeight * 0.25)
        const padY = Math.max(1.5, item.fontHeight * 0.12)
        const { startFrac, endFrac } = measureSubspanFractions(
          measureState,
          item.str,
          localStart,
          localEnd,
          item.fontFamily,
        )

        if (item.isHorizontal) {
          const spanWidth = item.x2 - item.x1
          rawForSpan.push({
            x1: item.x1 + startFrac * spanWidth - padX,
            y1: item.y1 - padY,
            x2: item.x1 + endFrac * spanWidth + padX,
            y2: item.y2 + padY,
            replacement: r.replacement,
          })
        } else {
          const b = rotatedRectBounds(
            item.transform,
            startFrac * item.width,
            endFrac * item.width,
            -item.fontHeight * 0.34,
            item.fontHeight * 1.12,
          )
          rawForSpan.push({
            x1: b.x1 - padX,
            y1: b.y1 - padY,
            x2: b.x2 + padX,
            y2: b.y2 + padY,
            replacement: r.replacement,
          })
        }
      }
      boxes.push(...mergeLineBoxes(rawForSpan))
    }
  } finally {
    if (measureState) ctx?.restore()
  }

  return boxes
}

function drawRedactionOverlay(
  ctx: Canvas2DContextLike,
  viewport: { convertToViewportPoint(x: number, y: number): number[] },
  boxes: readonly PdfRedactionBox[],
  style: PdfRedactionStyle,
): void {
  if (boxes.length === 0) return
  const fillColor = style.fillColor ?? "#111111"
  const textColor = style.textColor ?? "#ffffff"
  const showLabels = style.showLabels !== false

  ctx.save()
  ctx.textAlign = "center"
  ctx.textBaseline = "middle"
  let curFont = ""
  for (const box of boxes) {
    const p0 = viewport.convertToViewportPoint(box.x1, box.y1)
    const p1 = viewport.convertToViewportPoint(box.x2, box.y1)
    const p2 = viewport.convertToViewportPoint(box.x1, box.y2)
    const p3 = viewport.convertToViewportPoint(box.x2, box.y2)
    const x0 = Number(p0[0] ?? 0)
    const y0 = Number(p0[1] ?? 0)
    const x1 = Number(p1[0] ?? 0)
    const y1 = Number(p1[1] ?? 0)
    const x2 = Number(p2[0] ?? 0)
    const y2 = Number(p2[1] ?? 0)
    const x3 = Number(p3[0] ?? 0)
    const y3 = Number(p3[1] ?? 0)
    const minX = Math.min(x0, x1, x2, x3)
    const minY = Math.min(y0, y1, y2, y3)
    const maxX = Math.max(x0, x1, x2, x3)
    const maxY = Math.max(y0, y1, y2, y3)
    const rw = maxX - minX
    const rh = maxY - minY
    if (rw < 1 || rh < 1) continue

    ctx.fillStyle = fillColor
    ctx.fillRect(minX, minY, rw, rh)
    if (showLabels && box.replacement && rw >= 24 && rh >= 10) {
      const fs = Math.max(8, Math.min(rh * 0.62, 22))
      const font = `600 ${fs.toFixed(1)}px sans-serif`
      if (curFont !== font) {
        ctx.font = font
        curFont = font
      }
      ctx.save()
      ctx.beginPath()
      ctx.rect(minX, minY, rw, rh)
      ctx.clip()
      ctx.fillStyle = textColor
      ctx.fillText(
        box.replacement,
        minX + rw / 2,
        minY + rh / 2 + fs * 0.04,
        Math.max(4, rw - Math.min(4, rw * 0.08) * 2),
      )
      ctx.restore()
    }
  }
  ctx.restore()
}

function inspectRasterCoverage(
  opList: { fnArray: number[]; argsArray: unknown[] },
  { OPS: ops, Util }: PdfjsModule,
  pageArea: number,
): { maxSingleArea: number; totalArea: number } {
  let maxSingleArea = 0
  let totalArea = 0
  const identity = [1, 0, 0, 1, 0, 0]
  let matrix = identity
  const saved: number[][] = []
  opList.fnArray.forEach((fn, i) => {
    if (fn === ops.save) saved.push(matrix)
    else if (fn === ops.restore) matrix = saved.pop() ?? identity
    else if (fn === ops.transform) {
      matrix = Util.transform(matrix, opList.argsArray[i] as number[])
    } else if (
      fn === ops.paintImageXObject ||
      fn === ops.paintInlineImageXObject ||
      fn === ops.paintImageMaskXObject
    ) {
      const [a = 0, b = 0, c = 0, d = 0] = matrix
      const area = Math.min(pageArea, Math.abs(a * d - b * c))
      // Not Math.max: a damaged matrix gives NaN, which must not hide the page's other images.
      if (area > maxSingleArea) maxSingleArea = area
      if (area >= pageArea * 0.01) totalArea += area
    }
  })
  return { maxSingleArea, totalArea }
}

type LoadedPdf = Awaited<ReturnType<PdfjsModule["getDocument"]>["promise"]>

interface InspectPdfOptions {
  pdfWorkerSrc?: string
  ocrProvider?: OcrProvider
  canvasProvider?: PdfCanvasProvider
  ocrScannedPdfPages?: boolean
  ocrScale?: number
  leaveScannedPagesUnreported?: boolean
  retainRenderedCanvas?: boolean
  fillWhiteForOcr?: boolean
  signal?: AbortSignal
}

// Bounds on work Maskera accepts from a reader, not a sandbox for the PDF
// parser. Charge source canvases once even if they are reused for redaction.
const MAX_PAGE_PIXELS = 16_000_000
class PdfBudget {
  private pixels = 64_000_000
  private items = 250_000
  private characters = 4_000_000
  private operations = 2_000_000

  consume(items: number, characters = 0, operations = 0): void {
    this.items -= items
    this.characters -= characters
    this.operations -= operations
    if (this.items < 0 || this.characters < 0 || this.operations < 0) {
      throw new Error("PDF content limit exceeded.")
    }
  }

  reserve(viewport: { width: number; height: number }) {
    const width = Math.ceil(viewport.width)
    const height = Math.ceil(viewport.height)
    const pixels = width * height
    if (
      !Number.isSafeInteger(pixels) ||
      width < 1 ||
      height < 1 ||
      width > MAX_IMAGE_DIMENSION ||
      height > MAX_IMAGE_DIMENSION ||
      pixels > MAX_PAGE_PIXELS ||
      pixels > this.pixels
    )
      throw new Error("PDF rendering limit exceeded.")
    this.pixels -= pixels
    return { width, height }
  }
}

/** Ends a wait at once on an abort, also when what it waits for never answers. */
export function untilAborted<T>(
  signal: AbortSignal | undefined,
  start: () => Promise<T>,
): Promise<T> {
  signal?.throwIfAborted()
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal?.reason)
    // Before the start, whose first part runs at once and may itself cause the abort.
    signal?.addEventListener("abort", stop)
    start()
      .then(resolve, reject)
      .finally(() => signal?.removeEventListener("abort", stop))
  })
}

async function inspectPdfDocument(bytes: Uint8Array, options?: InspectPdfOptions) {
  const signal = options?.signal
  signal?.throwIfAborted()
  const scale = options?.ocrScale ?? 2
  if (!(Number.isFinite(scale) && scale > 0)) throw new Error("Invalid PDF render scale.")
  const pdfjs = await loadPdfjs(options?.pdfWorkerSrc)
  signal?.throwIfAborted()
  const tasks: ReturnType<PdfjsModule["getDocument"]>[] = []
  function open(stopAtErrors: boolean) {
    const task = pdfjs.getDocument({
      // pdf.js may transfer the buffer. A Buffer.slice would alias the source.
      data: new Uint8Array(bytes),
      useSystemFonts: true,
      stopAtErrors,
      maxImageSize: MAX_PAGE_PIXELS,
      canvasMaxAreaInBytes: MAX_PAGE_PIXELS * 4,
      verbosity: 0,
    })
    tasks.push(task)
    return task.promise
  }
  async function close() {
    await Promise.all(tasks.map((task) => task.destroy()))
  }
  // An abort never closes the file by itself: pdf.js then leaves rejections that nobody handles,
  // which ends a Node process. The checks between the steps end the work, and that closes it.
  // Waits for the caller's own functions end on the abort, since those may never answer.
  try {
    const doc = await open(true)
    if (!Number.isSafeInteger(doc.numPages) || doc.numPages < 1 || doc.numPages > 250) {
      throw new Error("PDF page limit exceeded.")
    }
    const inspection = await readPdfPages(doc, () => open(false), pdfjs, options)
    signal?.throwIfAborted()
    return { ...inspection, doc, close }
  } catch (error) {
    await close().catch(() => {})
    throw error
  }
}

async function readPdfPages(
  doc: LoadedPdf,
  openLenient: () => Promise<LoadedPdf>,
  pdfjs: PdfjsModule,
  options?: InspectPdfOptions,
) {
  const budget = new PdfBudget()
  const signal = options?.signal
  const meta = await doc.getMetadata()
  const metadata = collectPdfMetadataStrings(meta)
  for (const value of Object.values(metadata)) budget.consume(1, value.length)
  const canOcrScanned = Boolean(options?.ocrProvider) && options?.ocrScannedPdfPages !== false
  const ocrScale = options?.ocrScale ?? 2.0
  const skipScannedDetection = options?.leaveScannedPagesUnreported === true && !canOcrScanned
  const preferPgm = supportsPgmOcr(options?.ocrProvider)

  const ops = pdfjs.OPS
  const visualOps = new Set<number>([
    ops.paintImageXObject,
    ops.paintInlineImageXObject,
    ops.paintImageMaskXObject,
    // Every stroke and fill arrives as this one.
    ops.constructPath,
  ])

  const pages: ExtractedPdfPage[] = new Array(doc.numPages)
  const ocrQueue: Array<{ idx: number; page: Awaited<ReturnType<typeof doc.getPage>> }> = []

  for (let start = 1; start <= doc.numPages; start += 8) {
    signal?.throwIfAborted()
    const end = Math.min(doc.numPages, start + 7)
    await Promise.all(
      Array.from({ length: end - start + 1 }, async (_, offset) => {
        const pageNumber = start + offset
        const page = await doc.getPage(pageNumber)
        const [tc, rawAnnots] = await Promise.all([page.getTextContent(), page.getAnnotations()])
        budget.consume(tc.items.length + rawAnnots.length)
        for (const item of tc.items) if ("str" in item) budget.consume(0, item.str.length)
        const { text, items } = buildPageTextAndMap(
          tc.items,
          tc.styles as Record<string, PdfTextStyleLike> | undefined,
        )
        const annotations = extractAnnotationTexts(rawAnnots)
        for (const item of annotations) budget.consume(0, item.text.length)
        const tLen = text.trim().length
        // Unchecked pages with little text may be scans.
        let scanned = skipScannedDetection && tLen < 120
        let needsOcr = false
        let drawnOps: number | undefined
        if (!skipScannedDetection && (tLen < 120 || canOcrScanned)) {
          const opList = await page.getOperatorList()
          drawnOps = opList.fnArray.length
          budget.consume(0, 0, drawnOps)
          if (tLen < 10) {
            if (opList.fnArray.some((fn: number) => visualOps.has(fn))) scanned = needsOcr = true
          } else {
            const vp = page.getViewport({ scale: 1 })
            const area = vp.width * vp.height
            const cov = inspectRasterCoverage(opList, pdfjs, area)
            if (tLen < 120 && cov.totalArea >= area * 0.45) {
              scanned = needsOcr = true
            } else if (
              canOcrScanned &&
              (cov.maxSingleArea >= area * 0.15 || cov.totalArea >= area * 0.35)
            ) {
              needsOcr = true
            }
          }
        }
        pages[pageNumber - 1] = {
          page,
          pageNumber,
          text,
          items,
          annotations,
          scanned,
          drawnOps,
        }
        if (needsOcr && canOcrScanned) ocrQueue.push({ idx: pageNumber - 1, page })
      }),
    )
  }

  let ocrApplied = false
  if (ocrQueue.length > 0 && options?.ocrProvider) {
    ocrQueue.sort((a, b) => a.idx - b.idx)
    const work = ocrQueue.map(({ page, idx }) => {
      const vp = page.getViewport({ scale: ocrScale })
      return { page, idx, vp, ...budget.reserve(vp) }
    })
    const cp = options.canvasProvider ?? (await resolveDefaultCanvasProvider())
    const ocrProv = options.ocrProvider
    let firstErr: unknown
    let hasErr = false
    const inFlight = new Set<Promise<void>>()
    const allJobs: Promise<void>[] = []
    for (const e of work) {
      if (hasErr) break
      while (inFlight.size >= 4) {
        await untilAborted(signal, () => Promise.race(inFlight))
        if (hasErr) break
      }
      if (hasErr) break
      signal?.throwIfAborted()
      const { vp, width: cw, height: ch } = e
      const pc = cp.createCanvas(cw, ch)
      const pctx = context2d(pc, "scanned PDF OCR") as Canvas2DContextLike
      if (options.fillWhiteForOcr) {
        pctx.fillStyle = "#ffffff"
        pctx.fillRect(0, 0, cw, ch)
      }
      await e.page.render({
        canvasContext: pctx as unknown as CanvasRenderingContext2D,
        viewport: vp,
        canvas: pc as unknown as HTMLCanvasElement,
        intent: "print",
      }).promise
      const prepared = await prepareCanvasForOcr(
        (ctx, w, h) => (ctx as Canvas2DContextLike).drawImage?.(pc, 0, 0, w, h),
        cw,
        ch,
        cp,
        { allowUpscale: ocrScale < 1.8, preferPgm, sourceCanvas: pc },
      )
      signal?.throwIfAborted()
      const idx = e.idx
      const job = (async () => {
        const entry = pages[idx]
        if (!entry) return
        const raw = await ocrProv.recognize(prepared.pngBytes, {
          width: prepared.ocrWidth,
          height: prepared.ocrHeight,
          mimeType: prepared.mimeType,
        })
        const built = buildOcrTextAndWords(scaleOcrWords(raw.words, prepared.scale, cw, ch))
        const { normalized: ocrText, normToOrig } = buildOcrNormalizedText(built.text)
        let vectorTextOffset: number | undefined
        let text = ocrText
        if (entry.items.length > 0 && entry.text.trim()) {
          const lower = ocrText.toLowerCase()
          const ocrToks = new Set(lower.match(/[\p{L}\p{N}@._-]{4,}/gu) ?? [])
          const toks = entry.text.match(/[\p{L}\p{N}@._-]{4,}/gu) ?? []
          if (
            toks.some((t) => {
              const lt = t.toLowerCase()
              return !ocrToks.has(lt) && !lower.includes(lt)
            })
          ) {
            vectorTextOffset = ocrText.length > 0 ? ocrText.length + 1 : 0
            text = ocrText.length > 0 ? `${ocrText}\n${entry.text}` : entry.text
          }
        }
        entry.text = text
        entry.scanned = false
        entry.ocrPage = {
          canvasWidth: cw,
          canvasHeight: ch,
          scale: ocrScale,
          tracked: built.tracked,
          ocrTextLength: ocrText.length,
          normToOrig,
          ...(vectorTextOffset !== undefined ? { vectorTextOffset } : {}),
          ...(options.retainRenderedCanvas ? { renderedCanvas: pc } : {}),
        }
        ocrApplied = true
      })()
      const tracked = job
        .catch((err) => {
          if (!hasErr) {
            hasErr = true
            firstErr = err
          }
        })
        .finally(() => {
          inFlight.delete(tracked)
        })
      inFlight.add(tracked)
      allJobs.push(tracked)
    }
    await untilAborted(signal, () => Promise.all(allJobs))
    if (hasErr) throw firstErr
  }

  // On an error, such as an image over maxImageSize, pdf.js cuts the drawing list short without
  // saying so, and OCR gets a page without the image. Skipping errors gives a longer list.
  let lenient: LoadedPdf | undefined
  for (const entry of pages) {
    if (entry.scanned || entry.drawnOps === undefined) continue
    signal?.throwIfAborted()
    lenient ??= await openLenient()
    const page = await lenient.getPage(entry.pageNumber)
    const missed = (await page.getOperatorList()).fnArray.length - entry.drawnOps
    page.cleanup()
    if (missed > 0) {
      budget.consume(0, 0, missed)
      entry.scanned = true
    }
  }
  await lenient?.loadingTask.destroy()

  const scannedPages = pages.filter((p) => p?.scanned).map((p) => p.pageNumber)
  const warnings: string[] = []
  if (scannedPages.length > 0) {
    warnings.push(
      `PDF page(s) ${scannedPages.join(", ")} ${canOcrScanned ? "have content that could not be read, even with" : "appear to be scanned images without a text layer and cannot be inspected without"} OCR.`,
    )
  }

  return { pages, metadata, scannedPages, warnings, ocrApplied, budget }
}

export async function extractPdf(
  bytes: Uint8Array,
  options?: {
    pdfWorkerSrc?: string
    ocrProvider?: OcrProvider
    canvasProvider?: PdfCanvasProvider
    ocrScannedPdfPages?: boolean
    leaveScannedPagesUnreported?: boolean
    signal?: AbortSignal
  },
): Promise<ExtractedFile> {
  const inspected = await inspectPdfDocument(bytes, options)
  try {
    const sections: ExtractedSection[] = inspected.pages.map((p) => {
      const annotText = p.annotations.map((a) => a.text).join("\n")
      const combined = annotText ? `${p.text}${p.text ? "\n" : ""}${annotText}` : p.text
      return {
        id: `page-${p.pageNumber}`,
        label: `Sida ${p.pageNumber}`,
        text: combined,
        pageIndex: p.pageNumber - 1,
        scanned: p.scanned,
      }
    })

    return {
      format: "pdf",
      mimeType: "application/pdf",
      text: sections
        .map((s) => s.text)
        .filter((t) => t.length > 0)
        .join("\n\n"),
      sections,
      metadata: inspected.metadata,
      warnings: inspected.warnings,
      scannedPages: inspected.scannedPages,
      totalPages: inspected.doc.numPages,
      ...(inspected.ocrApplied ? { ocrApplied: true } : {}),
    }
  } finally {
    await inspected.close()
  }
}

export async function redactPdf(
  bytes: Uint8Array,
  redactFn: TextRedactor,
  // Read here, by name and before any wait, so later changes by the caller have no effect.
  {
    pdfStyle,
    canvasProvider,
    pdfWorkerSrc,
    burnAllPdfPages,
    ocrProvider,
    ocrScannedPdfPages,
    signal,
  }: {
    pdfStyle?: PdfRedactionStyle
    canvasProvider?: PdfCanvasProvider
    pdfWorkerSrc?: string
    burnAllPdfPages?: boolean
    ocrProvider?: OcrProvider
    ocrScannedPdfPages?: boolean
    signal?: AbortSignal
  } = {},
): Promise<{
  bytes: Uint8Array
  extractedText: string
  redactedText: string
  totalRedactions: number
  counts: Record<string, number>
  redactions: Redaction[]
  map: Record<string, string>
  metadataCleared: string[]
  metadataValues: string[]
  warnings: string[]
  scannedPages: number[]
  redactedPages: number[]
  totalPages: number
  ocrApplied?: boolean
}> {
  const style = copyStyle(pdfStyle)
  const scale = pdfStyle?.scale ?? 2.5
  const jpegQuality = pdfStyle?.jpegQuality ?? 0.92
  const preferJpeg = pdfStyle?.imageFormat !== "png"
  const inspected = await inspectPdfDocument(bytes, {
    pdfWorkerSrc,
    ocrProvider,
    canvasProvider,
    ocrScannedPdfPages,
    ocrScale: scale,
    retainRenderedCanvas: true,
    fillWhiteForOcr: preferJpeg,
    signal,
  })
  try {
    const offs: Array<{
      ts: number
      te: number
      ars: Array<{ s: number; e: number; rect?: [number, number, number, number] }>
    }> = []
    const chunks: string[] = []
    let cur = 0

    for (let i = 0; i < inspected.pages.length; i++) {
      const p = inspected.pages[i]
      if (!p) continue
      if (!p.text && !p.annotations.some((a) => a.text)) {
        offs[i] = { ts: cur, te: cur, ars: [] }
        continue
      }
      if (chunks.length > 0) {
        chunks.push("\n\n")
        cur += 2
      }
      const ts = cur
      if (p.text) {
        chunks.push(p.text)
        cur += p.text.length
      }
      const te = cur
      const ars: Array<{ s: number; e: number; rect?: [number, number, number, number] }> = []
      let wrote = p.text.length > 0
      for (const a of p.annotations) {
        if (!a.text) continue
        if (wrote) {
          chunks.push("\n")
          cur++
        }
        const s = cur
        chunks.push(a.text)
        cur += a.text.length
        wrote = true
        ars.push({ s, e: cur, rect: a.rect })
      }
      offs[i] = { ts, te, ars }
    }

    const combinedText = chunks.join("")
    const result = await untilAborted(signal, async () => redactFn(combinedText))
    const { PDFDocument, PDFName } = await loadPdfLib()
    const outDoc = await PDFDocument.create()

    interface Plan {
      idx: number
      p: ExtractedPdfPage
      reds: Array<{ start: number; end: number; label: string; replacement: string }>
      ab: PdfRedactionBox[]
      burn: boolean
    }
    const plans: Plan[] = []
    let hasUnburned = false

    const sortedReds =
      result.redactions.length > 1
        ? [...result.redactions].sort((a, b) => a.start - b.start)
        : result.redactions
    let redCursor = 0

    for (let i = 0; i < inspected.pages.length; i++) {
      const p = inspected.pages[i]
      const off = offs[i]
      if (!p || !off) continue
      const lastAr = off.ars[off.ars.length - 1]
      const pageEnd = lastAr ? lastAr.e : off.te
      const reds: Plan["reds"] = []
      const ab: PdfRedactionBox[] = []
      let hasAPii = false
      while (redCursor < sortedReds.length && (sortedReds[redCursor] as Redaction).end <= off.ts)
        redCursor++
      let arCursor = 0
      for (let ri = redCursor; ri < sortedReds.length; ri++) {
        const r = sortedReds[ri] as Redaction
        if (r.start >= pageEnd) break
        if (r.end > off.ts && r.start < off.te) {
          reds.push({
            start: Math.max(0, r.start - off.ts),
            end: Math.min(off.te - off.ts, r.end - off.ts),
            label: r.label,
            replacement: r.replacement,
          })
        }
        while (
          arCursor < off.ars.length &&
          (off.ars[arCursor] as (typeof off.ars)[number]).e <= r.start
        )
          arCursor++
        for (let ai = arCursor; ai < off.ars.length; ai++) {
          const ar = off.ars[ai] as (typeof off.ars)[number]
          if (ar.s >= r.end) break
          if (r.end > ar.s && r.start < ar.e) {
            hasAPii = true
            if (ar.rect) {
              ab.push({
                x1: ar.rect[0],
                y1: ar.rect[1],
                x2: ar.rect[2],
                y2: ar.rect[3],
                replacement: r.replacement,
              })
            }
          }
        }
      }
      const burn = burnAllPdfPages === true || reds.length > 0 || ab.length > 0 || hasAPii
      if (!burn) hasUnburned = true
      plans.push({ idx: i, p, reds, ab, burn })
    }

    const copiedMap = new Map<number, Awaited<ReturnType<typeof outDoc.copyPages>>[number]>()
    if (hasUnburned) {
      const srcDoc = await PDFDocument.load(bytes, {
        ignoreEncryption: true,
        updateMetadata: false,
      })
      if (srcDoc.isEncrypted) {
        for (const pl of plans) pl.burn = true
      } else {
        const unburned = plans.filter((pl) => !pl.burn).map((pl) => pl.idx)
        const keys = ["Annots", "AA", "Metadata", "PieceInfo", "B", "StructParents", "Thumb"].map(
          (k) => PDFName.of(k),
        )
        const strip = (node: { delete(k: ReturnType<typeof PDFName.of>): unknown }) => {
          for (const k of keys) node.delete(k)
        }
        for (const idx of unburned) strip(srcDoc.getPage(idx).node)
        const copied = await outDoc.copyPages(srcDoc, unburned)
        for (let j = 0; j < unburned.length; j++) {
          const cp = copied[j]
          if (cp) {
            strip(cp.node)
            copiedMap.set(unburned[j]!, cp)
          }
        }
      }
    }

    for (const pl of plans) {
      if (!pl.burn && pl.p.ocrPage) pl.p.ocrPage.renderedCanvas = undefined
    }

    const burned = plans.filter((pl) => pl.burn)
    const redactedPages = burned.map((pl) => pl.p.pageNumber)
    const burnWorkList = burned.map((plan) => {
      const { page, ocrPage: ocr } = plan.p
      const rvp = page.getViewport({ scale })
      const cached = ocr?.scale === scale ? ocr.renderedCanvas : undefined
      const { width: rw, height: rh } = cached ?? inspected.budget.reserve(rvp)
      return { ...plan, page, ocr, rvp, cached, rw, rh }
    })

    const cp = burned.length > 0 ? (canvasProvider ?? (await resolveDefaultCanvasProvider())) : null
    const jpg = cp !== null && preferJpeg && typeof cp.toJpegBytes === "function"

    const burnPage = async ({
      p,
      reds,
      ab,
      page,
      ocr,
      rvp,
      cached,
      rw,
      rh,
    }: (typeof burnWorkList)[number]) => {
      signal?.throwIfAborted()
      const uvp = page.getViewport({ scale: 1 })
      const canvas = cached ?? cp!.createCanvas(rw, rh)
      const ctx = context2d(canvas, "PDF redaction") as Canvas2DContextLike
      if (!cached) {
        if (jpg) {
          ctx.fillStyle = "#ffffff"
          ctx.fillRect(0, 0, canvas.width, canvas.height)
        }
        await page.render({
          canvasContext: ctx as unknown as CanvasRenderingContext2D,
          viewport: rvp,
          canvas: canvas as unknown as HTMLCanvasElement,
          intent: "print",
        }).promise
      }
      if (ocr) {
        const sx = ocr.canvasWidth > 0 ? rw / ocr.canvasWidth : 1
        const sy = ocr.canvasHeight > 0 ? rh / ocr.canvasHeight : 1
        const scaled: TrackedOcrWord[] = ocr.tracked.map((it) => ({
          ...it,
          word: {
            ...it.word,
            bbox: {
              x0: it.word.bbox.x0 * sx,
              y0: it.word.bbox.y0 * sy,
              x1: it.word.bbox.x1 * sx,
              y1: it.word.bbox.y1 * sy,
            },
          },
        }))
        const { normToOrig: n2o, ocrTextLength: oLen } = ocr
        const oReds = reds
          .filter((r) => r.start < oLen)
          .map((r) => {
            const ce = Math.min(oLen, r.end)
            return {
              ...r,
              start: n2o.length ? (n2o[r.start] ?? r.start) : r.start,
              end: n2o.length ? (n2o[ce] ?? ce) : ce,
            }
          })
        drawPixelRedactionBoxes(ctx, computePixelRedactionBoxes(scaled, oReds, rw, rh), style)
        const ov = [...ab]
        if (ocr.vectorTextOffset !== undefined && p.items.length > 0) {
          const vo = ocr.vectorTextOffset
          const vr = reds
            .filter((r) => r.end > vo)
            .map((r) => ({
              start: Math.max(0, r.start - vo),
              end: r.end - vo,
              replacement: r.replacement,
            }))
          if (vr.length > 0) ov.push(...computePageRedactionBoxes(p.items, vr, ctx))
        }
        if (ov.length > 0) drawRedactionOverlay(ctx, rvp, ov, style)
        ocr.renderedCanvas = undefined
      } else {
        drawRedactionOverlay(
          ctx,
          rvp,
          [...computePageRedactionBoxes(p.items, reds, ctx), ...ab],
          style,
        )
      }
      const img =
        jpg && cp!.toJpegBytes
          ? await cp!.toJpegBytes(canvas, jpegQuality)
          : await cp!.toPngBytes(canvas)
      return { img, jpg, w: uvp.width, h: uvp.height }
    }

    // Keep up to 4 burned pages in flight across clean/unburned page gaps so sparse-PII
    // multi-page PDFs still achieve full 4-way render/encode parallelism while preserving
    // exact output page order and a bounded 4-canvas memory ceiling.
    const BURN_CONCURRENCY = 4
    let nextBurnToSchedule = 0
    const inFlightBurns = new Map<number, ReturnType<typeof burnPage>>()
    const fillBurnWindow = () => {
      if (!cp) return
      while (inFlightBurns.size < BURN_CONCURRENCY && nextBurnToSchedule < burnWorkList.length) {
        const work = burnWorkList[nextBurnToSchedule]!
        nextBurnToSchedule++
        const burn = burnPage(work)
        // The loop below awaits one page at a time. The others may fail before their turn.
        burn.catch(() => {})
        inFlightBurns.set(work.idx, burn)
      }
    }
    fillBurnWindow()

    for (const pl of plans) {
      if (!pl.burn) {
        const cpPage = copiedMap.get(pl.idx)
        if (cpPage) {
          outDoc.addPage(cpPage)
          copiedMap.delete(pl.idx)
        }
        continue
      }
      const pending = inFlightBurns.get(pl.idx)
      if (!pending) continue
      const enc = await pending
      inFlightBurns.delete(pl.idx)
      fillBurnWindow()
      const img = enc.jpg ? await outDoc.embedJpg(enc.img) : await outDoc.embedPng(enc.img)
      outDoc.addPage([enc.w, enc.h]).drawImage(img, { x: 0, y: 0, width: enc.w, height: enc.h })
    }

    // Explicitly scrub Info dictionary (new PDFDocument has no XMP / AcroForm / Outlines).
    outDoc.setTitle("")
    outDoc.setAuthor("")
    outDoc.setSubject("")
    outDoc.setKeywords([])
    outDoc.setCreator("Maskera")
    outDoc.setProducer("Maskera")

    return {
      bytes: await outDoc.save({ useObjectStreams: true }),
      extractedText: combinedText,
      redactedText: result.text,
      totalRedactions: result.redactions.length,
      counts: countByLabel(result.redactions),
      redactions: result.redactions,
      map: result.map,
      metadataCleared: Object.keys(inspected.metadata),
      metadataValues: Object.values(inspected.metadata),
      warnings: inspected.warnings,
      scannedPages: inspected.scannedPages,
      redactedPages,
      totalPages: inspected.doc.numPages,
      ...(inspected.ocrApplied ? { ocrApplied: true } : {}),
    }
  } finally {
    await inspected.close()
  }
}

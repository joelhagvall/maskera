import type { Redaction } from "@maskera/core"
import {
  buildOcrNormalizedText,
  buildOcrTextAndWords,
  computePixelRedactionBoxes,
  drawPixelRedactionBoxes,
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
  ascent?: number
  descent?: number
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
  pageNumber: number
  text: string
  items: TrackedPdfItem[]
  annotations: PdfAnnotationInfo[]
  scanned: boolean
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
): { x1: number; y1: number; x2: number; y2: number } {
  const [a = 12, b = 0, c = 0, d = 12, e = 0, f = 0] = transform
  const lenX = Math.hypot(a, b) || 1
  const lenY = Math.hypot(c, d) || 1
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
  isHorizontal: boolean
} {
  const [a = 12, b = 0, c = 0, d = 12, e = 0, f = 0] = item.transform
  const fontHeight = Math.max(Math.hypot(c, d), Math.hypot(a, b), item.height || 0, 6)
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
      isHorizontal: true,
    }
  }

  return {
    ...rotatedRectBounds(item.transform, 0, width, -fontHeight * 0.3, fontHeight * 1.08),
    fontHeight,
    isHorizontal: false,
  }
}

function isWrappedIdentifierContinuation(prevText: string, nextStr: string): "" | " " | null {
  const trimmedNext = nextStr.trimStart()
  if (/(?:\b\d{6}|\b\d{8})[-\u2010-\u2013\u2212]$/.test(prevText) && /^\d{4}\b/.test(trimmedNext)) {
    return ""
  }
  if (/[A-Za-z0-9._%+-]+@$/.test(prevText) && /^[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(trimmedNext)) {
    return ""
  }
  if (
    /\b0\d{1,3}[-\u2010-\u2013\u2212]\d{2,3}$/.test(prevText) &&
    /^\d{2}\s?\d{2}\b/.test(trimmedNext)
  ) {
    return " "
  }
  return null
}

function buildPageTextAndMap(
  rawItems: readonly unknown[],
  styles?: Record<string, PdfTextStyleLike>,
): {
  text: string
  items: TrackedPdfItem[]
} {
  const items: TrackedPdfItem[] = []
  let text = ""
  let prevOriginX = 0
  let prevOriginY = 0
  let prevEndX = 0
  let prevEndY = 0
  let prevUx = 1
  let prevUy = 0
  let prevVx = 0
  let prevVy = 1
  let prevLineStartX = 0
  let prevLineStartY = 0
  let hasPrev = false
  let prevHadEol = false

  for (const raw of rawItems) {
    if (!isPdfTextItem(raw)) continue
    if (raw.str.length === 0) {
      if (raw.hasEOL) prevHadEol = true
      continue
    }

    const bounds = computeItemBounds(raw)
    const [a = 12, b = 0, c = 0, d = 12, e = 0, f = 0] = raw.transform
    const scaleX = Math.hypot(a, b) || 1
    const scaleY = Math.hypot(c, d) || 1
    const ux = a / scaleX
    const uy = b / scaleX
    const vx = c / scaleY
    const vy = d / scaleY
    const itemWidth =
      typeof raw.width === "number" && raw.width > 0
        ? raw.width
        : bounds.fontHeight * 0.55 * Math.max(1, raw.str.length)
    const endX = e + ux * itemWidth
    const endY = f + uy * itemWidth
    const style = raw.fontName ? styles?.[raw.fontName] : undefined
    const fontFamily = style?.fontFamily || "sans-serif"

    let startedNewLine = !hasPrev
    if (hasPrev && text.length > 0) {
      const sameDir = ux * prevUx + uy * prevUy > 0.95
      const perpDelta = sameDir
        ? Math.abs((e - prevOriginX) * prevVx + (f - prevOriginY) * prevVy)
        : Number.POSITIVE_INFINITY
      const lineChanged = prevHadEol || !sameDir || perpDelta > bounds.fontHeight * 0.6

      if (lineChanged) {
        const wrapJoin =
          sameDir &&
          perpDelta <= bounds.fontHeight * 2.8 &&
          Math.abs((e - prevLineStartX) * prevUx + (f - prevLineStartY) * prevUy) <=
            bounds.fontHeight * 4
            ? isWrappedIdentifierContinuation(text, raw.str)
            : null
        if (wrapJoin !== null) {
          if (wrapJoin && !/\s$/.test(text) && !/^\s/.test(raw.str)) text += wrapJoin
        } else {
          if (!text.endsWith("\n")) text += "\n"
          startedNewLine = true
        }
      } else {
        const advanceGap = (e - prevEndX) * prevUx + (f - prevEndY) * prevUy
        if (advanceGap < -bounds.fontHeight * 0.5) {
          // Out-of-order fragment on the same baseline (e.g. right column emitted
          // before left column): separate so unrelated columns never glue together.
          if (!/\s$/.test(text) && !/^\s/.test(raw.str)) {
            text += advanceGap < -bounds.fontHeight * 1.5 ? "\n" : " "
          }
          startedNewLine = true
        } else {
          const needsSpace =
            advanceGap > bounds.fontHeight * 0.16 && !/\s$/.test(text) && !/^\s/.test(raw.str)
          if (needsSpace) text += " "
        }
      }
    }

    const start = text.length
    text += raw.str
    const end = text.length

    items.push({
      str: raw.str,
      start,
      end,
      x1: bounds.x1,
      y1: bounds.y1,
      x2: bounds.x2,
      y2: bounds.y2,
      fontHeight: bounds.fontHeight,
      fontFamily,
      width: itemWidth,
      transform: [a, b, c, d, e, f],
      isHorizontal: bounds.isHorizontal,
    })

    if (startedNewLine) {
      prevLineStartX = e
      prevLineStartY = f
    }
    prevOriginX = e
    prevOriginY = f
    prevEndX = endX
    prevEndY = endY
    prevUx = ux
    prevUy = uy
    prevVx = vx
    prevVy = vy
    hasPrev = true
    prevHadEol = raw.hasEOL === true
  }

  return { text, items }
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
  const sensitiveInfoKeys = [
    "Title",
    "Author",
    "Subject",
    "Keywords",
    "Creator",
    "Producer",
  ] as const

  if (meta.info && typeof meta.info === "object") {
    const info = meta.info as Record<string, unknown>
    for (const key of sensitiveInfoKeys) {
      const value = info[key]
      if (typeof value === "string" && value.trim()) {
        out[key] = value.trim()
      }
    }
    const custom = info.Custom
    if (custom instanceof Map) {
      for (const [k, v] of custom.entries()) {
        if (typeof k === "string" && typeof v === "string" && v.trim()) out[k] = v.trim()
      }
    } else if (custom && typeof custom === "object") {
      for (const [k, v] of Object.entries(custom as Record<string, unknown>)) {
        if (typeof v === "string" && v.trim()) out[k] = v.trim()
      }
    }
  }
  if (meta.metadata && typeof meta.metadata === "object") {
    const metadataObj = meta.metadata as {
      getAll?: () => Record<string, unknown>
      getRaw?: () => unknown
    }
    let extractedXmp = false
    if (typeof metadataObj.getAll === "function") {
      const xmp = metadataObj.getAll()
      for (const [k, raw] of Object.entries(xmp)) {
        const values = Array.isArray(raw) ? raw : [raw]
        const joined = values
          .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
          .map((v) => v.trim())
          .join(" ")
        if (joined) {
          out[`xmp:${k}`] = joined
          extractedXmp = true
        }
      }
    }
    if (!extractedXmp && typeof metadataObj.getRaw === "function") {
      const rawXml = metadataObj.getRaw()
      if (typeof rawXml === "string" && rawXml.trim()) {
        const stripped = rawXml.replace(/<!--[\s\S]*?-->/g, " ").replace(/<\?[\s\S]*?\?>/g, " ")
        const fragments: string[] = []
        const seen = new Set<string>()
        const pushFragment = (value: string) => {
          const clean = unescapeXml(value).replace(/\s+/g, " ").trim()
          if (clean && !seen.has(clean)) {
            seen.add(clean)
            fragments.push(clean)
          }
        }
        // Extract element text content between tags.
        for (const match of stripped.matchAll(/>([^<]+)</g)) {
          pushFragment(match[1] ?? "")
        }
        // Extract non-namespace attribute values (e.g. pdf:Author="..." on rdf:Description).
        const structuralAttrs = new Set([
          "xmlns",
          "rdf:about",
          "rdf:parsetype",
          "rdf:resource",
          "x:xmptk",
          "xml:lang",
        ])
        for (const match of stripped.matchAll(
          /\b([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g,
        )) {
          const name = (match[1] ?? "").toLowerCase()
          if (name.startsWith("xmlns:") || structuralAttrs.has(name)) continue
          pushFragment(match[2] ?? match[3] ?? "")
        }
        if (fragments.length > 0) {
          out["xmp:raw"] = fragments.join(" ")
        }
      }
    }
  }
  return out
}

async function resolveDefaultCanvasProvider(): Promise<PdfCanvasProvider> {
  return resolveDefaultImageCanvasProvider()
}

function mergeLineBoxes(boxes: readonly PdfRedactionBox[]): PdfRedactionBox[] {
  if (boxes.length <= 1) return [...boxes]
  const sorted = [...boxes].sort((a, b) => {
    const cyA = (a.y1 + a.y2) / 2
    const cyB = (b.y1 + b.y2) / 2
    if (Math.abs(cyA - cyB) > Math.min(a.y2 - a.y1, b.y2 - b.y1) * 0.5) {
      return cyB - cyA
    }
    return a.x1 - b.x1
  })

  const merged: PdfRedactionBox[] = []
  for (const box of sorted) {
    const prev = merged[merged.length - 1]
    if (prev && prev.replacement === box.replacement) {
      const hPrev = prev.y2 - prev.y1
      const hCur = box.y2 - box.y1
      const yOverlap = Math.min(prev.y2, box.y2) - Math.max(prev.y1, box.y1)
      const minH = Math.min(hPrev, hCur)
      const xGap = box.x1 - prev.x2
      if (minH > 0 && yOverlap > minH * 0.45 && xGap <= Math.max(hPrev, hCur) * 1.5) {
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

/**
 * Estimates the fractional `[startFrac, endFrac]` span of `str.slice(localStart, localEnd)`
 * inside a PDF `TextItem`. Uses canvas `measureText` across both the declared
 * font family and proportional sans/serif fallbacks, taking the conservative
 * `[min(start), max(end)]` envelope so narrow/wide proportional glyphs (e.g.
 * `"iiii..."` vs `"WWWW..."`) can never leave PII pixels uncovered.
 */
function measureSubspanFractions(
  ctx: Canvas2DContextLike | null,
  str: string,
  localStart: number,
  localEnd: number,
  fontFamily: string,
): { startFrac: number; endFrac: number } {
  const len = Math.max(1, str.length)
  if (localStart <= 0 && localEnd >= len) {
    return { startFrac: 0, endFrac: 1 }
  }

  const isMonospace = /\bmono/i.test(fontFamily)
  if (isMonospace || !ctx?.measureText) {
    return { startFrac: localStart / len, endFrac: localEnd / len }
  }

  const prefix = str.slice(0, localStart)
  const uptoEnd = str.slice(0, localEnd)
  const families = new Set<string>([
    fontFamily,
    "Helvetica, Arial, sans-serif",
    "Times New Roman, Times, serif",
  ])

  let minStart = 1
  let maxEnd = 0
  let measuredAny = false

  ctx.save()
  for (const family of families) {
    ctx.font = `100px ${family}`
    const fullW = ctx.measureText(str).width
    if (!(fullW > 0)) continue
    const startW = localStart > 0 ? ctx.measureText(prefix).width : 0
    const endW = localEnd < len ? ctx.measureText(uptoEnd).width : fullW
    minStart = Math.min(minStart, Math.max(0, startW / fullW))
    maxEnd = Math.max(maxEnd, Math.min(1, endW / fullW))
    measuredAny = true
  }
  ctx.restore()

  if (!measuredAny || maxEnd <= minStart) {
    return { startFrac: localStart / len, endFrac: localEnd / len }
  }
  return { startFrac: minStart, endFrac: maxEnd }
}

function computePageRedactionBoxes(
  items: readonly TrackedPdfItem[],
  pageRedactions: ReadonlyArray<{ start: number; end: number; replacement: string }>,
  ctx: Canvas2DContextLike | null,
): PdfRedactionBox[] {
  const boxes: PdfRedactionBox[] = []

  for (const r of pageRedactions) {
    const rawForSpan: PdfRedactionBox[] = []
    for (const item of items) {
      if (item.end <= r.start || item.start >= r.end) continue
      const len = Math.max(1, item.str.length)
      const localStart = Math.max(0, r.start - item.start)
      const localEnd = Math.min(len, r.end - item.start)
      const padX = Math.max(3, item.fontHeight * 0.25)
      const padY = Math.max(1.5, item.fontHeight * 0.12)
      const { startFrac, endFrac } = measureSubspanFractions(
        ctx,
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

  return boxes
}

function drawRedactionOverlay(
  ctx: Canvas2DContextLike,
  viewport: { convertToViewportPoint(x: number, y: number): number[] },
  boxes: readonly PdfRedactionBox[],
  style: PdfRedactionStyle,
): void {
  const fillColor = style.fillColor ?? "#111111"
  const textColor = style.textColor ?? "#ffffff"
  const showLabels = style.showLabels !== false

  for (const box of boxes) {
    const corners = [
      viewport.convertToViewportPoint(box.x1, box.y1),
      viewport.convertToViewportPoint(box.x2, box.y1),
      viewport.convertToViewportPoint(box.x1, box.y2),
      viewport.convertToViewportPoint(box.x2, box.y2),
    ]
    let minX = Number.POSITIVE_INFINITY
    let minY = Number.POSITIVE_INFINITY
    let maxX = Number.NEGATIVE_INFINITY
    let maxY = Number.NEGATIVE_INFINITY
    for (const pt of corners) {
      const px = Number(pt[0] ?? 0)
      const py = Number(pt[1] ?? 0)
      if (px < minX) minX = px
      if (py < minY) minY = py
      if (px > maxX) maxX = px
      if (py > maxY) maxY = py
    }
    const rx = minX
    const ry = minY
    const rw = maxX - minX
    const rh = maxY - minY
    if (rw < 1 || rh < 1) continue

    ctx.save()
    ctx.fillStyle = fillColor
    ctx.fillRect(rx, ry, rw, rh)

    if (showLabels && box.replacement && rw >= 24 && rh >= 10) {
      const pad = Math.min(4, rw * 0.08)
      const maxTextWidth = Math.max(4, rw - pad * 2)
      const fontSize = Math.max(8, Math.min(rh * 0.62, 22))
      ctx.beginPath()
      ctx.rect(rx, ry, rw, rh)
      ctx.clip()
      ctx.fillStyle = textColor
      ctx.font = `600 ${fontSize.toFixed(1)}px sans-serif`
      ctx.textAlign = "center"
      ctx.textBaseline = "middle"
      ctx.fillText(box.replacement, rx + rw / 2, ry + rh / 2 + fontSize * 0.04, maxTextWidth)
    }
    ctx.restore()
  }
}

function inspectRasterCoverage(
  opList: { fnArray: number[]; argsArray: unknown[] },
  ops: PdfjsModule["OPS"],
  pageArea: number,
): { maxSingleArea: number; totalArea: number } {
  if (!(pageArea > 0)) return { maxSingleArea: 0, totalArea: 0 }
  const imageOps = new Set<number>([
    ops.paintImageXObject,
    ops.paintInlineImageXObject,
    ops.paintImageMaskXObject,
  ])
  type Mat = [number, number, number, number, number, number]
  let ctm: Mat = [1, 0, 0, 1, 0, 0]
  const stack: Mat[] = []
  let maxSingleArea = 0
  let totalArea = 0
  const minSignificantArea = pageArea * 0.01
  for (let i = 0; i < opList.fnArray.length; i++) {
    const fn = opList.fnArray[i]
    if (fn === ops.save) {
      stack.push([...ctm])
    } else if (fn === ops.restore) {
      ctm = stack.pop() ?? [1, 0, 0, 1, 0, 0]
    } else if (fn === ops.transform) {
      const args = opList.argsArray[i]
      if (Array.isArray(args) && args.length >= 6) {
        const a = Number(args[0] ?? 1)
        const b = Number(args[1] ?? 0)
        const c = Number(args[2] ?? 0)
        const d = Number(args[3] ?? 1)
        const e = Number(args[4] ?? 0)
        const f = Number(args[5] ?? 0)
        const [m0, m1, m2, m3, m4, m5] = ctm
        ctm = [
          m0 * a + m2 * b,
          m1 * a + m3 * b,
          m0 * c + m2 * d,
          m1 * c + m3 * d,
          m0 * e + m2 * f + m4,
          m1 * e + m3 * f + m5,
        ]
      }
    } else if (fn !== undefined && imageOps.has(fn)) {
      const area = Math.min(pageArea, Math.abs(ctm[0] * ctm[3] - ctm[1] * ctm[2]))
      if (area > maxSingleArea) maxSingleArea = area
      if (area >= minSignificantArea) totalArea += area
    }
  }
  return { maxSingleArea, totalArea }
}

async function inspectPdfDocument(
  bytes: Uint8Array,
  options?: {
    pdfWorkerSrc?: string
    ocrProvider?: OcrProvider
    canvasProvider?: PdfCanvasProvider
    ocrScannedPdfPages?: boolean
    ocrScale?: number
    skipScannedDetection?: boolean
    retainRenderedCanvas?: boolean
    fillWhiteForOcr?: boolean
  },
): Promise<{
  pdfjs: PdfjsModule
  loadingTask: ReturnType<PdfjsModule["getDocument"]>
  doc: Awaited<ReturnType<PdfjsModule["getDocument"]>["promise"]>
  pages: ExtractedPdfPage[]
  metadata: Record<string, string>
  scannedPages: number[]
  warnings: string[]
  ocrApplied: boolean
}> {
  const pdfjs = await loadPdfjs(options?.pdfWorkerSrc)
  // Always slice bytes because pdf.js transfers/detaches the underlying ArrayBuffer.
  const loadingTask = pdfjs.getDocument({
    data: bytes.slice(),
    useSystemFonts: true,
    verbosity: 0,
  })
  const doc = await loadingTask.promise

  const meta = await doc.getMetadata().catch(() => ({ info: {}, metadata: null }))
  const metadata = collectPdfMetadataStrings(meta)
  const canOcrScanned = Boolean(options?.ocrProvider) && options?.ocrScannedPdfPages !== false
  const ocrScale = options?.ocrScale ?? 2.0
  const skipScannedDetection = options?.skipScannedDetection === true && !canOcrScanned
  const preferPgm = supportsPgmOcr(options?.ocrProvider)

  const ops = pdfjs.OPS
  const visualContentOpSet = new Set<number>([
    ops.paintImageXObject,
    ops.paintInlineImageXObject,
    ops.paintImageMaskXObject,
    ops.constructPath,
    ops.stroke,
    ops.closeStroke,
    ops.fill,
    ops.eoFill,
    ops.fillStroke,
    ops.eoFillStroke,
    ops.closeFillStroke,
    ops.closeEOFillStroke,
  ])

  let canvasProviderPromise: Promise<PdfCanvasProvider> | null = options?.canvasProvider
    ? Promise.resolve(options.canvasProvider)
    : null
  const pages: ExtractedPdfPage[] = new Array(doc.numPages)
  const ocrQueue: Array<{ idx: number; page: Awaited<ReturnType<typeof doc.getPage>> }> = []

  // Pass 1: extract vector text, annotations & raster coverage in bounded parallel batches.
  for (let start = 1; start <= doc.numPages; start += 8) {
    const end = Math.min(doc.numPages, start + 7)
    await Promise.all(
      Array.from({ length: end - start + 1 }, async (_, offset) => {
        const pageNumber = start + offset
        const page = await doc.getPage(pageNumber)
        const [textContent, rawAnnotations] = await Promise.all([
          page.getTextContent(),
          page.getAnnotations().catch(() => []),
        ])
        const { text, items } = buildPageTextAndMap(
          textContent.items,
          textContent.styles as Record<string, PdfTextStyleLike> | undefined,
        )
        const annotations = extractAnnotationTexts(rawAnnotations)
        let scanned = false
        let needsRasterOcr = false
        const trimmedLen = text.trim().length
        if (!skipScannedDetection && (trimmedLen < 120 || canOcrScanned)) {
          const opList = await page.getOperatorList().catch(() => null)
          if (opList) {
            if (trimmedLen < 10) {
              if (opList.fnArray.some((fn: number) => visualContentOpSet.has(fn))) {
                scanned = needsRasterOcr = true
              }
            } else {
              const vp = page.getViewport({ scale: 1 })
              const area = vp.width * vp.height
              const cov = inspectRasterCoverage(opList, ops, area)
              if (
                trimmedLen < 120 &&
                (cov.maxSingleArea >= area * 0.45 || cov.totalArea >= area * 0.45)
              ) {
                scanned = needsRasterOcr = true
              } else if (
                canOcrScanned &&
                (cov.maxSingleArea >= area * 0.15 || cov.totalArea >= area * 0.35)
              ) {
                needsRasterOcr = true
              }
            }
          }
        }
        pages[pageNumber - 1] = { pageNumber, text, items, annotations, scanned }
        if (needsRasterOcr && canOcrScanned) ocrQueue.push({ idx: pageNumber - 1, page })
      }),
    )
  }

  // Pass 2: render + OCR scanned/hybrid pages across the Tesseract worker pool.
  let ocrApplied = false
  if (ocrQueue.length > 0 && options?.ocrProvider) {
    ocrQueue.sort((a, b) => a.idx - b.idx)
    if (!canvasProviderPromise) canvasProviderPromise = resolveDefaultCanvasProvider()
    const canvasProvider = await canvasProviderPromise
    const ocrProvider = options.ocrProvider
    for (let start = 0; start < ocrQueue.length; start += 4) {
      const preparedSlice = []
      for (const entry of ocrQueue.slice(start, start + 4)) {
        const vp = entry.page.getViewport({ scale: ocrScale })
        const cw = Math.max(1, Math.ceil(vp.width))
        const ch = Math.max(1, Math.ceil(vp.height))
        const pageCanvas = canvasProvider.createCanvas(cw, ch)
        const pageCtx = pageCanvas.getContext("2d") as Canvas2DContextLike | null
        if (!pageCtx) throw new Error("Could not acquire 2D canvas context for scanned PDF OCR.")
        if (options.fillWhiteForOcr) {
          pageCtx.fillStyle = "#ffffff"
          pageCtx.fillRect(0, 0, cw, ch)
        }
        await entry.page.render({
          canvasContext: pageCtx as unknown as CanvasRenderingContext2D,
          viewport: vp,
          canvas: pageCanvas as unknown as HTMLCanvasElement,
          intent: "print",
        }).promise
        const prepared = await prepareCanvasForOcr(
          (ctx, w, h) => (ctx as Canvas2DContextLike).drawImage?.(pageCanvas, 0, 0, w, h),
          cw,
          ch,
          canvasProvider,
          { allowUpscale: ocrScale < 1.8, preferPgm, sourceCanvas: pageCanvas },
        )
        preparedSlice.push({ idx: entry.idx, cw, ch, pageCanvas, prepared })
      }

      await Promise.all(
        preparedSlice.map(async ({ idx, cw, ch, pageCanvas, prepared }) => {
          const entry = pages[idx]
          if (!entry) return
          const ocrRaw = await ocrProvider.recognize(prepared.pngBytes, {
            width: prepared.ocrWidth,
            height: prepared.ocrHeight,
            mimeType: prepared.mimeType,
          })
          const built = buildOcrTextAndWords(scaleOcrWords(ocrRaw.words, prepared.scale, cw, ch))
          const { normalized: ocrText, normToOrig } = buildOcrNormalizedText(built.text)
          let vectorTextOffset: number | undefined
          let text = ocrText
          if (entry.items.length > 0 && entry.text.trim().length > 0) {
            const ocrLower = ocrText.toLowerCase()
            const tokens = entry.text.match(/[\p{L}\p{N}@._-]{4,}/gu) ?? []
            if (tokens.some((tok) => !ocrLower.includes(tok.toLowerCase()))) {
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
            ...(options.retainRenderedCanvas ? { renderedCanvas: pageCanvas } : {}),
          }
          ocrApplied = true
        }),
      )
    }
  }

  const scannedPages = pages.filter((p) => p?.scanned).map((p) => p.pageNumber)
  const warnings: string[] = []
  if (scannedPages.length > 0) {
    warnings.push(
      `PDF page(s) ${scannedPages.join(", ")} appear to be scanned images without a text layer and cannot be inspected without OCR.`,
    )
  }

  return { pdfjs, loadingTask, doc, pages, metadata, scannedPages, warnings, ocrApplied }
}

export async function extractPdf(
  bytes: Uint8Array,
  options?: {
    pdfWorkerSrc?: string
    ocrProvider?: OcrProvider
    canvasProvider?: PdfCanvasProvider
    ocrScannedPdfPages?: boolean
    skipScannedDetection?: boolean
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
    await inspected.loadingTask.destroy()
  }
}

export async function redactPdf(
  bytes: Uint8Array,
  redactFn: TextRedactor,
  options?: {
    pdfStyle?: PdfRedactionStyle
    canvasProvider?: PdfCanvasProvider
    pdfWorkerSrc?: string
    burnAllPdfPages?: boolean
    ocrProvider?: OcrProvider
    ocrScannedPdfPages?: boolean
  },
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
  const style: PdfRedactionStyle = options?.pdfStyle ?? {}
  const scale = style.scale ?? 2.5
  const jpegQuality = style.jpegQuality ?? 0.92
  const preferJpeg = style.imageFormat !== "png"
  const inspected = await inspectPdfDocument(bytes, {
    pdfWorkerSrc: options?.pdfWorkerSrc,
    ocrProvider: options?.ocrProvider,
    canvasProvider: options?.canvasProvider,
    ocrScannedPdfPages: options?.ocrScannedPdfPages,
    ocrScale: scale,
    retainRenderedCanvas: true,
    fillWhiteForOcr: preferJpeg,
  })
  try {
    // Combine all page texts (plus any annotation text) so Maskera assigns
    // consistent placeholders ([NAMN_1]) across pages.
    const pageOffsets: Array<{
      pageIndex: number
      textStart: number
      textEnd: number
      annotRanges: Array<{ start: number; end: number; rect?: [number, number, number, number] }>
    }> = []

    const textChunks: string[] = []
    let cursor = 0

    for (let i = 0; i < inspected.pages.length; i++) {
      const page = inspected.pages[i]
      if (!page) continue
      const hasAnyContent = page.text.length > 0 || page.annotations.some((a) => a.text.length > 0)
      if (!hasAnyContent) {
        pageOffsets.push({ pageIndex: i, textStart: cursor, textEnd: cursor, annotRanges: [] })
        continue
      }
      if (textChunks.length > 0) {
        textChunks.push("\n\n")
        cursor += 2
      }
      const textStart = cursor
      if (page.text.length > 0) {
        textChunks.push(page.text)
        cursor += page.text.length
      }
      const textEnd = cursor

      const annotRanges: Array<{
        start: number
        end: number
        rect?: [number, number, number, number]
      }> = []
      let wroteInPage = page.text.length > 0
      for (const annot of page.annotations) {
        if (!annot.text) continue
        if (wroteInPage) {
          textChunks.push("\n")
          cursor += 1
        }
        const start = cursor
        textChunks.push(annot.text)
        cursor += annot.text.length
        wroteInPage = true
        annotRanges.push({ start, end: cursor, rect: annot.rect })
      }

      pageOffsets.push({ pageIndex: i, textStart, textEnd, annotRanges })
    }

    const combinedText = textChunks.join("")
    const result = await redactFn(combinedText)

    const { PDFDocument, PDFName } = await loadPdfLib()
    const srcDoc = await PDFDocument.load(bytes, {
      ignoreEncryption: true,
      updateMetadata: false,
    })
    const outDoc = await PDFDocument.create()

    let canvasProvider: PdfCanvasProvider | undefined = options?.canvasProvider
    const redactedPages: number[] = []

    for (let i = 0; i < inspected.pages.length; i++) {
      const pageInfo = inspected.pages[i]
      const offsetInfo = pageOffsets[i]
      if (!pageInfo || !offsetInfo) continue

      const localTextRedactions: Array<{
        start: number
        end: number
        label: string
        replacement: string
      }> = []
      const annotBoxes: PdfRedactionBox[] = []
      let hasAnnotPii = false

      for (const r of result.redactions) {
        if (r.end > offsetInfo.textStart && r.start < offsetInfo.textEnd) {
          localTextRedactions.push({
            start: Math.max(0, r.start - offsetInfo.textStart),
            end: Math.min(offsetInfo.textEnd - offsetInfo.textStart, r.end - offsetInfo.textStart),
            label: r.label,
            replacement: r.replacement,
          })
        }
        for (const ar of offsetInfo.annotRanges) {
          if (r.end > ar.start && r.start < ar.end) {
            hasAnnotPii = true
            if (ar.rect) {
              annotBoxes.push({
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

      const shouldBurn =
        options?.burnAllPdfPages === true ||
        srcDoc.isEncrypted ||
        localTextRedactions.length > 0 ||
        annotBoxes.length > 0 ||
        hasAnnotPii

      if (!shouldBurn) {
        // Strip annotations, page-level XMP metadata, actions, and private app data
        // on the source page BEFORE copyPages() so pdf-lib never copies those
        // indirect streams/dicts into outDoc.context as orphaned leaking objects.
        const srcPage = srcDoc.getPage(i)
        const stripKeys = [
          "Annots",
          "AA",
          "Metadata",
          "PieceInfo",
          "B",
          "StructParents",
          "Thumb",
        ] as const
        for (const key of stripKeys) {
          srcPage.node.delete(PDFName.of(key))
        }
        const [copied] = await outDoc.copyPages(srcDoc, [i])
        if (copied) {
          for (const key of stripKeys) {
            copied.node.delete(PDFName.of(key))
          }
          outDoc.addPage(copied)
        }
        continue
      }

      redactedPages.push(pageInfo.pageNumber)
      if (!canvasProvider) {
        canvasProvider = await resolveDefaultCanvasProvider()
      }

      const pdfjsPage = await inspected.doc.getPage(pageInfo.pageNumber)
      const unscaledViewport = pdfjsPage.getViewport({ scale: 1 })
      const renderViewport = pdfjsPage.getViewport({ scale })
      const useJpeg = preferJpeg && typeof canvasProvider.toJpegBytes === "function"
      const cachedCanvas =
        pageInfo.ocrPage?.renderedCanvas && pageInfo.ocrPage.scale === scale
          ? pageInfo.ocrPage.renderedCanvas
          : undefined
      const canvas =
        cachedCanvas ??
        canvasProvider.createCanvas(
          Math.max(1, Math.ceil(renderViewport.width)),
          Math.max(1, Math.ceil(renderViewport.height)),
        )
      const ctx = canvas.getContext("2d") as Canvas2DContextLike | null
      if (!ctx) {
        throw new Error("Could not acquire 2D canvas context for PDF redaction.")
      }

      if (!cachedCanvas) {
        if (useJpeg) {
          // Fill opaque paper white before rendering so transparent PDF canvas
          // regions encode cleanly as white in JPEG (which has no alpha channel).
          ctx.fillStyle = "#ffffff"
          ctx.fillRect(0, 0, canvas.width, canvas.height)
        }

        // Render PDF page pixels (underlying text stream will NOT be copied).
        // Use `intent: "print"` so pdf.js schedules render chunks via microtasks
        // instead of `requestAnimationFrame`, which stalls in hidden browser
        // contexts (MV3 offscreen documents, background pages, backgrounded tabs).
        await pdfjsPage.render({
          canvasContext: ctx as unknown as CanvasRenderingContext2D,
          viewport: renderViewport,
          canvas: canvas as unknown as HTMLCanvasElement,
          intent: "print",
        }).promise
      }

      if (pageInfo.ocrPage) {
        const renderW = Math.max(1, Math.ceil(renderViewport.width))
        const renderH = Math.max(1, Math.ceil(renderViewport.height))
        const sx = pageInfo.ocrPage.canvasWidth > 0 ? renderW / pageInfo.ocrPage.canvasWidth : 1
        const sy = pageInfo.ocrPage.canvasHeight > 0 ? renderH / pageInfo.ocrPage.canvasHeight : 1
        const scaledTracked: TrackedOcrWord[] = pageInfo.ocrPage.tracked.map((item) => ({
          ...item,
          word: {
            ...item.word,
            bbox: {
              x0: item.word.bbox.x0 * sx,
              y0: item.word.bbox.y0 * sy,
              x1: item.word.bbox.x1 * sx,
              y1: item.word.bbox.y1 * sy,
            },
          },
        }))
        const { normToOrig, ocrTextLength } = pageInfo.ocrPage
        const ocrRedactions = localTextRedactions
          .filter((r) => r.start < ocrTextLength)
          .map((r) => {
            const clampedEnd = Math.min(ocrTextLength, r.end)
            return {
              ...r,
              start: normToOrig.length > 0 ? (normToOrig[r.start] ?? r.start) : r.start,
              end: normToOrig.length > 0 ? (normToOrig[clampedEnd] ?? clampedEnd) : clampedEnd,
            }
          })
        const ocrBoxes = computePixelRedactionBoxes(scaledTracked, ocrRedactions, renderW, renderH)
        drawPixelRedactionBoxes(ctx, ocrBoxes, style)
        const overlayBoxes: PdfRedactionBox[] = [...annotBoxes]
        if (pageInfo.ocrPage.vectorTextOffset !== undefined && pageInfo.items.length > 0) {
          const vecOffset = pageInfo.ocrPage.vectorTextOffset
          const vectorRedactions = localTextRedactions
            .filter((r) => r.end > vecOffset)
            .map((r) => ({
              start: Math.max(0, r.start - vecOffset),
              end: r.end - vecOffset,
              replacement: r.replacement,
            }))
          if (vectorRedactions.length > 0) {
            overlayBoxes.push(...computePageRedactionBoxes(pageInfo.items, vectorRedactions, ctx))
          }
        }
        if (overlayBoxes.length > 0) {
          drawRedactionOverlay(ctx, renderViewport, overlayBoxes, style)
        }
      } else {
        const textBoxes = computePageRedactionBoxes(pageInfo.items, localTextRedactions, ctx)
        const allBoxes = [...textBoxes, ...annotBoxes]
        drawRedactionOverlay(ctx, renderViewport, allBoxes, style)
      }

      const embeddedImage =
        useJpeg && canvasProvider.toJpegBytes
          ? await outDoc.embedJpg(await canvasProvider.toJpegBytes(canvas, jpegQuality))
          : await outDoc.embedPng(await canvasProvider.toPngBytes(canvas))
      const newPage = outDoc.addPage([unscaledViewport.width, unscaledViewport.height])
      newPage.drawImage(embeddedImage, {
        x: 0,
        y: 0,
        width: unscaledViewport.width,
        height: unscaledViewport.height,
      })
    }

    // Explicitly scrub Info dictionary (new PDFDocument has no XMP / AcroForm / Outlines).
    outDoc.setTitle("")
    outDoc.setAuthor("")
    outDoc.setSubject("")
    outDoc.setKeywords([])
    outDoc.setCreator("Maskera")
    outDoc.setProducer("Maskera")

    const outBytes = new Uint8Array(await outDoc.save({ useObjectStreams: true }))
    const metadataCleared = Object.keys(inspected.metadata)
    const metadataValues = Object.values(inspected.metadata)

    return {
      bytes: outBytes,
      extractedText: combinedText,
      redactedText: result.text,
      totalRedactions: result.redactions.length,
      counts: countByLabel(result.redactions),
      redactions: result.redactions,
      map: result.map,
      metadataCleared,
      metadataValues,
      warnings: inspected.warnings,
      scannedPages: inspected.scannedPages,
      redactedPages,
      totalPages: inspected.doc.numPages,
      ...(inspected.ocrApplied ? { ocrApplied: true } : {}),
    }
  } finally {
    await inspected.loadingTask.destroy()
  }
}

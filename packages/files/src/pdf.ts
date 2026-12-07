import type { Redaction } from "@maskera/core"
import { PDFDocument, PDFName } from "pdf-lib"
import type {
  Canvas2DLike,
  ExtractedFile,
  ExtractedSection,
  PdfCanvasProvider,
  PdfRedactionStyle,
  TextRedactor,
} from "./types"
import { unescapeXml } from "./xml"

type PdfjsModule = typeof import("pdfjs-dist/legacy/build/pdf.mjs")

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
  measureText?(text: string): { width: number }
  save(): void
  restore(): void
  beginPath(): void
  rect(x: number, y: number, w: number, h: number): void
  clip(): void
}

let configuredWorkerSrc: string | undefined
let cachedPdfjsPromise: Promise<PdfjsModule> | null = null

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

function computeItemBounds(item: PdfTextItemLike): {
  x1: number
  y1: number
  x2: number
  y2: number
  fontHeight: number
  isHorizontal: boolean
} {
  const [a = 12, b = 0, c = 0, d = 12, e = 0, f = 0] = item.transform
  const scaleX = Math.hypot(a, b)
  const scaleY = Math.hypot(c, d)
  const fontHeight = Math.max(scaleY, scaleX, item.height || 0, 6)
  const width =
    typeof item.width === "number" && item.width > 0
      ? item.width
      : fontHeight * 0.55 * Math.max(1, item.str.length)

  const isHorizontal = Math.abs(b) < 0.05 && Math.abs(c) < 0.05 && a > 0 && d > 0
  if (isHorizontal) {
    // Include generous ascender (for Swedish Å/Ä/Ö) and descender room.
    return {
      x1: e,
      y1: f - fontHeight * 0.3,
      x2: e + width,
      y2: f + fontHeight * 1.08,
      fontHeight,
      isHorizontal: true,
    }
  }

  const lenX = scaleX || 1
  const ux = a / lenX
  const uy = b / lenX
  const lenY = scaleY || 1
  const vx = c / lenY
  const vy = d / lenY

  const asc = fontHeight * 1.08
  const desc = -fontHeight * 0.3
  const corners = [
    [e + vx * desc, f + vy * desc],
    [e + ux * width + vx * desc, f + uy * width + vy * desc],
    [e + vx * asc, f + vy * asc],
    [e + ux * width + vx * asc, f + uy * width + vy * asc],
  ] as const

  let x1 = Number.POSITIVE_INFINITY
  let y1 = Number.POSITIVE_INFINITY
  let x2 = Number.NEGATIVE_INFINITY
  let y2 = Number.NEGATIVE_INFINITY
  for (const [cx, cy] of corners) {
    if (cx < x1) x1 = cx
    if (cy < y1) y1 = cy
    if (cx > x2) x2 = cx
    if (cy > y2) y2 = cy
  }

  return { x1, y1, x2, y2, fontHeight, isHorizontal: false }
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
  let prevBaselineY: number | null = null
  let prevRightX = 0
  let prevHadEol = false

  for (const raw of rawItems) {
    if (!isPdfTextItem(raw)) continue
    if (raw.str.length === 0) {
      if (raw.hasEOL) prevHadEol = true
      continue
    }

    const bounds = computeItemBounds(raw)
    const baselineY = raw.transform[5] ?? 0
    const leftX = raw.transform[4] ?? 0
    const style = raw.fontName ? styles?.[raw.fontName] : undefined
    const fontFamily = style?.fontFamily || "sans-serif"

    if (text.length > 0) {
      const lineChanged =
        prevHadEol ||
        (prevBaselineY !== null && Math.abs(baselineY - prevBaselineY) > bounds.fontHeight * 0.6)
      if (lineChanged) {
        if (!text.endsWith("\n")) text += "\n"
      } else {
        const gap = leftX - prevRightX
        const needsSpace =
          gap > bounds.fontHeight * 0.16 && !/\s$/.test(text) && !/^\s/.test(raw.str)
        if (needsSpace) text += " "
      }
    }

    const start = text.length
    text += raw.str
    const end = text.length
    const [a = 12, b = 0, c = 0, d = 12, e = 0, f = 0] = raw.transform
    const itemWidth =
      typeof raw.width === "number" && raw.width > 0
        ? raw.width
        : bounds.fontHeight * 0.55 * Math.max(1, raw.str.length)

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

    prevBaselineY = baselineY
    prevRightX = bounds.x2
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

    if (typeof rec.url === "string" && rec.url.trim()) {
      snippets.push(rec.url.trim())
    }
    if (typeof rec.unsafeUrl === "string" && rec.unsafeUrl.trim()) {
      const unsafe = rec.unsafeUrl.trim()
      if (!snippets.includes(unsafe)) snippets.push(unsafe)
    }
    if (typeof rec.fieldValue === "string" && rec.fieldValue.trim()) {
      snippets.push(rec.fieldValue.trim())
    } else if (Array.isArray(rec.fieldValue)) {
      for (const v of rec.fieldValue) {
        if (typeof v === "string" && v.trim()) snippets.push(v.trim())
      }
    }
    if (rec.contentsObj && typeof rec.contentsObj === "object") {
      const str = (rec.contentsObj as Record<string, unknown>).str
      if (typeof str === "string" && str.trim()) snippets.push(str.trim())
    }
    if (typeof rec.titleObj === "object" && rec.titleObj !== null) {
      const str = (rec.titleObj as Record<string, unknown>).str
      if (typeof str === "string" && str.trim()) snippets.push(str.trim())
    }
    if (typeof rec.alternativeText === "string" && rec.alternativeText.trim()) {
      snippets.push(rec.alternativeText.trim())
    }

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
  if (typeof document !== "undefined" && typeof document.createElement === "function") {
    return {
      createCanvas(width: number, height: number): Canvas2DLike {
        const canvas = document.createElement("canvas")
        canvas.width = width
        canvas.height = height
        return canvas
      },
      async toPngBytes(canvas: Canvas2DLike): Promise<Uint8Array> {
        const htmlCanvas = canvas as HTMLCanvasElement
        const blob = await new Promise<Blob>((resolve, reject) => {
          htmlCanvas.toBlob((b) => {
            if (b) resolve(b)
            else reject(new Error("Failed to encode PDF page canvas to PNG."))
          }, "image/png")
        })
        return new Uint8Array(await blob.arrayBuffer())
      },
    }
  }

  if (typeof OffscreenCanvas !== "undefined") {
    return {
      createCanvas(width: number, height: number): Canvas2DLike {
        return new OffscreenCanvas(width, height)
      },
      async toPngBytes(canvas: Canvas2DLike): Promise<Uint8Array> {
        const off = canvas as OffscreenCanvas
        const blob = await off.convertToBlob({ type: "image/png" })
        return new Uint8Array(await blob.arrayBuffer())
      },
    }
  }

  // Node.js fallback: dynamic import via variable so browser bundlers skip it.
  const canvasPkg = "@napi-rs/canvas"
  const mod = (await import(/* @vite-ignore */ canvasPkg)) as {
    createCanvas: (
      w: number,
      h: number,
    ) => Canvas2DLike & { toBuffer(mime: "image/png"): Uint8Array }
  }
  return {
    createCanvas(width: number, height: number): Canvas2DLike {
      return mod.createCanvas(width, height)
    },
    toPngBytes(canvas: Canvas2DLike): Uint8Array {
      const napiCanvas = canvas as Canvas2DLike & { toBuffer(mime: "image/png"): Uint8Array }
      return new Uint8Array(napiCanvas.toBuffer("image/png"))
    },
  }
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
        const subX1 = item.x1 + startFrac * spanWidth
        const subX2 = item.x1 + endFrac * spanWidth
        rawForSpan.push({
          x1: subX1 - padX,
          y1: item.y1 - padY,
          x2: subX2 + padX,
          y2: item.y2 + padY,
          replacement: r.replacement,
        })
      } else {
        const [a, b, c, d, e, f] = item.transform
        const scaleX = Math.hypot(a, b) || 1
        const scaleY = Math.hypot(c, d) || 1
        const ux = a / scaleX
        const uy = b / scaleX
        const vx = c / scaleY
        const vy = d / scaleY
        const d1 = startFrac * item.width
        const d2 = endFrac * item.width
        const asc = item.fontHeight * 1.12
        const desc = -item.fontHeight * 0.34
        const corners = [
          [e + ux * d1 + vx * desc, f + uy * d1 + vy * desc],
          [e + ux * d2 + vx * desc, f + uy * d2 + vy * desc],
          [e + ux * d1 + vx * asc, f + uy * d1 + vy * asc],
          [e + ux * d2 + vx * asc, f + uy * d2 + vy * asc],
        ] as const
        let bx1 = Number.POSITIVE_INFINITY
        let by1 = Number.POSITIVE_INFINITY
        let bx2 = Number.NEGATIVE_INFINITY
        let by2 = Number.NEGATIVE_INFINITY
        for (const [cx, cy] of corners) {
          if (cx < bx1) bx1 = cx
          if (cy < by1) by1 = cy
          if (cx > bx2) bx2 = cx
          if (cy > by2) by2 = cy
        }
        rawForSpan.push({
          x1: bx1 - padX,
          y1: by1 - padY,
          x2: bx2 + padX,
          y2: by2 + padY,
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

async function inspectPdfDocument(
  bytes: Uint8Array,
  pdfWorkerSrc?: string,
): Promise<{
  pdfjs: PdfjsModule
  loadingTask: ReturnType<PdfjsModule["getDocument"]>
  doc: Awaited<ReturnType<PdfjsModule["getDocument"]>["promise"]>
  pages: ExtractedPdfPage[]
  metadata: Record<string, string>
  scannedPages: number[]
  warnings: string[]
}> {
  const pdfjs = await loadPdfjs(pdfWorkerSrc)
  // Always slice bytes because pdf.js transfers/detaches the underlying ArrayBuffer.
  const loadingTask = pdfjs.getDocument({
    data: bytes.slice(),
    useSystemFonts: true,
    verbosity: 0,
  })
  const doc = await loadingTask.promise

  const meta = await doc.getMetadata().catch(() => ({ info: {}, metadata: null }))
  const metadata = collectPdfMetadataStrings(meta)
  const pages: ExtractedPdfPage[] = []
  const scannedPages: number[] = []
  const warnings: string[] = []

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

  for (let pageNumber = 1; pageNumber <= doc.numPages; pageNumber++) {
    const page = await doc.getPage(pageNumber)
    const textContent = await page.getTextContent()
    const { text, items } = buildPageTextAndMap(
      textContent.items,
      textContent.styles as Record<string, PdfTextStyleLike> | undefined,
    )
    const rawAnnotations = await page.getAnnotations().catch(() => [])
    const annotations = extractAnnotationTexts(rawAnnotations)

    let scanned = false
    if (text.trim().length < 10) {
      const opList = await page.getOperatorList().catch(() => null)
      if (opList?.fnArray.some((fn: number) => visualContentOpSet.has(fn))) {
        scanned = true
        scannedPages.push(pageNumber)
      }
    }

    pages.push({ pageNumber, text, items, annotations, scanned })
  }

  if (scannedPages.length > 0) {
    warnings.push(
      `PDF page(s) ${scannedPages.join(", ")} appear to be scanned images without a text layer and cannot be inspected without OCR.`,
    )
  }

  return { pdfjs, loadingTask, doc, pages, metadata, scannedPages, warnings }
}

export async function extractPdf(
  bytes: Uint8Array,
  options?: { pdfWorkerSrc?: string },
): Promise<ExtractedFile> {
  const inspected = await inspectPdfDocument(bytes, options?.pdfWorkerSrc)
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
    }
  } finally {
    await inspected.loadingTask.destroy()
  }
}

function countByLabel(redactions: readonly Redaction[]): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const r of redactions) {
    counts[r.label] = (counts[r.label] ?? 0) + 1
  }
  return counts
}

export async function redactPdf(
  bytes: Uint8Array,
  redactFn: TextRedactor,
  options?: {
    pdfStyle?: PdfRedactionStyle
    canvasProvider?: PdfCanvasProvider
    pdfWorkerSrc?: string
    burnAllPdfPages?: boolean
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
}> {
  const inspected = await inspectPdfDocument(bytes, options?.pdfWorkerSrc)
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

    const srcDoc = await PDFDocument.load(bytes, {
      ignoreEncryption: true,
      updateMetadata: false,
    })
    const outDoc = await PDFDocument.create()
    const style: PdfRedactionStyle = options?.pdfStyle ?? {}
    const scale = style.scale ?? 2.5

    let canvasProvider: PdfCanvasProvider | undefined = options?.canvasProvider
    const redactedPages: number[] = []

    for (let i = 0; i < inspected.pages.length; i++) {
      const pageInfo = inspected.pages[i]
      const offsetInfo = pageOffsets[i]
      if (!pageInfo || !offsetInfo) continue

      const localTextRedactions: Array<{ start: number; end: number; replacement: string }> = []
      const annotBoxes: PdfRedactionBox[] = []
      let hasAnnotPii = false

      for (const r of result.redactions) {
        if (r.end > offsetInfo.textStart && r.start < offsetInfo.textEnd) {
          localTextRedactions.push({
            start: Math.max(0, r.start - offsetInfo.textStart),
            end: Math.min(offsetInfo.textEnd - offsetInfo.textStart, r.end - offsetInfo.textStart),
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
      const canvas = canvasProvider.createCanvas(
        Math.max(1, Math.ceil(renderViewport.width)),
        Math.max(1, Math.ceil(renderViewport.height)),
      )
      const ctx = canvas.getContext("2d") as Canvas2DContextLike | null
      if (!ctx) {
        throw new Error("Could not acquire 2D canvas context for PDF redaction.")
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

      const textBoxes = computePageRedactionBoxes(pageInfo.items, localTextRedactions, ctx)
      const allBoxes = [...textBoxes, ...annotBoxes]
      drawRedactionOverlay(ctx, renderViewport, allBoxes, style)

      const pngBytes = await canvasProvider.toPngBytes(canvas)
      const pngImage = await outDoc.embedPng(pngBytes)
      const newPage = outDoc.addPage([unscaledViewport.width, unscaledViewport.height])
      newPage.drawImage(pngImage, {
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
    }
  } finally {
    await inspected.loadingTask.destroy()
  }
}

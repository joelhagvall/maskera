import type { ImageRedactionBoxInfo, ManualRedactionBox } from "@maskera/files"
import { memo, type PointerEvent, useEffect, useRef, useState } from "react"
import copy from "../i18n"

interface DragDraft {
  startX: number
  startY: number
  curX: number
  curY: number
}

function draftToManualBox(draft: DragDraft): ManualRedactionBox | null {
  const x = Math.min(draft.startX, draft.curX)
  const y = Math.min(draft.startY, draft.curY)
  const width = Math.abs(draft.curX - draft.startX)
  const height = Math.abs(draft.curY - draft.startY)
  if (width < 0.008 || height < 0.008) return null
  return { x, y, width, height, label: "MANUELL" }
}

function toBlobPart(bytes: Uint8Array): BlobPart {
  if (
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
  ) {
    return bytes.buffer
  }
  const copyBytes = new Uint8Array(bytes.byteLength)
  copyBytes.set(bytes)
  return copyBytes.buffer
}

function normalizePoint(clientX: number, clientY: number, rect: DOMRect): { x: number; y: number } {
  if (rect.width <= 0 || rect.height <= 0) return { x: 0, y: 0 }
  return {
    x: Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)),
    y: Math.max(0, Math.min(1, (clientY - rect.top) / rect.height)),
  }
}

/**
 * Interactive local canvas preview for redacted screenshots and images.
 * Draws automatic OCR+NER boxes on a base canvas and overlays active manual
 * paint-over drags via direct DOM ref updates in requestAnimationFrame so
 * dragging runs at 120fps with zero canvas redraws or React re-renders.
 */
export const ImageRedactionPreview = memo(function ImageRedactionPreview({
  imageBytes,
  mimeType,
  autoBoxes,
  manualBoxes,
  onAddManualBox,
  onUndoManualBox,
  onClearManualBoxes,
}: {
  imageBytes: Uint8Array
  mimeType: string
  autoBoxes: readonly ImageRedactionBoxInfo[]
  manualBoxes: readonly ManualRedactionBox[]
  onAddManualBox: (box: ManualRedactionBox) => void
  onUndoManualBox: () => void
  onClearManualBoxes: () => void
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const draftElRef = useRef<HTMLDivElement | null>(null)
  const dragRef = useRef<DragDraft | null>(null)
  const dragRectRef = useRef<DOMRect | null>(null)
  const rafRef = useRef<number>(0)
  const [decodedImage, setDecodedImage] = useState<ImageBitmap | HTMLImageElement | null>(null)

  useEffect(() => {
    return () => {
      if (rafRef.current !== 0) {
        cancelAnimationFrame(rafRef.current)
        rafRef.current = 0
      }
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    let currentBitmap: ImageBitmap | null = null
    const blob = new Blob([toBlobPart(imageBytes)], { type: mimeType })

    if (typeof createImageBitmap === "function") {
      void createImageBitmap(blob)
        .then((bmp) => {
          if (cancelled) {
            bmp.close()
            return
          }
          currentBitmap = bmp
          setDecodedImage(bmp)
        })
        .catch(() => {
          // Ignore decode failure in non-image environments (e.g. jsdom).
        })
      return () => {
        cancelled = true
        setDecodedImage(null)
        currentBitmap?.close()
      }
    }

    const url = URL.createObjectURL(blob)
    let revoked = false
    const revoke = () => {
      if (!revoked) {
        revoked = true
        URL.revokeObjectURL(url)
      }
    }
    const img = new Image()
    img.onload = () => {
      revoke()
      if (cancelled) return
      setDecodedImage(img)
    }
    img.onerror = revoke
    img.src = url

    return () => {
      cancelled = true
      revoke()
      setDecodedImage(null)
    }
  }, [imageBytes, mimeType])

  useEffect(() => {
    const canvas = canvasRef.current
    const src = decodedImage
    if (!canvas || !src) return
    const width = "naturalWidth" in src ? src.naturalWidth || src.width : src.width
    const height = "naturalHeight" in src ? src.naturalHeight || src.height : src.height
    if (width <= 0 || height <= 0) return

    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width
      canvas.height = height
    }
    const ctx = canvas.getContext("2d")
    if (!ctx) return

    ctx.clearRect(0, 0, width, height)
    ctx.drawImage(src, 0, 0, width, height)

    const drawBox = (
      box: { x: number; y: number; width: number; height: number },
      replacement: string,
    ) => {
      const px = box.x * width
      const py = box.y * height
      const pw = Math.max(2, box.width * width)
      const ph = Math.max(2, box.height * height)
      ctx.save()
      ctx.fillStyle = "#111111"
      ctx.fillRect(px, py, pw, ph)
      if (replacement && ph >= 10 && pw >= 20) {
        const fontSize = Math.max(9, Math.min(20, Math.floor(ph * 0.68)))
        ctx.fillStyle = "#ffffff"
        ctx.font = `600 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif`
        ctx.textAlign = "center"
        ctx.textBaseline = "middle"
        ctx.fillText(replacement, px + pw / 2, py + ph / 2, Math.max(4, pw - 6))
      }
      ctx.restore()
    }

    for (const b of autoBoxes) {
      drawBox(b, b.replacement)
    }
    for (const m of manualBoxes) {
      drawBox(m, m.label ? `[${m.label}]` : "[MANUELL]")
    }
  }, [decodedImage, autoBoxes, manualBoxes])

  function hideDraftOverlay() {
    if (rafRef.current !== 0) {
      cancelAnimationFrame(rafRef.current)
      rafRef.current = 0
    }
    const el = draftElRef.current
    if (el) el.hidden = true
  }

  function scheduleDraftOverlay() {
    if (rafRef.current !== 0) return
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = 0
      const el = draftElRef.current
      const drag = dragRef.current
      if (!el || !drag) return
      const box = draftToManualBox(drag)
      if (!box) {
        el.hidden = true
        return
      }
      el.hidden = false
      el.style.left = `${box.x * 100}%`
      el.style.top = `${box.y * 100}%`
      el.style.width = `${box.width * 100}%`
      el.style.height = `${box.height * 100}%`
    })
  }

  function handlePointerDown(event: PointerEvent<HTMLCanvasElement>) {
    if (event.button !== 0) return
    try {
      event.currentTarget.setPointerCapture?.(event.pointerId)
    } catch {
      // Synthetic pointer events without an active pointer ID may throw.
    }
    const rect = event.currentTarget.getBoundingClientRect()
    dragRectRef.current = rect
    const pt = normalizePoint(event.clientX, event.clientY, rect)
    dragRef.current = { startX: pt.x, startY: pt.y, curX: pt.x, curY: pt.y }
    hideDraftOverlay()
  }

  function handlePointerMove(event: PointerEvent<HTMLCanvasElement>) {
    const drag = dragRef.current
    if (!drag) return
    const rect = dragRectRef.current ?? event.currentTarget.getBoundingClientRect()
    const pt = normalizePoint(event.clientX, event.clientY, rect)
    drag.curX = pt.x
    drag.curY = pt.y
    scheduleDraftOverlay()
  }

  function handlePointerUp(event: PointerEvent<HTMLCanvasElement>) {
    const drag = dragRef.current
    if (!drag) return
    try {
      if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
        event.currentTarget.releasePointerCapture?.(event.pointerId)
      }
    } catch {
      // Ignore synthetic pointer capture cleanup errors.
    }
    const box = draftToManualBox(drag)
    dragRef.current = null
    dragRectRef.current = null
    hideDraftOverlay()
    if (box) onAddManualBox(box)
  }

  function handlePointerCancel() {
    dragRef.current = null
    dragRectRef.current = null
    hideDraftOverlay()
  }

  return (
    <div className="image-preview-wrap">
      <div className="image-preview-bar">
        <span className="image-preview-hint">{copy.outputCard.imagePaintHint}</span>
        {manualBoxes.length > 0 ? (
          <span className="try-actions">
            <button type="button" className="clear" onClick={onUndoManualBox}>
              {copy.outputCard.imageUndoBox}
            </button>
            <button type="button" className="clear" onClick={onClearManualBoxes}>
              {copy.outputCard.imageClearBoxes}
            </button>
          </span>
        ) : null}
      </div>
      <div className="image-preview-stage">
        <canvas
          ref={canvasRef}
          className="image-preview-canvas"
          aria-label={copy.outputCard.imagePreviewAria}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerCancel}
        />
        <div ref={draftElRef} className="image-preview-draft" aria-hidden="true" hidden />
      </div>
    </div>
  )
})

import type { ImageRedactionBoxInfo, ManualRedactionBox } from "@maskera/files"
import { type PointerEvent, useEffect, useRef, useState } from "react"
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

/**
 * Interactive local canvas preview for redacted screenshots and images.
 * Draws automatic OCR+NER boxes and lets the user drag extra paint-over boxes
 * (e.g. faces, profile photos, QR codes, or missed tiny text) before export.
 */
export function ImageRedactionPreview({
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
  const [decodedImage, setDecodedImage] = useState<ImageBitmap | HTMLImageElement | null>(null)
  const [draft, setDraft] = useState<DragDraft | null>(null)

  useEffect(() => {
    let cancelled = false
    let currentBitmap: ImageBitmap | null = null
    const copyBytes = new Uint8Array(imageBytes.byteLength)
    copyBytes.set(imageBytes)
    const blob = new Blob([copyBytes], { type: mimeType })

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
    const img = new Image()
    img.onload = () => {
      URL.revokeObjectURL(url)
      if (cancelled) return
      setDecodedImage(img)
    }
    img.onerror = () => {
      URL.revokeObjectURL(url)
    }
    img.src = url

    return () => {
      cancelled = true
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
      isDraft = false,
    ) => {
      const px = box.x * width
      const py = box.y * height
      const pw = Math.max(2, box.width * width)
      const ph = Math.max(2, box.height * height)
      ctx.save()
      ctx.fillStyle = isDraft ? "rgba(17, 17, 17, 0.72)" : "#111111"
      ctx.fillRect(px, py, pw, ph)
      if (isDraft) {
        ctx.strokeStyle = "#ffffff"
        ctx.lineWidth = Math.max(1.5, Math.min(3, width / 400))
        ctx.strokeRect(px, py, pw, ph)
      } else if (replacement && ph >= 10 && pw >= 20) {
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
    if (draft) {
      const box = draftToManualBox(draft)
      if (box) drawBox(box, "[MANUELL]", true)
    }
  }, [decodedImage, autoBoxes, manualBoxes, draft])

  function pointerToNormalized(event: PointerEvent<HTMLCanvasElement>): { x: number; y: number } {
    const rect = event.currentTarget.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return { x: 0, y: 0 }
    return {
      x: Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)),
      y: Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height)),
    }
  }

  function handlePointerDown(event: PointerEvent<HTMLCanvasElement>) {
    if (event.button !== 0) return
    try {
      event.currentTarget.setPointerCapture?.(event.pointerId)
    } catch {
      // Synthetic pointer events without an active pointer ID may throw.
    }
    const pt = pointerToNormalized(event)
    setDraft({ startX: pt.x, startY: pt.y, curX: pt.x, curY: pt.y })
  }

  function handlePointerMove(event: PointerEvent<HTMLCanvasElement>) {
    if (!draft) return
    const pt = pointerToNormalized(event)
    setDraft((prev) => (prev ? { ...prev, curX: pt.x, curY: pt.y } : null))
  }

  function handlePointerUp(event: PointerEvent<HTMLCanvasElement>) {
    if (!draft) return
    try {
      if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
        event.currentTarget.releasePointerCapture?.(event.pointerId)
      }
    } catch {
      // Ignore synthetic pointer capture cleanup errors.
    }
    const box = draftToManualBox(draft)
    setDraft(null)
    if (box) onAddManualBox(box)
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
      <canvas
        ref={canvasRef}
        className="image-preview-canvas"
        aria-label={copy.outputCard.imagePreviewAria}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={() => setDraft(null)}
      />
    </div>
  )
}

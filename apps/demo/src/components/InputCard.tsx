import type { Redaction } from "@maskera/core"
import { type ClipboardEvent, type DragEvent, useRef, useState } from "react"
import copy, { fill } from "../i18n"
import { HighlightedText } from "../segments"
import { OverlayEditor } from "./OverlayEditor"
import { TryStep } from "./TryStep"

export interface AttachedFileInfo {
  name: string
  format: "text" | "pdf" | "docx" | "xlsx" | "image"
  totalPages?: number
  scannedPages: number[]
  ocrApplied?: boolean
}

const ACCEPTED_FILE_TYPES =
  ".pdf,.docx,.xlsx,.txt,.md,.csv,.json,.png,.jpg,.jpeg,.webp,.gif,.bmp,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/plain,text/markdown,text/csv,application/json,image/png,image/jpeg,image/webp,image/gif,image/bmp"

/** Step 1 of the home demo: the visitor's own text or local file, with hits highlighted. */
export function InputCard({
  tagline,
  text,
  redactions,
  onChange,
  attachedFile,
  fileLoading,
  fileError,
  onSelectFile,
  onClearFile,
}: {
  tagline: string
  text: string
  redactions: Redaction[]
  onChange: (v: string) => void
  attachedFile?: AttachedFileInfo | null
  fileLoading?: boolean
  fileError?: string | null
  onSelectFile?: (file: File) => void
  onClearFile?: () => void
}) {
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const [dragging, setDragging] = useState(false)

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    if (!onSelectFile) return
    event.preventDefault()
    setDragging(false)
    const file = event.dataTransfer.files?.[0]
    if (file) onSelectFile(file)
  }

  function handleDragOver(event: DragEvent<HTMLDivElement>) {
    if (!onSelectFile) return
    if (event.dataTransfer.types.includes("Files")) {
      event.preventDefault()
      if (!dragging) setDragging(true)
    }
  }

  function handleDragLeave() {
    if (dragging) setDragging(false)
  }

  function handlePaste(event: ClipboardEvent<HTMLElement>) {
    if (!onSelectFile) return
    const files = event.clipboardData?.files
    const direct = files && files.length > 0 ? files[0] : null
    if (direct) {
      event.preventDefault()
      onSelectFile(direct)
      return
    }
    const items = event.clipboardData?.items
    if (!items) return
    for (let i = 0; i < items.length; i++) {
      const item = items[i]
      if (item && item.kind === "file") {
        const pasted = item.getAsFile()
        if (pasted) {
          event.preventDefault()
          onSelectFile(pasted)
          return
        }
      }
    }
  }

  const pageSummary =
    attachedFile?.totalPages !== undefined
      ? attachedFile.totalPages === 1
        ? copy.inputCard.filePagesSingular
        : fill(copy.inputCard.filePagesPlural, { count: String(attachedFile.totalPages) })
      : null

  return (
    <TryStep
      n={1}
      label={copy.inputCard.title}
      action={
        <span className="try-actions">
          {onSelectFile ? (
            <>
              <input
                ref={fileInputRef}
                type="file"
                accept={ACCEPTED_FILE_TYPES}
                aria-label={copy.inputCard.uploadFileAria}
                hidden
                onChange={(event) => {
                  const file = event.target.files?.[0]
                  if (file) onSelectFile(file)
                  event.target.value = ""
                }}
              />
              <button
                type="button"
                className="clear"
                disabled={fileLoading}
                onClick={() => fileInputRef.current?.click()}
              >
                {fileLoading ? copy.inputCard.fileLoading : copy.inputCard.uploadFile}
              </button>
            </>
          ) : null}
          {text ? (
            <button type="button" className="clear" onClick={() => onChange("")}>
              {copy.inputCard.clear}
            </button>
          ) : null}
        </span>
      }
    >
      <section
        aria-label={copy.inputCard.title}
        className={`input-drop-zone${dragging ? " dragging" : ""}`}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        onPaste={handlePaste}
      >
        {attachedFile ? (
          <div className="file-banner">
            <span className="file-banner-meta">
              <span className="file-banner-name">{attachedFile.name}</span>
              <span className="file-banner-detail">
                {attachedFile.format === "image" ? "BILD (OCR)" : attachedFile.format.toUpperCase()}
                {attachedFile.format === "pdf" && attachedFile.ocrApplied ? " · OCR" : ""}
                {pageSummary ? ` · ${pageSummary}` : ""}
              </span>
            </span>
            {onClearFile ? (
              <button type="button" className="clear" onClick={onClearFile}>
                {copy.inputCard.removeFile}
              </button>
            ) : null}
          </div>
        ) : null}

        {attachedFile && attachedFile.scannedPages.length > 0 ? (
          <p className="checksum-note file-warning" role="status">
            {fill(copy.inputCard.scannedWarning, {
              pages: attachedFile.scannedPages.join(", "),
            })}
          </p>
        ) : null}

        {fileError ? (
          <p className="checksum-note file-warning" role="alert">
            {fileError}
          </p>
        ) : null}

        <OverlayEditor
          value={text}
          onChange={onChange}
          name="source-text"
          ariaLabel={copy.inputCard.title}
          placeholder={`${copy.inputCard.placeholder}${tagline ? `\n\n${copy.inputCard.examplePrefix} ${tagline}` : ""}`}
          highlight={<HighlightedText text={text} redactions={redactions} />}
        />
      </section>
    </TryStep>
  )
}

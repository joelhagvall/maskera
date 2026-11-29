import { type RedactResult, redact } from "@maskera/core"
import { configurePdfWorker, extractFileText, type FileFormat, redactFile } from "@maskera/files"
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url"
import { demoDetectors } from "./detectors"

configurePdfWorker(pdfWorkerUrl)

export interface LoadedDemoFile {
  name: string
  bytes: Uint8Array
  format: FileFormat
  mimeType: string
  text: string
  totalPages?: number
  scannedPages: number[]
  warnings: string[]
}

export interface RedactedDownload {
  blob: Blob
  fileName: string
  verified: boolean
  totalRedactions: number
}

export function buildMaskedFileName(originalName: string, format: FileFormat): string {
  const dot = originalName.lastIndexOf(".")
  if (dot > 0) {
    return `${originalName.slice(0, dot)}.masked${originalName.slice(dot)}`
  }
  const fallbackExt = format === "text" ? ".txt" : `.${format}`
  return `${originalName}.masked${fallbackExt}`
}

export async function loadBrowserFile(file: File): Promise<LoadedDemoFile> {
  const bytes = new Uint8Array(await file.arrayBuffer())
  const extracted = await extractFileText(bytes, {
    fileName: file.name,
    mimeType: file.type,
    pdfWorkerSrc: pdfWorkerUrl,
  })
  return {
    name: file.name,
    bytes,
    format: extracted.format,
    mimeType: extracted.mimeType,
    text: extracted.text,
    totalPages: extracted.totalPages,
    scannedPages: extracted.scannedPages,
    warnings: extracted.warnings,
  }
}

export async function buildRedactedBrowserFile(
  loaded: LoadedDemoFile,
  precomputedResult: RedactResult | null,
): Promise<RedactedDownload> {
  const res = await redactFile(
    loaded.bytes,
    async (docText) => {
      if (precomputedResult && docText === loaded.text) {
        return precomputedResult
      }
      return redact(docText, { detectors: demoDetectors })
    },
    {
      fileName: loaded.name,
      mimeType: loaded.mimeType,
      pdfWorkerSrc: pdfWorkerUrl,
      verify: true,
    },
  )

  if (!res.verified) {
    throw new Error("Verification failed: residual PII remained in the output file.")
  }

  const copy = new Uint8Array(res.bytes.byteLength)
  copy.set(res.bytes)
  return {
    blob: new Blob([copy], { type: res.mimeType }),
    fileName: buildMaskedFileName(loaded.name, res.format),
    verified: res.verified,
    totalRedactions: res.totalRedactions,
  }
}

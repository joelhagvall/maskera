import { createTesseractOcrProvider, type OcrProvider } from "@maskera/files"

let sharedProvider: OcrProvider | null = null

/**
 * Lazily creates and reuses a single local Tesseract OCR worker (`swe+eng`)
 * across MCP file tools, CLI commands, and proxy multimodal image redaction.
 */
export function getSharedOcrProvider(): OcrProvider {
  if (!sharedProvider) {
    sharedProvider = createTesseractOcrProvider({ lang: "swe+eng" })
  }
  return sharedProvider
}

export async function terminateSharedOcrProvider(): Promise<void> {
  const current = sharedProvider
  sharedProvider = null
  if (current) {
    await current.terminate?.()
  }
}

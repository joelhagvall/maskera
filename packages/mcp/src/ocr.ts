import type { OcrProvider } from "@maskera/files"

let sharedProvider: OcrProvider | null = null
let sharedProviderPromise: Promise<OcrProvider> | null = null

async function resolveSharedOcrProvider(): Promise<OcrProvider> {
  if (sharedProvider) return sharedProvider
  if (!sharedProviderPromise) {
    sharedProviderPromise = import("@maskera/files").then(({ createTesseractOcrProvider }) => {
      sharedProvider = createTesseractOcrProvider({ lang: "swe+eng" })
      return sharedProvider
    })
  }
  return sharedProviderPromise
}

/**
 * Lazily loads `@maskera/files` and returns the real shared Tesseract OCR
 * provider (`swe+eng`), preserving its internal fast-path capabilities.
 */
export function getSharedOcrProviderAsync(): Promise<OcrProvider> {
  return resolveSharedOcrProvider()
}

/**
 * Synchronous lazy wrapper around the shared Tesseract OCR worker (`swe+eng`)
 * that defers importing `@maskera/files` until OCR is actually invoked.
 */
export function getSharedOcrProvider(): OcrProvider {
  return {
    async recognize(imagePngBytes, info) {
      const provider = await resolveSharedOcrProvider()
      return provider.recognize(imagePngBytes, info)
    },
    async terminate() {
      await terminateSharedOcrProvider()
    },
  }
}

export async function terminateSharedOcrProvider(): Promise<void> {
  const current = sharedProvider
  sharedProvider = null
  sharedProviderPromise = null
  if (current) {
    await current.terminate?.()
  }
}

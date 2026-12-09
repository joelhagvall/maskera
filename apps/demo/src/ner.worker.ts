import type { Redaction } from "@maskera/core"
import { createNerRecognizer, redactWithNer } from "maskera"
import { ruleDetectors } from "./detectors"
import { createVerifiedFetch, loadVerifiedModelFiles } from "./model-integrity"
import modelMeta from "./model-meta.json"

/** Messages from the worker to the main thread. */
export type NerWorkerMsg =
  | { type: "progress"; progress: number }
  | { type: "ready" }
  | { type: "error" }
  | {
      type: "result"
      id: number
      ok: true
      text: string
      map: Record<string, string>
      redactions: Redaction[]
    }
  | { type: "result"; id: number; ok: false }

// Everything heavy lives here: the Transformers.js import, the WASM runtime
// and the model itself. The main thread only ever sees plain result objects.

const recognizerPromise = (async () => {
  // Self-host the ONNX WASM runtime (copied to /ort/ by scripts/fetch-model.mjs)
  // instead of Transformers.js's default jsDelivr CDN, so the demo makes zero
  // external requests. Same module instance as maskera uses, so the
  // setting applies before the recognizer initializes.
  const transformers = await import("@huggingface/transformers")
  const onnxWasm = transformers.env.backends.onnx?.wasm
  // Let ONNX Runtime select the compatible variant for the current browser.
  // Forcing the smaller plain build saves bytes, but can fail in production
  // environments where the runtime expects its Asyncify/WebNN build.
  if (onnxWasm) onnxWasm.wasmPaths = "/ort/"

  const baseFetch = globalThis.fetch.bind(globalThis)

  // Fetch and SHA-256 verify every model file BEFORE ONNX Runtime or the
  // tokenizer parses a single byte. Poisoned Cache Storage entries are evicted
  // and re-fetched; verified bytes are served directly from memory so there is
  // neither a second download nor a TOCTOU gap.
  const verifiedFiles = await loadVerifiedModelFiles({
    cacheName: transformers.env.cacheKey,
    fetchImpl: baseFetch,
    onOnnxLoaded: (loaded) => {
      postMessage({
        type: "progress",
        progress: Math.min(100, Math.floor((loaded / modelMeta.onnxBytes) * 100)),
      } satisfies NerWorkerMsg)
    },
  })

  const verifiedFetch = createVerifiedFetch({ baseFetch, verifiedFiles })
  // Intercept both Transformers.js model reads and onnxruntime-web's fetch of
  // R2-hosted /ort/*.wasm binaries so every R2 byte is hash-checked before use.
  transformers.env.fetch = verifiedFetch
  transformers.env.useBrowserCache = false
  globalThis.fetch = verifiedFetch

  // Version suffix in the path busts the browser's Cache Storage when a new
  // model ships: Transformers.js caches by URL and never revalidates, so
  // returning visitors would silently keep the old weights forever.
  const recognizer = createNerRecognizer({
    model: modelMeta.directory,
    localModelPath: "/models/",
    allowLocalModels: true,
    allowRemoteModels: false,
    dtype: "q4",
    device: "auto",
    nativeLocalProgress: true,
  })
  try {
    await recognizer.ready
  } finally {
    // Release the temporary 68 MB pre-verified buffer once ONNX Runtime holds
    // its own session copy.
    verifiedFiles.clear()
  }
  return recognizer
})()

recognizerPromise
  .then(() => postMessage({ type: "ready" } satisfies NerWorkerMsg))
  .catch((err) => {
    // A failed model load is an expected, handled state: the UI shows an
    // "AI-modellen kunde inte laddas" status off the message below. Keep the
    // raw stack for local debugging, but don't spew it to the production
    // console (no telemetry reads it, and it trips Lighthouse's console-error
    // audit when the audit's throttling cuts the 68 MB download short).
    if (import.meta.env.DEV) console.error(err)
    postMessage({ type: "error" } satisfies NerWorkerMsg)
  })

self.onmessage = async (e: MessageEvent<{ id: number; text: string }>) => {
  const { id, text } = e.data
  try {
    const recognizer = await recognizerPromise
    const result = await redactWithNer(text, { recognizer, detectors: ruleDetectors })
    postMessage({
      type: "result",
      id,
      ok: true,
      text: result.text,
      map: result.map,
      redactions: result.redactions,
    } satisfies NerWorkerMsg)
  } catch {
    postMessage({ type: "result", id, ok: false } satisfies NerWorkerMsg)
  }
}

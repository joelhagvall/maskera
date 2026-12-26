import type { Redaction } from "@maskera/core"
import { createNerRecognizer, redactWithNer } from "maskera"
import { ruleDetectors } from "./detectors"
import { createVerifiedFetch, loadVerifiedModelFiles } from "./model-integrity"
import modelMeta from "./model-meta.json"
import { createPartwiseAnalysis } from "./nerParts"
import { createInferenceQueue, type WorkerJobPriority } from "./nerWorkerQueue"

const TRANSFORMERS_CACHE_NAME = "transformers-cache"
const PROGRESS_THROTTLE_MS = 50
/** Analysis progress is reported this often, so a text answered sooner never shows a percentage. */
const JOB_PROGRESS_INTERVAL_MS = 1_000

/** Messages from the worker to the main thread. */
export type NerWorkerMsg =
  | { type: "progress"; progress: number }
  | { type: "ready" }
  | { type: "error" }
  | { type: "job-progress"; id: number; percent: number }
  | {
      type: "result"
      id: number
      ok: true
      text: string
      map: Record<string, string>
      redactions: Redaction[]
    }
  | { type: "result"; id: number; ok: false }

export type NerWorkerRequest =
  | { type?: undefined; id: number; text: string; priority?: WorkerJobPriority }
  | { type: "cancel"; id: number }

// Everything heavy lives here: the Transformers.js import, the WASM runtime
// and the model itself. The main thread only ever sees plain result objects.

const modelPromise = (async () => {
  const baseFetch = globalThis.fetch.bind(globalThis)
  let lastPct = -1
  let lastProgressAt = 0

  const onOnnxLoaded = (loaded: number) => {
    const pct = Math.min(100, Math.floor((loaded / modelMeta.onnxBytes) * 100))
    const now = performance.now()
    if (
      pct !== lastPct &&
      (pct === 100 || lastPct === -1 || now - lastProgressAt >= PROGRESS_THROTTLE_MS)
    ) {
      lastPct = pct
      lastProgressAt = now
      postMessage({ type: "progress", progress: pct } satisfies NerWorkerMsg)
    }
  }

  // Overlap loading the Transformers.js bundle with fetching and SHA-256
  // verifying the model files from Cache Storage or network, eliminating the
  // cold-start waterfall while keeping every byte hash-checked before use.
  const [transformers, verifiedFiles] = await Promise.all([
    import("@huggingface/transformers"),
    loadVerifiedModelFiles({
      cacheName: TRANSFORMERS_CACHE_NAME,
      fetchImpl: baseFetch,
      onOnnxLoaded,
    }),
  ])

  if (transformers.env.cacheKey !== TRANSFORMERS_CACHE_NAME) {
    throw new Error(
      `Unexpected Transformers.js cacheKey "${transformers.env.cacheKey}" (expected "${TRANSFORMERS_CACHE_NAME}")`,
    )
  }

  // Self-host the ONNX WASM runtime (copied to /ort/ by scripts/fetch-model.mjs)
  // instead of Transformers.js's default jsDelivr CDN, so the demo makes zero
  // external requests. Same module instance as maskera uses, so the
  // setting applies before the recognizer initializes.
  const onnxWasm = transformers.env.backends.onnx?.wasm
  // Let ONNX Runtime select the compatible variant for the current browser.
  // Forcing the smaller plain build saves bytes, but can fail in production
  // environments where the runtime expects its Asyncify/WebNN build.
  if (onnxWasm) onnxWasm.wasmPaths = "/ort/"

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
    // Every part of a long text must still be remembered when the last one is analyzed.
    maxCacheEntries: 131_072,
  })
  try {
    await recognizer.ready
  } finally {
    // Release the temporary 68 MB pre-verified buffer once ONNX Runtime holds
    // its own session copy.
    verifiedFiles.clear()
  }
  return { recognizer, analyzeParts: createPartwiseAnalysis(recognizer.detect) }
})()

modelPromise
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

/**
 * WASM inference continues in microtasks, so a message sent to the worker is only
 * delivered once the job hands control back to the event loop.
 */
const messageTurn = new MessageChannel()
function letMessagesIn(): Promise<void> {
  return new Promise((resolve) => {
    messageTurn.port1.onmessage = () => resolve()
    messageTurn.port2.postMessage(null)
  })
}

const inferenceQueue = createInferenceQueue({
  async run(job, signal) {
    try {
      const { recognizer, analyzeParts } = await modelPromise
      let reportedAt = performance.now()
      await analyzeParts(job.text, async (analyzedChars) => {
        const now = performance.now()
        if (now - reportedAt >= JOB_PROGRESS_INTERVAL_MS) {
          reportedAt = now
          const percent = Math.floor((analyzedChars / job.text.length) * 100)
          postMessage({ type: "job-progress", id: job.id, percent } satisfies NerWorkerMsg)
        }
        await letMessagesIn()
        signal.throwIfAborted()
      })
      const result = await redactWithNer(job.text, { recognizer, detectors: ruleDetectors })
      postMessage({
        type: "result",
        id: job.id,
        ok: true,
        text: result.text,
        map: result.map,
        redactions: result.redactions,
      } satisfies NerWorkerMsg)
    } catch {
      postMessage({ type: "result", id: job.id, ok: false } satisfies NerWorkerMsg)
    }
  },
  onDropped(stale) {
    postMessage({ type: "result", id: stale.id, ok: false } satisfies NerWorkerMsg)
  },
})

self.onmessage = (e: MessageEvent<NerWorkerRequest>) => {
  if (e.data.type === "cancel") {
    inferenceQueue.cancel(e.data.id)
    return
  }
  const { id, text } = e.data
  const priority: WorkerJobPriority = e.data.priority ?? (id < 0 ? "rpc" : "user")
  inferenceQueue.enqueue({ id, text, priority })
}

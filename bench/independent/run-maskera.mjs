#!/usr/bin/env node
/**
 * Run Maskera (rules + the published NER model, CPU) over independent corpora
 * in the shared format and write its detections for score.mjs.
 *
 * Input: one or more corpus files from build_corpora.py, JSONL with
 *   {"id": string, "text": string, "gold": [{start, end, type}]}
 * Output: <out-dir>/maskera/<corpus>.jsonl with
 *   {"id": string, "preds": [{start, end, label}]}
 *
 * Build packages/core and packages/ner first, then from the repo root:
 *   node bench/independent/run-maskera.mjs tmp/indep/corpora/*.jsonl
 */

import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import os from "node:os"
import { basename, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { createNerRecognizer, redactWithNer } from "../../packages/ner/dist/index.js"

const LATENCY_SEED = "seed42"
const LATENCY_PER_CORPUS = 100
const LATENCY_CORPORA = ["ai4privacy-sv", "multiconer-sv", "sic2-sv", "suc3-test-cased"]

const repoRoot = fileURLToPath(new URL("../../", import.meta.url))
const args = process.argv.slice(2)
const outFlag = args.indexOf("--out-dir")
const outDir = resolve(repoRoot, outFlag >= 0 ? args[outFlag + 1] : "tmp/indep/preds")
const files = args.filter((arg, index) => !arg.startsWith("--") && args[index - 1] !== "--out-dir")
if (files.length === 0) throw new Error("pass at least one corpus .jsonl file")

const modelMeta = JSON.parse(
  readFileSync(resolve(repoRoot, "apps/demo/src/model-meta.json"), "utf8"),
)
const model = process.env.MASKERA_MODEL ?? modelMeta.directory
const modelPath = resolve(repoRoot, process.env.MASKERA_MODEL_PATH ?? "apps/demo/public/models")
const dtype = process.env.MASKERA_DTYPE ?? "q4"
if (!existsSync(resolve(modelPath, model, "config.json"))) {
  throw new Error(`Model ${model} is absent below ${modelPath}`)
}

const recognizer = createNerRecognizer({
  model,
  localModelPath: modelPath,
  allowLocalModels: true,
  allowRemoteModels: false,
  device: "cpu",
  dtype,
})
await recognizer.ready

mkdirSync(resolve(outDir, "maskera"), { recursive: true })

// Measure single-process sequential CPU latency on the exact same 400-text
// deterministic sample used by run_presidio_configs.py (seed42).
const byStem = new Map(files.map((file) => [basename(file, ".jsonl"), resolve(repoRoot, file)]))
const sampleTexts = []
for (const stem of LATENCY_CORPORA) {
  const path = byStem.get(stem)
  if (!path) continue
  const rows = readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
  rows.sort((a, b) => {
    const ha = createHash("sha256").update(`${LATENCY_SEED}:${a.id}`).digest("hex")
    const hb = createHash("sha256").update(`${LATENCY_SEED}:${b.id}`).digest("hex")
    return ha < hb ? -1 : ha > hb ? 1 : 0
  })
  for (const row of rows.slice(0, LATENCY_PER_CORPUS)) sampleTexts.push(row.text)
}
for (const text of sampleTexts.slice(0, 10)) {
  await redactWithNer(text, { recognizer })
}
const timesMs = []
for (const text of sampleTexts) {
  const t0 = performance.now()
  await redactWithNer(text, { recognizer })
  timesMs.push(performance.now() - t0)
}
timesMs.sort((a, b) => a - b)
const totalMs = timesMs.reduce((a, b) => a + b, 0)
const nLat = timesMs.length
const medianMs =
  nLat === 0
    ? null
    : nLat % 2 === 1
      ? timesMs[(nLat - 1) / 2]
      : (timesMs[nLat / 2 - 1] + timesMs[nLat / 2]) / 2
const latency = {
  sampleTexts: nLat,
  sampleSeed: LATENCY_SEED,
  meanMs: nLat ? Math.round((totalMs / nLat) * 100) / 100 : null,
  medianMs: medianMs != null ? Math.round(medianMs * 100) / 100 : null,
  p95Ms: nLat ? Math.round(timesMs[Math.min(nLat - 1, Math.floor(nLat * 0.95))] * 100) / 100 : null,
  textsPerSec: totalMs > 0 ? Math.round((nLat / (totalMs / 1000)) * 10) / 10 : null,
}
console.log(
  `maskera latency (${nLat} texts, CPU): mean=${latency.meanMs}ms median=${latency.medianMs}ms p95=${latency.p95Ms}ms`,
)

const corpusTimings = {}
for (const file of files) {
  const rows = readFileSync(resolve(repoRoot, file), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
  const startedAt = performance.now()
  const out = []
  for (const row of rows) {
    const { redactions } = await redactWithNer(row.text, { recognizer })
    out.push({
      id: row.id,
      preds: redactions.map((r) => ({ start: r.start, end: r.end, label: r.label })),
    })
  }
  const name = basename(file, ".jsonl")
  writeFileSync(
    resolve(outDir, "maskera", `${name}.jsonl`),
    `${out.map((r) => JSON.stringify(r)).join("\n")}\n`,
  )
  const seconds = (performance.now() - startedAt) / 1000
  corpusTimings[name] = { texts: rows.length, wallSec: Math.round(seconds * 100) / 100, workers: 1 }
  console.log(`maskera ${name}: ${rows.length} texts in ${seconds.toFixed(1)} s`)
}

const meta = {
  system: "maskera",
  modelSize: {
    bytes: modelMeta.onnxBytes,
    sizeMb: Math.round((modelMeta.onnxBytes / 1e6) * 10) / 10,
    components: { [model]: modelMeta.onnxBytes },
  },
  latency,
  hardware: {
    cpu: os.cpus()[0]?.model ?? os.arch(),
    cpuCores: os.cpus().length,
    ramGb: Math.round(os.totalmem() / 1024 ** 3),
    os: `${os.platform()} ${os.release()} (${os.arch()})`,
    device: "cpu",
    node: process.version,
  },
  corpusTimings,
}
writeFileSync(resolve(outDir, "maskera", "meta.json"), `${JSON.stringify(meta, null, 2)}\n`)

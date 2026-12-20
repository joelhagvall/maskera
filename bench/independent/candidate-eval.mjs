#!/usr/bin/env node
/**
 * Candidate evaluation runner & scorer for autonomous NER research loops.
 *
 * Keeps published v28 attestation scripts (`run-maskera.mjs`, `score.mjs`) untouched
 * while upgrading candidate runs (`run_candidate.sh`, `run_final_blind.sh`) with:
 *   - Fail-closed blind/sealed corpus lock on BOTH `--run` and `--score`.
 *   - Explicit required `--out-dir` on `--run` (refuses overwriting `tmp/indep/preds`).
 *   - Real candidate ONNX byte size + SHA-256 (never copies demo model-meta.json).
 *   - Race-free per-worker `--meta-out` + validated `--merge-meta` (verifies identical
 *     model/dtype/onnxSha256 and preserves per-corpus latency).
 *   - Explicit `metricVersion` tag (`2026-12-non-suc-v2`) to prevent silent denominator mixing.
 *   - Full non-whitespace span coverage (`fullMasked`, `fullMaskedRecallPct`, `partialMasked`,
 *     `missed`, `docLeakPct`) with UTF-16 span-bound validation.
 *   - Occurrence-aligned duplicate-ID handling & strict `completeness` report.
 *
 * Usage:
 *   node bench/independent/candidate-eval.mjs --run --out-dir <dir> --meta-out <file> <corpus.jsonl...>
 *   node bench/independent/candidate-eval.mjs --merge-meta <dir>
 *   node bench/independent/candidate-eval.mjs --score [--corpora dir] [--preds dir] [--out file.json]
 */

import { createHash } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import { basename, dirname, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { assertNotLockedBlindCorpus } from "./blind-lock.mjs"
import {
  ALSO_ACCEPTS,
  DATASET_LICENSES,
  ENTITY_BREAKDOWN,
  mergeAdjacent,
  OVER_MASKING_CORPORA,
  prf,
  SUMMARY,
  summarizeSuc3,
  TYPE_OF,
  typeOf,
} from "./score.mjs"

export const METRIC_VERSION = "2026-12-non-suc-v2"
export const REQUIRED_HEADLINE_CORPORA = ["ai4privacy-sv", "multiconer-sv", "sic2-sv"]

const LATENCY_SEED = "seed42"
const LATENCY_PER_CORPUS = 100
const LATENCY_CORPORA = ["ai4privacy-sv", "multiconer-sv", "sic2-sv", "suc3-test-cased"]

const repoRoot = fileURLToPath(new URL("../../", import.meta.url))
const PROTECTED_BASELINE_PREDS = resolve(repoRoot, "tmp/indep/preds")

const DTYPE_ONNX_FILENAMES = {
  q4: ["model_q4.onnx", "model_quantized.onnx", "model.onnx"],
  q8: ["model_quantized.onnx", "model_int8.onnx", "model.onnx"],
  fp32: ["model.onnx"],
}

const overlaps = (a, b) => Math.max(a.start, b.start) < Math.min(a.end, b.end)
const baseType = (type) => type.replace(/\*$/, "")
function isWsCharCode(c) {
  return (
    c === 32 || (c >= 9 && c <= 13) || c === 160 || c === 0xfeff || (c >= 0x2000 && c <= 0x200a)
  )
}

/**
 * Inspect the actual candidate ONNX artifact on disk so candidate evals never
 * misreport the demo model's byte size from apps/demo/src/model-meta.json.
 */
export function resolveCandidateModelSize(modelPath, model, dtype = "q4", fallbackMeta = null) {
  const candidates = DTYPE_ONNX_FILENAMES[dtype] ?? [
    `model_${dtype}.onnx`,
    "model_q4.onnx",
    "model_quantized.onnx",
    "model.onnx",
  ]
  for (const filename of candidates) {
    const onnxFile = resolve(modelPath, model, "onnx", filename)
    if (existsSync(onnxFile)) {
      const bytes = statSync(onnxFile).size
      const sha256 = createHash("sha256").update(readFileSync(onnxFile)).digest("hex")
      return {
        bytes,
        sizeMb: Math.round((bytes / 1e6) * 10) / 10,
        onnxFile: filename,
        onnxSha256: sha256,
        components: { [model]: bytes },
      }
    }
  }
  if (
    fallbackMeta &&
    fallbackMeta.directory === model &&
    typeof fallbackMeta.onnxBytes === "number"
  ) {
    return {
      bytes: fallbackMeta.onnxBytes,
      sizeMb: Math.round((fallbackMeta.onnxBytes / 1e6) * 10) / 10,
      onnxFile: null,
      onnxSha256: null,
      components: { [model]: fallbackMeta.onnxBytes },
    }
  }
  throw new Error(
    `Could not locate ONNX weights for model '${model}' (dtype=${dtype}) under ${resolve(modelPath, model, "onnx")}`,
  )
}

/**
 * Deterministically merge per-worker `meta-*.json` files produced by parallel runs
 * into one `meta.json`. Verifies identical model/dtype/onnxSha256 across all workers
 * and preserves per-corpus latency statistics before removing fragments.
 */
export function mergeMetaFiles(
  metaDir,
  outPath = resolve(metaDir, "meta.json"),
  { expectedCorpora = null } = {},
) {
  const partFiles = readdirSync(metaDir)
    .filter((name) => /^meta-.+\.json$/.test(name))
    .sort()
  if (partFiles.length === 0) {
    throw new Error(`No per-worker meta-*.json files found in ${metaDir}`)
  }
  const parts = partFiles.map((f) => ({
    file: f,
    data: JSON.parse(readFileSync(resolve(metaDir, f), "utf8")),
  }))
  const base = parts[0].data
  const mergedTimings = {}
  const latencyByCorpus = {}
  let totalSampleTexts = 0
  let weightedMeanSum = 0

  for (const { file, data } of parts) {
    if (data.model !== base.model) {
      throw new Error(
        `Refusing to merge mixed-model worker meta (${file}: '${data.model}' !== '${base.model}')`,
      )
    }
    if ((data.dtype ?? null) !== (base.dtype ?? null)) {
      throw new Error(
        `Refusing to merge mixed-dtype worker meta (${file}: '${data.dtype}' !== '${base.dtype}')`,
      )
    }
    const baseSha = base.modelSize?.onnxSha256 ?? null
    const partSha = data.modelSize?.onnxSha256 ?? null
    if (partSha !== baseSha) {
      throw new Error(
        `Refusing to merge worker meta with mismatched ONNX SHA-256 (${file}: '${partSha}' !== '${baseSha}')`,
      )
    }
    const corpusNames = Object.keys(data.corpusTimings ?? {})
    for (const [k, v] of Object.entries(data.corpusTimings ?? {})) {
      if (Object.hasOwn(mergedTimings, k)) {
        throw new Error(`Duplicate corpus '${k}' across worker meta fragments (${file})`)
      }
      mergedTimings[k] = v
    }
    if (data.latency && (data.latency.sampleTexts ?? 0) > 0) {
      const label = corpusNames.length === 1 ? corpusNames[0] : file
      latencyByCorpus[label] = data.latency
      totalSampleTexts += data.latency.sampleTexts
      if (typeof data.latency.meanMs === "number") {
        weightedMeanSum += data.latency.meanMs * data.latency.sampleTexts
      }
    }
  }

  if (Array.isArray(expectedCorpora) && expectedCorpora.length > 0) {
    const missing = expectedCorpora.filter((c) => !Object.hasOwn(mergedTimings, c))
    if (missing.length > 0) {
      throw new Error(`Missing expected corpora in merged worker meta: ${missing.join(", ")}`)
    }
  }

  const latencyEntries = Object.values(latencyByCorpus)
  const aggregatedLatency =
    totalSampleTexts > 0
      ? {
          sampleTexts: totalSampleTexts,
          sampleSeed: base.latency?.sampleSeed ?? LATENCY_SEED,
          meanMs: Math.round((weightedMeanSum / totalSampleTexts) * 100) / 100,
          maxP95Ms: Math.max(
            ...latencyEntries.map((l) => (typeof l.p95Ms === "number" ? l.p95Ms : 0)),
          ),
          byCorpus: Object.fromEntries(
            Object.entries(latencyByCorpus).sort(([a], [b]) => a.localeCompare(b)),
          ),
        }
      : (base.latency ?? null)

  const merged = {
    ...base,
    latency: aggregatedLatency,
    corpusTimings: Object.fromEntries(
      Object.entries(mergedTimings).sort(([a], [b]) => a.localeCompare(b)),
    ),
    mergedWorkers: partFiles.length,
  }
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, `${JSON.stringify(merged, null, 2)}\n`)
  for (const { file } of parts) {
    unlinkSync(resolve(metaDir, file))
  }
  return merged
}

export function isValidSpan(text, span) {
  return (
    Boolean(span) &&
    Number.isInteger(span.start) &&
    Number.isInteger(span.end) &&
    span.start >= 0 &&
    span.end > span.start &&
    span.end <= text.length
  )
}

export function assertValidSpan(text, span, kind = "span") {
  if (!isValidSpan(text, span)) {
    throw new Error(
      `Invalid UTF-16 ${kind} bounds [${span?.start}, ${span?.end}] for text of length ${text.length}`,
    )
  }
}

/**
 * True when every non-whitespace UTF-16 code unit in `text.slice(gold.start, gold.end)`
 * is covered by the union of valid in-bounds `preds`. Validates gold span bounds strictly
 * and rejects out-of-bounds prediction spans instead of clamping them.
 */
export function isFullyCovered(text, gold, preds) {
  assertValidSpan(text, gold, "gold")
  const start = gold.start
  const end = gold.end
  const clipped = []
  for (const p of preds) {
    if (!isValidSpan(text, p)) continue
    const s = Math.max(start, p.start)
    const e = Math.min(end, p.end)
    if (e > s) clipped.push([s, e])
  }
  if (clipped.length === 0) return false
  clipped.sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const merged = [clipped[0]]
  for (let i = 1; i < clipped.length; i++) {
    const prev = merged[merged.length - 1]
    if (clipped[i][0] <= prev[1]) {
      prev[1] = Math.max(prev[1], clipped[i][1])
    } else {
      merged.push(clipped[i])
    }
  }
  let mIdx = 0
  let sawNonWs = false
  for (let i = start; i < end; i++) {
    const code = text.charCodeAt(i)
    if (
      code < 128
        ? code === 32 || (code >= 9 && code <= 13)
        : isWsCharCode(code) || /\s/.test(text[i])
    ) {
      continue
    }
    sawNonWs = true
    while (mIdx < merged.length && merged[mIdx][1] <= i) mIdx++
    if (mIdx >= merged.length || merged[mIdx][0] > i) return false
  }
  return sawNonWs
}

/**
 * Align corpus rows with prediction rows without silently overwriting duplicate IDs.
 * Duplicate IDs are matched deterministically by (id, occurrenceIndex).
 * Validates non-empty row lists and well-formed `preds` arrays.
 */
export function alignPredictions(rows, predRows) {
  const predBuckets = new Map()
  const duplicatePredIds = new Set()
  let malformedPredRows = 0

  for (const r of predRows) {
    if (!r || typeof r !== "object" || typeof r.id !== "string" || !Array.isArray(r.preds)) {
      malformedPredRows += 1
      continue
    }
    const list = predBuckets.get(r.id)
    if (list) {
      duplicatePredIds.add(r.id)
      list.push(r.preds)
    } else {
      predBuckets.set(r.id, [r.preds])
    }
  }

  const rowCounts = new Map()
  const duplicateRowIds = new Set()
  const aligned = new Array(rows.length)
  let missingPredRows = 0
  let invalidPredSpans = 0
  for (let i = 0; i < rows.length; i++) {
    const id = rows[i].id
    const text = typeof rows[i].text === "string" ? rows[i].text : ""
    const occ = rowCounts.get(id) ?? 0
    if (occ > 0) duplicateRowIds.add(id)
    rowCounts.set(id, occ + 1)
    const bucket = predBuckets.get(id)
    if (bucket && occ < bucket.length) {
      const validPreds = []
      for (const p of bucket[occ]) {
        if (isValidSpan(text, p)) validPreds.push(p)
        else invalidPredSpans += 1
      }
      aligned[i] = validPreds
    } else {
      aligned[i] = []
      missingPredRows += 1
    }
  }

  let extraPredRows = 0
  for (const [id, bucket] of predBuckets.entries()) {
    const used = rowCounts.get(id) ?? 0
    if (bucket.length > used) extraPredRows += bucket.length - used
  }

  const complete =
    rows.length > 0 &&
    malformedPredRows === 0 &&
    invalidPredSpans === 0 &&
    missingPredRows === 0 &&
    extraPredRows === 0

  return {
    aligned,
    completeness: {
      complete,
      rowCount: rows.length,
      predCount: predRows.length,
      malformedPredRows,
      invalidPredSpans,
      missingPredRows,
      extraPredRows,
      duplicateRowIds: duplicateRowIds.size,
      duplicatePredIds: duplicatePredIds.size,
    },
  }
}

export function scoreCandidateCorpus(system, rows, alignedPreds, { countCleanFp = true } = {}) {
  const types = [...new Set(rows.flatMap((row) => row.gold.map((g) => g.type)))].sort()
  const typed = Object.fromEntries(
    types.map((t) => [t, { tp: 0, fp: 0, fn: 0, masked: 0, fullMasked: 0, total: 0 }]),
  )
  let cleanTotal = 0
  let cleanAny = 0
  let cleanSpans = 0
  let docsWithGold = 0
  let docsWithAnyLeak = 0
  const cleanByLabel = {}
  const isIndexedArray = Array.isArray(alignedPreds)

  const typeMeta = types.map((t) => {
    const base = baseType(t)
    return { t, base, accepts: new Set([base, ...(ALSO_ACCEPTS[base] ?? [])]) }
  })

  for (let rowIdx = 0; rowIdx < rows.length; rowIdx++) {
    const row = rows[rowIdx]
    const rawPreds = (
      isIndexedArray ? (alignedPreds[rowIdx] ?? []) : (alignedPreds.get(row.id) ?? [])
    ).filter((p) => isValidSpan(row.text, p))
    const preds = mergeAdjacent(system, row.text, rawPreds)
    if (row.gold.length === 0 && row.clean !== false) {
      cleanTotal += 1
      if (preds.length) {
        cleanAny += 1
        cleanSpans += preds.length
        for (const p of preds) {
          cleanByLabel[p.label] = (cleanByLabel[p.label] ?? 0) + 1
        }
      }
      if (countCleanFp && preds.length > 0) {
        const predBases = preds.map((p) => typeOf(system, p.label))
        for (const { t, base } of typeMeta) {
          let fp = 0
          for (let i = 0; i < predBases.length; i++) if (predBases[i] === base) fp += 1
          typed[t].fp += fp
        }
      }
      continue
    }
    if (row.gold.length === 0) continue
    docsWithGold += 1
    let docLeaked = false
    const predTypes = preds.map((p) => typeOf(system, p.label))
    for (const { t, base, accepts } of typeMeta) {
      const typedPreds = []
      const typedIsOwn = []
      let ownCount = 0
      for (let i = 0; i < preds.length; i++) {
        const pt = predTypes[i]
        const isOwn = pt === base
        if (isOwn) ownCount += 1
        if (accepts.has(pt)) {
          typedPreds.push(preds[i])
          typedIsOwn.push(isOwn)
        }
      }
      const matched = new Uint8Array(typedPreds.length)
      let matchedOwn = 0
      for (let gi = 0; gi < row.gold.length; gi++) {
        const g = row.gold[gi]
        if (g.type !== t) continue
        assertValidSpan(row.text, g, "gold")
        typed[t].total += 1
        const anyOverlap = preds.some((p) => overlaps(g, p))
        if (anyOverlap) typed[t].masked += 1
        const full = anyOverlap && isFullyCovered(row.text, g, preds)
        if (full) typed[t].fullMasked += 1
        else docLeaked = true
        let foundIdx = -1
        for (let pi = 0; pi < typedPreds.length; pi++) {
          if (!matched[pi] && overlaps(g, typedPreds[pi])) {
            foundIdx = pi
            break
          }
        }
        if (foundIdx >= 0) {
          typed[t].tp += 1
          matched[foundIdx] = 1
          if (typedIsOwn[foundIdx]) matchedOwn += 1
        } else {
          typed[t].fn += 1
        }
      }
      typed[t].fp += ownCount - matchedOwn
    }
    if (docLeaked) docsWithAnyLeak += 1
  }

  const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : null)
  return {
    texts: rows.length,
    docsWithGold,
    docsWithAnyLeak,
    docLeakPct: pct(docsWithAnyLeak, docsWithGold),
    byType: Object.fromEntries(
      types.map((t) => [
        t,
        {
          entities: typed[t].total,
          masked: typed[t].masked,
          fullMasked: typed[t].fullMasked,
          partialMasked: typed[t].masked - typed[t].fullMasked,
          missed: typed[t].total - typed[t].masked,
          ...prf(typed[t].tp, typed[t].fp, typed[t].fn),
          maskedRecallPct: pct(typed[t].masked, typed[t].total),
          fullMaskedRecallPct: pct(typed[t].fullMasked, typed[t].total),
        },
      ]),
    ),
    clean: cleanTotal
      ? {
          sentences: cleanTotal,
          withDetection: cleanAny,
          withDetectionPct: pct(cleanAny, cleanTotal),
          spans: cleanSpans,
          byLabel: Object.fromEntries(
            Object.entries(cleanByLabel).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])),
          ),
        }
      : null,
  }
}

function poolCandidateCell(results, system, corpora, types) {
  let masked = 0
  let fullMasked = 0
  let total = 0
  let tp = 0
  let fp = 0
  let fn = 0
  for (const corpus of corpora) {
    const byType = results[corpus]?.[system]?.byType
    if (!byType) return null
    for (const t of types) {
      const m = byType[t]
      if (!m) continue
      masked += m.masked ?? 0
      fullMasked += m.fullMasked ?? 0
      total += m.entities ?? 0
      tp += m.tp ?? 0
      fp += m.fp ?? 0
      fn += m.fn ?? 0
    }
  }
  return {
    masked,
    fullMasked,
    partialMasked: masked - fullMasked,
    total,
    maskedPct: total ? Math.round((masked / total) * 1000) / 10 : null,
    fullMaskedPct: total ? Math.round((fullMasked / total) * 1000) / 10 : null,
    ...prf(tp, fp, fn),
  }
}

export function summarizeCandidate(results) {
  const systems = [...new Set(Object.values(results).flatMap((bySystem) => Object.keys(bySystem)))]
  const summary = {}
  for (const system of systems) {
    summary[system] = {}
    for (const [cell, { corpora, types }] of Object.entries(SUMMARY)) {
      summary[system][cell] = poolCandidateCell(results, system, corpora, types)
    }
    let cleanSentences = 0
    let cleanWithDetection = 0
    let cleanOk = true
    for (const corpus of OVER_MASKING_CORPORA) {
      const clean = results[corpus]?.[system]?.clean
      if (!clean) {
        cleanOk = false
        break
      }
      cleanSentences += clean.sentences
      cleanWithDetection += clean.withDetection
    }
    summary[system].overMasking =
      cleanOk && cleanSentences
        ? {
            sentences: cleanSentences,
            withDetection: cleanWithDetection,
            pct: Math.round((cleanWithDetection / cleanSentences) * 1000) / 10,
          }
        : null
    summary[system].byEntity = Object.fromEntries(
      Object.entries(ENTITY_BREAKDOWN).map(([entity, { corpora, types }]) => [
        entity,
        poolCandidateCell(results, system, corpora, types),
      ]),
    )
  }
  return summary
}

function readJsonl(path) {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
}

async function runInferenceMode(args, flag) {
  const outDirArg = flag("--out-dir", null)
  if (!outDirArg) {
    throw new Error("--out-dir <dir> is required for --run to protect baseline tmp/indep/preds")
  }
  const outDir = resolve(repoRoot, outDirArg)
  if (outDir === PROTECTED_BASELINE_PREDS) {
    throw new Error(
      `Refusing to write candidate outputs into protected baseline directory ${PROTECTED_BASELINE_PREDS}`,
    )
  }
  const metaOutArg = flag("--meta-out", null)
  const valuedFlags = new Set(["--out-dir", "--meta-out", "--merge-meta", "--expected-corpora"])
  const files = args.filter(
    (arg, index) => !arg.startsWith("--") && !valuedFlags.has(args[index - 1]),
  )
  if (files.length === 0) throw new Error("pass at least one corpus .jsonl file")

  // Enforce blind/sealed corpus lock BEFORE model lookup or file access.
  assertNotLockedBlindCorpus(files.map((f) => resolve(repoRoot, f)))

  const modelMeta = JSON.parse(
    readFileSync(resolve(repoRoot, "apps/demo/src/model-meta.json"), "utf8"),
  )
  const model = process.env.MASKERA_MODEL ?? modelMeta.directory
  const modelPath = resolve(repoRoot, process.env.MASKERA_MODEL_PATH ?? "apps/demo/public/models")
  const dtype = process.env.MASKERA_DTYPE ?? "q4"
  if (!existsSync(resolve(modelPath, model, "config.json"))) {
    throw new Error(`Model ${model} is absent below ${modelPath}`)
  }
  const resolvedModelSize = resolveCandidateModelSize(modelPath, model, dtype, modelMeta)

  const { createNerRecognizer, redactWithNer } = await import("../../packages/ner/dist/index.js")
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

  const byStem = new Map(files.map((file) => [basename(file, ".jsonl"), resolve(repoRoot, file)]))
  const rowsByPath = new Map()
  const loadRows = (p) => {
    let rows = rowsByPath.get(p)
    if (!rows) {
      rows = readJsonl(p)
      rowsByPath.set(p, rows)
    }
    return rows
  }
  const sampleTexts = []
  for (const stem of LATENCY_CORPORA) {
    const path = byStem.get(stem)
    if (!path) continue
    const keyed = loadRows(path).map((row) => ({
      row,
      hash: createHash("sha256").update(`${LATENCY_SEED}:${row.id}`).digest("hex"),
    }))
    keyed.sort((a, b) => (a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0))
    for (let i = 0, lim = Math.min(LATENCY_PER_CORPUS, keyed.length); i < lim; i++) {
      sampleTexts.push(keyed[i].row.text)
    }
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
    p95Ms: nLat
      ? Math.round(timesMs[Math.min(nLat - 1, Math.floor(nLat * 0.95))] * 100) / 100
      : null,
    textsPerSec: totalMs > 0 ? Math.round((nLat / (totalMs / 1000)) * 10) / 10 : null,
  }

  const INFER_BATCH_SIZE = 16
  const corpusTimings = {}
  for (const file of files) {
    const rows = loadRows(resolve(repoRoot, file))
    const startedAt = performance.now()
    const out = new Array(rows.length)
    for (let i = 0; i < rows.length; i += INFER_BATCH_SIZE) {
      const slice = rows.slice(i, i + INFER_BATCH_SIZE)
      const results = await Promise.all(slice.map((row) => redactWithNer(row.text, { recognizer })))
      for (let j = 0; j < slice.length; j++) {
        out[i + j] = {
          id: slice[j].id,
          preds: results[j].redactions.map((r) => ({ start: r.start, end: r.end, label: r.label })),
        }
      }
    }
    const name = basename(file, ".jsonl")
    writeFileSync(
      resolve(outDir, "maskera", `${name}.jsonl`),
      `${out.map((r) => JSON.stringify(r)).join("\n")}\n`,
    )
    const seconds = (performance.now() - startedAt) / 1000
    corpusTimings[name] = {
      texts: rows.length,
      wallSec: Math.round(seconds * 100) / 100,
      workers: 1,
    }
    console.log(`maskera ${name}: ${rows.length} texts in ${seconds.toFixed(1)} s`)
  }

  const meta = {
    system: "maskera",
    model,
    dtype,
    modelSize: resolvedModelSize,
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
  const metaDest = metaOutArg
    ? resolve(repoRoot, metaOutArg)
    : resolve(outDir, "maskera", "meta.json")
  mkdirSync(dirname(metaDest), { recursive: true })
  writeFileSync(metaDest, `${JSON.stringify(meta, null, 2)}\n`)
}

function runScoreMode(flag) {
  const corporaDir = resolve(repoRoot, flag("--corpora", "tmp/indep/corpora"))
  const predsDir = resolve(repoRoot, flag("--preds", "tmp/indep/preds"))
  assertNotLockedBlindCorpus([corporaDir, predsDir])

  const only = flag("--only", "")
  const systemsArg = flag("--systems", "")
  const systems = systemsArg
    ? systemsArg
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : readdirSync(predsDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && !d.name.startsWith("."))
        .map((d) => d.name)
        .sort()

  const results = {}
  const corpora = {}
  const systemMeta = {}
  const completenessByCorpus = {}
  let allComplete = systems.length > 0 && !only

  for (const system of systems) {
    const metaPath = resolve(predsDir, system, "meta.json")
    if (existsSync(metaPath)) {
      systemMeta[system] = JSON.parse(readFileSync(metaPath, "utf8"))
    }
  }

  const corpusFiles = readdirSync(corporaDir)
    .filter((name) => name.endsWith(".jsonl"))
    .sort()

  for (const file of corpusFiles) {
    const corpus = basename(file, ".jsonl")
    if (only && !corpus.startsWith(only)) continue
    const raw = readFileSync(resolve(corporaDir, file))
    const rows = readJsonl(resolve(corporaDir, file))
    corpora[corpus] = {
      texts: rows.length,
      goldSpans: rows.reduce((n, row) => n + row.gold.length, 0),
      cleanSentences: rows.filter((row) => row.gold.length === 0 && row.clean !== false).length,
      sha256: createHash("sha256").update(raw).digest("hex"),
      excludedFromHeadline: corpus.startsWith("suc3-"),
      license: DATASET_LICENSES[corpus] ?? null,
    }
    results[corpus] = {}
    completenessByCorpus[corpus] = {}
    for (const system of systems) {
      const path = resolve(predsDir, system, file)
      if (!existsSync(path)) {
        completenessByCorpus[corpus][system] = { complete: false, missingFile: true }
        allComplete = false
        continue
      }
      const { aligned, completeness } = alignPredictions(rows, readJsonl(path))
      completenessByCorpus[corpus][system] = completeness
      if (!completeness.complete) allComplete = false
      results[corpus][system] = scoreCandidateCorpus(system, rows, aligned)
    }
  }

  const missingHeadlineCorpora = only
    ? []
    : REQUIRED_HEADLINE_CORPORA.filter((c) => !Object.hasOwn(corpora, c))
  if (Object.keys(corpora).length === 0 || missingHeadlineCorpora.length > 0) {
    allComplete = false
  }

  const payload = {
    metricVersion: METRIC_VERSION,
    completeness: {
      complete: allComplete,
      ...(only ? { partialFilter: only } : {}),
      missingHeadlineCorpora,
      corporaScored: Object.keys(corpora).length,
      systemsScored: systems.length,
      byCorpus: completenessByCorpus,
    },
    leakagePolicy:
      "SUC 3.0 (suc3-test-cased and suc3-test-lower) is excluded from summary because both spaCy sv_core_news_lg and KB/bert-base-swedish-cased-ner are fine-tuned on SUC 3.0. SUC 3.0 is reported separately under suc3 and results.",
    labelMapping: {
      maskera: TYPE_OF.maskera,
      presidio: TYPE_OF.presidio,
      alsoAccepts: ALSO_ACCEPTS,
    },
    datasetLicenses: DATASET_LICENSES,
    systemMeta,
    corpora,
    summary: summarizeCandidate(results),
    suc3: summarizeSuc3(results),
    results,
  }
  const out = flag("--out", "")
  const json = `${JSON.stringify(payload, null, 2)}\n`
  if (out) writeFileSync(resolve(repoRoot, out), json)
  else process.stdout.write(json)
}

async function main() {
  const args = process.argv.slice(2)
  const flag = (name, fallback = null) => {
    const idx = args.indexOf(name)
    return idx >= 0 ? args[idx + 1] : fallback
  }
  const mergeDir = flag("--merge-meta", null)
  if (mergeDir) {
    const absDir = resolve(repoRoot, mergeDir)
    const expArg = flag("--expected-corpora", null)
    const expectedCorpora = expArg
      ? expArg
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : null
    const merged = mergeMetaFiles(absDir, resolve(absDir, "meta.json"), { expectedCorpora })
    console.log(
      `Merged ${merged.mergedWorkers} worker meta files -> ${resolve(absDir, "meta.json")}`,
    )
    return
  }
  if (args.includes("--score")) {
    runScoreMode(flag)
    return
  }
  if (args.includes("--run")) {
    await runInferenceMode(args, flag)
    return
  }
  throw new Error("Specify one of --run, --merge-meta <dir>, or --score")
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}

#!/usr/bin/env node
/**
 * Benchmark Microsoft Azure AI Language (Free F0 tier, 5,000 text records/month)
 * on the leak-free Swedish independent corpora:
 *   - sic2-sv:        all 809 texts (PII + NER = 1,618 records)
 *   - multiconer-sv:  1,000 deterministic seed42 texts (PII only = 1,000 records; PER-only corpus)
 *   - ai4privacy-sv:  1,000 deterministic seed42 texts (PII + NER ≈ 2,036 records)
 *
 * Total ≈ 4,654 text records (< 5,000 free F0 monthly quota).
 *
 * Writes predictions in the shared independent-benchmark JSONL format:
 *   tmp/indep/preds/azure-pii/<corpus>.jsonl
 *   tmp/indep/preds/azure-pii-ner/<corpus>.jsonl
 *   tmp/indep/preds/azure-pii/meta.json
 *   tmp/indep/preds/azure-pii-ner/meta.json
 *
 * Usage:
 *   AZURE_LANGUAGE_ENDPOINT=... AZURE_LANGUAGE_KEY=... \
 *     node bench/independent/run-azure-independent.mjs
 */

import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"

const repoRoot = fileURLToPath(new URL("../../", import.meta.url))
const API_VERSION = "2024-11-01"
const BATCH_SIZE = 5
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504])

// Non-PII noisy categories excluded so Azure is steelmanned fairly (matching Presidio without DateRecognizer).
const EXCLUDED_PII_CATEGORIES = new Set(["DateTime", "PersonType", "Quantity", "Age"])

const CORPUS_PLAN = [
  { name: "sic2-sv", limit: null, runNer: true },
  { name: "multiconer-sv", limit: 1000, runNer: false },
  { name: "ai4privacy-sv", limit: 1000, runNer: true },
]

function selectRows(corpusName, rows, limit) {
  if (!limit || rows.length <= limit) return rows
  return [...rows]
    .sort((a, b) => {
      const ha = createHash("sha256").update(`seed42:${corpusName}:${a.id}`).digest("hex")
      const hb = createHash("sha256").update(`seed42:${corpusName}:${b.id}`).digest("hex")
      return ha.localeCompare(hb)
    })
    .slice(0, limit)
}

function textRecordsOf(rows) {
  return rows.reduce((sum, r) => sum + Math.max(1, Math.ceil(r.text.length / 1000)), 0)
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

async function requestBatch(endpoint, key, kind, parameters, docs) {
  const url = `${endpoint.replace(/\/+$/, "")}/language/:analyze-text?api-version=${API_VERSION}`
  const body = JSON.stringify({
    kind,
    parameters: {
      modelVersion: "latest",
      loggingOptOut: true,
      stringIndexType: "Utf16CodeUnit",
      ...parameters,
    },
    analysisInput: {
      documents: docs.map((d, idx) => ({ id: String(idx), language: "sv", text: d.text })),
    },
  })

  for (let attempt = 0; attempt < 6; attempt += 1) {
    const t0 = performance.now()
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Ocp-Apim-Subscription-Key": key,
      },
      body,
    })
    const durationMs = performance.now() - t0
    if (res.ok) {
      const payload = await res.json()
      const errors = payload?.results?.errors ?? []
      if (errors.length > 0) {
        const codes = errors.map((e) => `${e.id}:${e.error?.code ?? "unknown"}`).join(", ")
        throw new Error(`Azure ${kind} document errors: ${codes}`)
      }
      return {
        documents: payload.results.documents,
        modelVersion: payload.results.modelVersion ?? "unknown",
        durationMs,
      }
    }
    const errCode = res.headers.get("x-ms-error-code") ?? "unknown"
    const retryAfterSec = Number(res.headers.get("retry-after"))
    const retryAfterMs = Number(res.headers.get("retry-after-ms"))
    await res.body?.cancel().catch(() => {})
    if (RETRYABLE_STATUS.has(res.status) && attempt < 5) {
      const waitMs =
        Number.isFinite(retryAfterMs) && retryAfterMs > 0
          ? Math.min(retryAfterMs, 15_000)
          : Number.isFinite(retryAfterSec) && retryAfterSec > 0
            ? Math.min(retryAfterSec * 1000, 15_000)
            : 500 * 2 ** attempt
      await sleep(waitMs)
      continue
    }
    throw new Error(`Azure ${kind} failed (${res.status} ${res.statusText}; ${errCode})`)
  }
  throw new Error(`Azure ${kind} exhausted retries`)
}

async function runFeature(endpoint, key, kind, parameters, rows, label) {
  const byId = new Map()
  const modelVersions = new Set()
  const batchDurations = []
  let requestCount = 0
  for (let i = 0; i < rows.length; i += BATCH_SIZE) {
    const batch = rows.slice(i, i + BATCH_SIZE)
    const res = await requestBatch(endpoint, key, kind, parameters, batch)
    requestCount += 1
    batchDurations.push(res.durationMs / batch.length)
    modelVersions.add(res.modelVersion)
    for (const doc of res.documents) {
      const idx = Number(doc.id)
      const row = batch[idx]
      byId.set(i + idx, { id: row.id, entities: doc.entities ?? [] })
    }
    if ((i + batch.length) % 200 === 0 || i + batch.length === rows.length) {
      console.log(`  [${label}] ${Math.min(i + batch.length, rows.length)}/${rows.length}`)
    }
  }
  return {
    byId,
    modelVersion: [...modelVersions].join(","),
    requestCount,
    textRecords: textRecordsOf(rows),
    meanMsPerText: batchDurations.length
      ? Math.round((batchDurations.reduce((a, b) => a + b, 0) / batchDurations.length) * 10) / 10
      : null,
  }
}

function toPreds(entities, excludedCategories) {
  const out = []
  const seen = new Set()
  for (const e of entities) {
    if (excludedCategories.has(e.category)) continue
    const start = e.offset
    const end = e.offset + e.length
    const key = `${start}:${end}:${e.category}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ start, end, label: e.category })
  }
  return out.sort((a, b) => a.start - b.start || a.end - b.end)
}

function mergePiiAndNer(piiPreds, nerPreds) {
  const seenBounds = new Set()
  const out = []
  for (const p of [...piiPreds, ...nerPreds]) {
    const key = `${p.start}:${p.end}`
    if (seenBounds.has(key)) continue
    seenBounds.add(key)
    out.push(p)
  }
  return out.sort((a, b) => a.start - b.start || a.end - b.end)
}

async function main() {
  const endpoint = process.env.AZURE_LANGUAGE_ENDPOINT
  const key = process.env.AZURE_LANGUAGE_KEY
  if (!endpoint || !key) {
    console.error("AZURE_LANGUAGE_ENDPOINT and AZURE_LANGUAGE_KEY are required")
    process.exit(1)
  }

  const corporaDir = resolve(repoRoot, "tmp/indep/corpora")
  const piiDir = resolve(repoRoot, "tmp/indep/preds/azure-pii")
  const unionDir = resolve(repoRoot, "tmp/indep/preds/azure-pii-ner")
  mkdirSync(piiDir, { recursive: true })
  mkdirSync(unionDir, { recursive: true })

  // Pre-flight record budget check before making any API call.
  const planRows = []
  let totalPlannedRecords = 0
  for (const item of CORPUS_PLAN) {
    const rows = readFileSync(resolve(corporaDir, `${item.name}.jsonl`), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l))
    const selected = selectRows(item.name, rows, item.limit)
    const recs = textRecordsOf(selected) * (item.runNer ? 2 : 1)
    totalPlannedRecords += recs
    planRows.push({ ...item, selected, plannedRecords: recs })
  }
  console.log(`Planned Azure F0 text records: ${totalPlannedRecords} (limit 5,000)`)
  if (totalPlannedRecords > 4900) {
    throw new Error(`Refusing to exceed safe F0 budget (planned ${totalPlannedRecords} > 4900)`)
  }

  const piiMeta = {
    system: "azure-pii",
    provider: "Microsoft Azure AI Language (F0 Free)",
    apiVersion: API_VERSION,
    measuredAt: new Date().toISOString(),
    excludedCategories: [...EXCLUDED_PII_CATEGORIES],
    corpora: {},
    categoryCounts: {},
  }
  const unionMeta = {
    system: "azure-pii-ner",
    provider: "Microsoft Azure AI Language (F0 Free, PII + NER union)",
    apiVersion: API_VERSION,
    measuredAt: new Date().toISOString(),
    corpora: {},
    categoryCounts: {},
  }

  for (const item of planRows) {
    const piiOutPath = resolve(piiDir, `${item.name}.jsonl`)
    const unionOutPath = resolve(unionDir, `${item.name}.jsonl`)
    if (existsSync(piiOutPath) && existsSync(unionOutPath)) {
      console.log(`Skipping ${item.name} (already cached)`)
      continue
    }

    console.log(
      `\nRunning Azure on ${item.name} (${item.selected.length} texts, runNer=${item.runNer})...`,
    )
    const piiRes = await runFeature(
      endpoint,
      key,
      "PiiEntityRecognition",
      { domain: "none" },
      item.selected,
      `${item.name}:PII`,
    )
    let nerRes = null
    if (item.runNer) {
      nerRes = await runFeature(
        endpoint,
        key,
        "EntityRecognition",
        { inclusionList: ["Person", "Location", "Organization", "Address"] },
        item.selected,
        `${item.name}:NER`,
      )
    }

    const piiLines = []
    const unionLines = []
    for (let idx = 0; idx < item.selected.length; idx += 1) {
      const row = item.selected[idx]
      const piiPreds = toPreds(piiRes.byId.get(idx)?.entities ?? [], EXCLUDED_PII_CATEGORIES)
      for (const p of piiPreds) {
        piiMeta.categoryCounts[p.label] = (piiMeta.categoryCounts[p.label] ?? 0) + 1
      }
      const nerPreds = nerRes ? toPreds(nerRes.byId.get(idx)?.entities ?? [], new Set()) : []
      const unionPreds = nerRes ? mergePiiAndNer(piiPreds, nerPreds) : piiPreds
      for (const p of unionPreds) {
        unionMeta.categoryCounts[p.label] = (unionMeta.categoryCounts[p.label] ?? 0) + 1
      }
      piiLines.push(JSON.stringify({ id: row.id, preds: piiPreds }))
      unionLines.push(JSON.stringify({ id: row.id, preds: unionPreds }))
    }

    writeFileSync(piiOutPath, `${piiLines.join("\n")}\n`)
    writeFileSync(unionOutPath, `${unionLines.join("\n")}\n`)

    piiMeta.corpora[item.name] = {
      texts: item.selected.length,
      textRecords: piiRes.textRecords,
      modelVersion: piiRes.modelVersion,
      meanMsPerText: piiRes.meanMsPerText,
    }
    unionMeta.corpora[item.name] = {
      texts: item.selected.length,
      textRecords: piiRes.textRecords + (nerRes?.textRecords ?? 0),
      modelVersion: { pii: piiRes.modelVersion, ner: nerRes?.modelVersion ?? null },
      meanMsPerText:
        nerRes?.meanMsPerText != null && piiRes.meanMsPerText != null
          ? Math.round((piiRes.meanMsPerText + nerRes.meanMsPerText) * 10) / 10
          : piiRes.meanMsPerText,
    }
  }

  writeFileSync(resolve(piiDir, "meta.json"), `${JSON.stringify(piiMeta, null, 2)}\n`)
  writeFileSync(resolve(unionDir, "meta.json"), `${JSON.stringify(unionMeta, null, 2)}\n`)
  console.log("\nDone! Category counts (azure-pii):", piiMeta.categoryCounts)
  console.log("Category counts (azure-pii-ner):", unionMeta.categoryCounts)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})

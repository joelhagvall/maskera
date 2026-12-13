#!/usr/bin/env node
/**
 * Score all systems over the untouched Swedish sealed-holdout corpora.
 * Strictly aggregate-only output (never prints raw holdout sentences).
 *
 * Usage:
 *   node bench/independent/score_sealed.mjs --corpora tmp/indep/sealed_corpora --preds tmp/indep/sealed_preds --out tmp/indep/sealed_score.json
 */

import { readdirSync, readFileSync, writeFileSync } from "node:fs"
import { basename, resolve } from "node:path"
import { assertNotLockedBlindCorpus } from "./blind-lock.mjs"
import { alignPredictions, isFullyCovered, METRIC_VERSION } from "./candidate-eval.mjs"

const args = process.argv.slice(2)
const flag = (name, fallback) => {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : fallback
}
const corporaDir = resolve(flag("--corpora", "tmp/indep/sealed_corpora"))
const predsDir = resolve(flag("--preds", "tmp/indep/sealed_preds"))
const outPath = resolve(flag("--out", "tmp/indep/sealed_score.json"))
assertNotLockedBlindCorpus([corporaDir])

const overlap = (a, b) => Math.max(a.start, b.start) < Math.min(a.end, b.end)

const corpora = {}
for (const file of readdirSync(corporaDir)
  .filter((f) => f.endsWith(".jsonl"))
  .sort()) {
  const name = basename(file, ".jsonl")
  corpora[name] = readFileSync(resolve(corporaDir, file), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
}

const systems = readdirSync(predsDir, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .sort()

const results = {}
const completenessByCorpus = {}
let allComplete = Object.keys(corpora).length > 0 && systems.length > 0
for (const [cname, rows] of Object.entries(corpora)) {
  results[cname] = {}
  completenessByCorpus[cname] = {}
  for (const sys of systems) {
    const pfile = resolve(predsDir, sys, `${cname}.jsonl`)
    let predRows
    try {
      predRows = readFileSync(pfile, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    } catch {
      completenessByCorpus[cname][sys] = { complete: false, missingFile: true }
      allComplete = false
      continue
    }

    const { aligned, completeness } = alignPredictions(rows, predRows)
    completenessByCorpus[cname][sys] = completeness
    if (!completeness.complete) allComplete = false

    const byType = {}
    let cleanTotal = 0
    let cleanHit = 0
    let cleanSpans = 0
    let docsWithGold = 0
    let docsWithAnyLeak = 0

    for (let idx = 0; idx < rows.length; idx++) {
      const row = rows[idx]
      const preds = aligned[idx] ?? []
      if (row.clean) {
        cleanTotal++
        if (preds.length > 0) {
          cleanHit++
          cleanSpans += preds.length
        }
      }
      if (row.gold.length > 0) docsWithGold++
      let docLeaked = false
      for (const g of row.gold) {
        byType[g.type] ??= { entities: 0, masked: 0, fullMasked: 0 }
        byType[g.type].entities++
        const anyOverlap = preds.some((p) => overlap(g, p))
        if (anyOverlap) byType[g.type].masked++
        if (anyOverlap && isFullyCovered(row.text, g, preds)) byType[g.type].fullMasked++
        else docLeaked = true
      }
      if (row.gold.length > 0 && docLeaked) docsWithAnyLeak++
    }

    for (const stat of Object.values(byType)) {
      stat.partialMasked = stat.masked - stat.fullMasked
      stat.missed = stat.entities - stat.masked
      stat.maskedRecallPct = stat.entities
        ? Number(((100 * stat.masked) / stat.entities).toFixed(1))
        : 0
      stat.fullMaskedRecallPct = stat.entities
        ? Number(((100 * stat.fullMasked) / stat.entities).toFixed(1))
        : 0
    }

    results[cname][sys] = {
      texts: rows.length,
      docsWithGold,
      docsWithAnyLeak,
      docLeakPct: docsWithGold ? Number(((100 * docsWithAnyLeak) / docsWithGold).toFixed(1)) : null,
      byType,
      clean: cleanTotal
        ? {
            sentences: cleanTotal,
            withDetection: cleanHit,
            pct: Number(((100 * cleanHit) / cleanTotal).toFixed(1)),
            spans: cleanSpans,
          }
        : null,
    }
  }
}

const summary = {}
for (const sys of systems) {
  const pool = (corpusList, type) => {
    let m = 0
    let fm = 0
    let t = 0
    for (const c of corpusList) {
      const s = results[c]?.[sys]?.byType?.[type]
      if (s) {
        m += s.masked
        fm += s.fullMasked ?? 0
        t += s.entities
      }
    }
    return {
      masked: m,
      fullMasked: fm,
      partialMasked: m - fm,
      total: t,
      pct: t ? Number(((100 * m) / t).toFixed(1)) : null,
      fullPct: t ? Number(((100 * fm) / t).toFixed(1)) : null,
    }
  }
  const poolClean = (corpusList) => {
    let h = 0
    let t = 0
    for (const c of corpusList) {
      const cl = results[c]?.[sys]?.clean
      if (cl) {
        h += cl.withDetection
        t += cl.sentences
      }
    }
    return { withDetection: h, total: t, pct: t ? Number(((100 * h) / t).toFixed(1)) : null }
  }

  const casedNer = ["uner-sv-talbanken-cased", "uner-sv-pud-cased", "wikiann-sv", "swener-1800"]
  const lowerNer = ["uner-sv-talbanken-lower", "uner-sv-pud-lower"]
  summary[sys] = {
    perCased: pool(casedNer, "PER"),
    perLower: pool(lowerNer, "PER"),
    locCased: pool(casedNer, "LOC"),
    orgCased: pool(casedNer, "ORG"),
    overMaskProse: poolClean(["uner-sv-talbanken-cased", "uner-sv-pud-cased"]),
    overMaskMedical1177: poolClean(["swedish-medical-1177"]),
  }
}

writeFileSync(
  outPath,
  `${JSON.stringify({ metricVersion: METRIC_VERSION, completeness: { complete: allComplete, byCorpus: completenessByCorpus }, summary, results }, null, 2)}\n`,
)
console.log(`Saved sealed holdout score -> ${outPath}`)
console.log("\n=== SEALED HOLDOUT SUMMARY (UNTOUCHED EXTERNAL CORPORA) ===")
for (const [sys, s] of Object.entries(summary)) {
  console.log(
    `${sys.padEnd(24)} | PER=${String(s.perCased.pct).padStart(5)}% | PER-low=${String(s.perLower.pct).padStart(5)}% | LOC=${String(s.locCased.pct).padStart(5)}% | ORG=${String(s.orgCased.pct).padStart(5)}% | CleanProseFP=${String(s.overMaskProse.pct).padStart(5)}% | Med1177FP=${String(s.overMaskMedical1177.pct).padStart(5)}%`,
  )
}

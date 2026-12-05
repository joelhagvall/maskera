#!/usr/bin/env node
/**
 * Score all systems over the Tier-4 final blind corpora (swenerc-cased, swenerc-lower,
 * lakartidningen-2k). Strictly aggregate-only output; never prints raw holdout rows.
 *
 * Usage:
 *   node bench/independent/score_final_blind.mjs \
 *     --corpora tmp/indep/final_blind_corpora \
 *     --preds tmp/indep/final_blind_preds \
 *     --out tmp/indep/final_blind_v22_score.json
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs"
import { basename, resolve } from "node:path"
import { assertNotLockedBlindCorpus } from "./blind-lock.mjs"

const args = process.argv.slice(2)
const flag = (name, fallback) => {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : fallback
}
const corporaDir = resolve(flag("--corpora", "tmp/indep/final_blind_corpora"))
const predsDir = resolve(flag("--preds", "tmp/indep/final_blind_preds"))
const outPath = resolve(flag("--out", "tmp/indep/final_blind_v22_score.json"))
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

const summary = {}
for (const [cname, rows] of Object.entries(corpora)) {
  summary[cname] = {}
  for (const sys of systems) {
    const pfile = resolve(predsDir, sys, `${cname}.jsonl`)
    let predMap
    try {
      predMap = new Map(
        readFileSync(pfile, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => {
            const obj = JSON.parse(line)
            return [obj.id, obj.preds]
          }),
      )
    } catch {
      continue
    }

    const byType = {}
    let cleanTotal = 0
    let cleanHit = 0
    for (const row of rows) {
      const preds = predMap.get(row.id) ?? []
      if (row.clean) {
        cleanTotal++
        if (preds.length > 0) cleanHit++
      }
      for (const g of row.gold ?? []) {
        byType[g.type] ??= { masked: 0, total: 0 }
        byType[g.type].total++
        if (preds.some((p) => overlap(g, p))) byType[g.type].masked++
      }
    }

    const entry = {}
    for (const [typ, stat] of Object.entries(byType)) {
      entry[typ] = {
        masked: stat.masked,
        total: stat.total,
        pct: stat.total ? Number(((100 * stat.masked) / stat.total).toFixed(1)) : 0,
      }
    }
    if (cleanTotal) {
      entry.cleanHit = {
        withDetection: cleanHit,
        total: cleanTotal,
        pct: Number(((100 * cleanHit) / cleanTotal).toFixed(1)),
      }
    }
    summary[cname][sys] = entry
  }
}

writeFileSync(outPath, `${JSON.stringify(summary, null, 2)}\n`)
console.log(`Saved final blind score -> ${outPath}`)
console.log("\n=== TIER-4 FINAL BLIND SUMMARY ===")
for (const [cname, sysMap] of Object.entries(summary)) {
  console.log(`\n[${cname}]`)
  for (const [sys, m] of Object.entries(sysMap)) {
    const parts = []
    for (const k of ["PER", "LOC", "ORG"]) {
      if (m[k]) parts.push(`${k}=${String(m[k].pct).padStart(5)}%`)
    }
    if (m.cleanHit) parts.push(`CleanFP=${String(m.cleanHit.pct).padStart(5)}%`)
    console.log(`  ${sys.padEnd(22)} | ${parts.join(" | ")}`)
  }
}

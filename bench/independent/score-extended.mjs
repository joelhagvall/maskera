#!/usr/bin/env node
/**
 * Score extended competitors (GLiNER-PII, Azure AI Language F0) using the exact
 * unmodified scorer from bench/independent/score.mjs (preserving suiteSha256).
 *
 * Produces:
 *   1. Full leak-free headline (11,057 texts) for all local systems present.
 *   2. Exact matched-subset comparison (2,809 texts: all 809 sic2-sv + 1,000
 *      seed42 multiconer-sv + 1,000 seed42 ai4privacy-sv) including Azure AI
 *      Language F0 (`azure-pii` and `azure-pii-ner`), GLiNER-PII, Maskera v28,
 *      Presidio A-D, swedish-pii, and OpenAI Privacy Filter.
 *
 * Usage:
 *   node bench/independent/score-extended.mjs [--out tmp/indep/extended-results.json]
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { scoreCorpus, summarize, TYPE_OF } from "./score.mjs"

const repoRoot = fileURLToPath(new URL("../../", import.meta.url))
const CORPORA = ["ai4privacy-sv", "multiconer-sv", "sic2-sv"]

const AZURE_LABEL_MAP = {
  Person: "PER",
  Organization: "ORG",
  Location: "LOC",
  Address: "ADDRESS",
  Email: "EMAIL",
  PhoneNumber: "PHONE",
  CreditCardNumber: "CARD",
  SENationalID: "PERSONNUMMER",
  SETaxIdentificationNumber: "PERSONNUMMER",
}

TYPE_OF["azure-pii"] = AZURE_LABEL_MAP
TYPE_OF["azure-pii-ner"] = AZURE_LABEL_MAP
TYPE_OF["gliner-multi-pii"] = {
  person: "PER",
  organization: "ORG",
  location: "LOC",
  "full address": "ADDRESS",
  "postal code": "ZIPCODE",
  email: "EMAIL",
  "phone number": "PHONE",
  "Social Security Number": "PERSONNUMMER",
  "credit card number": "CARD",
}
TYPE_OF["gliner-nvidia-pii"] = {
  person: "PER",
  organization: "ORG",
  location: "LOC",
  street_address: "ADDRESS",
  postcode: "ZIPCODE",
  email: "EMAIL",
  phone_number: "PHONE",
  ssn: "PERSONNUMMER",
  credit_debit_card: "CARD",
}

const ALL_SYSTEMS = [
  "maskera",
  "presidio-d-combined",
  "presidio-c-kb-bert-hbg",
  "presidio-b-spacy-se",
  "gliner-nvidia-pii",
  "gliner-multi-pii",
  "azure-pii-ner",
  "azure-pii",
  "swedish-pii",
  "openai-privacy-filter",
]

function readJsonl(path) {
  const content = readFileSync(path, "utf8")
  const rows = []
  let pos = 0
  const len = content.length
  while (pos <= len) {
    const nl = content.indexOf("\n", pos)
    const line = nl < 0 ? content.slice(pos) : content.slice(pos, nl)
    if (line.length > 0) rows.push(JSON.parse(line))
    if (nl < 0) break
    pos = nl + 1
  }
  return rows
}

const predMapCache = new Map()
function loadPredMap(path) {
  let map = predMapCache.get(path)
  if (map) return map
  map = new Map()
  const content = readFileSync(path, "utf8")
  let pos = 0
  const len = content.length
  while (pos <= len) {
    const nl = content.indexOf("\n", pos)
    const line = nl < 0 ? content.slice(pos) : content.slice(pos, nl)
    if (line.length > 0) {
      const row = JSON.parse(line)
      map.set(row.id, row.preds)
    }
    if (nl < 0) break
    pos = nl + 1
  }
  predMapCache.set(path, map)
  return map
}

function fmtRow(name, s, meta) {
  const pct = (cell) =>
    cell ? `${cell.maskedPct.toFixed(1)}% (${cell.f1Pct.toFixed(1)} F1)` : "n/a"
  const over = s.overMasking
    ? `${s.overMasking.pct.toFixed(1)}% (${s.overMasking.withDetection}/${s.overMasking.sentences})`
    : "n/a"
  const size = meta?.modelSize?.sizeMb
    ? `${meta.modelSize.sizeMb} MB`
    : meta?.modelDiskMb
      ? `${meta.modelDiskMb} MB`
      : meta?.provider
        ? "cloud"
        : "n/a"
  const lat = meta?.latency?.meanMs
    ? `${meta.latency.meanMs.toFixed(1)} ms`
    : meta?.cpuLatency?.meanMs
      ? `${meta.cpuLatency.meanMs} ms`
      : meta?.corpora?.["ai4privacy-sv"]?.meanMsPerText
        ? `${meta.corpora["ai4privacy-sv"].meanMsPerText} ms (API)`
        : "n/a"
  return [
    name.padEnd(23),
    size.padStart(9),
    lat.padStart(15),
    pct(s.names).padStart(20),
    pct(s.namesLowercase).padStart(20),
    pct(s.places).padStart(20),
    pct(s.addresses).padStart(20),
    over.padStart(18),
  ].join(" | ")
}

function scoreSet(corporaRows, predsDir, systems) {
  const results = {}
  for (const corpus of CORPORA) {
    results[corpus] = {}
    const rows = corporaRows[corpus]
    for (const system of systems) {
      const predPath = resolve(predsDir, system, `${corpus}.jsonl`)
      if (!existsSync(predPath)) continue
      const predMap = loadPredMap(predPath)
      // Ensure every row in this evaluation slice has a prediction entry
      if (!rows.every((r) => predMap.has(r.id))) continue
      results[corpus][system] = scoreCorpus(system, rows, predMap)
    }
  }
  return { results, summary: summarize(results) }
}

function main() {
  const corporaDir = resolve(repoRoot, "tmp/indep/corpora")
  const predsDir = resolve(repoRoot, "tmp/indep/preds")

  const fullCorpora = {}
  for (const corpus of CORPORA) {
    fullCorpora[corpus] = readJsonl(resolve(corporaDir, `${corpus}.jsonl`))
  }

  const metas = {}
  for (const sys of ALL_SYSTEMS) {
    const p = resolve(predsDir, sys, "meta.json")
    if (existsSync(p)) metas[sys] = JSON.parse(readFileSync(p, "utf8"))
  }

  const full = scoreSet(fullCorpora, predsDir, ALL_SYSTEMS)

  // Build exact Azure-matched subset across all 3 corpora (2,809 texts)
  const azureSubsetCorpora = {}
  let hasAzure = true
  for (const corpus of CORPORA) {
    const p = resolve(predsDir, "azure-pii", `${corpus}.jsonl`)
    if (!existsSync(p)) {
      hasAzure = false
      break
    }
    const predMap = loadPredMap(p)
    azureSubsetCorpora[corpus] = fullCorpora[corpus].filter((r) => predMap.has(r.id))
  }

  const matched = hasAzure ? scoreSet(azureSubsetCorpora, predsDir, ALL_SYSTEMS) : null

  const header = [
    "System".padEnd(23),
    "Size".padStart(9),
    "Latency".padStart(15),
    "Names (hid / F1)".padStart(20),
    "Lowercase (hid/F1)".padStart(20),
    "Places (hid / F1)".padStart(20),
    "Addr+Zip (hid/F1)".padStart(20),
    "SIC2 FP (639)".padStart(18),
  ].join(" | ")

  console.log("\n=== FULL LEAK-FREE HEADLINE (11,057 non-SUC Swedish texts) ===")
  console.log(header)
  console.log("-".repeat(header.length))
  for (const sys of ALL_SYSTEMS) {
    if (full.summary[sys]?.names) {
      console.log(fmtRow(sys, full.summary[sys], metas[sys]))
    }
  }

  if (matched) {
    const nTotal = CORPORA.reduce((n, c) => n + azureSubsetCorpora[c].length, 0)
    console.log(
      `\n=== EXACT MATCHED SUBSET (${nTotal} texts: 809 SIC2 + 1,000 MultiCoNER + 1,000 ai4privacy-sv) ===`,
    )
    console.log(header)
    console.log("-".repeat(header.length))
    for (const sys of ALL_SYSTEMS) {
      if (matched.summary[sys]?.names) {
        console.log(fmtRow(sys, matched.summary[sys], metas[sys]))
      }
    }

    console.log("\n=== MATCHED SUBSET: ORG (SIC2 n=21), EMAIL, PHONE*, PERSONNUMMER* ===")
    for (const sys of ALL_SYSTEMS) {
      const be = matched.summary[sys]?.byEntity
      if (!be) continue
      const f = (x) => (x ? `${x.maskedPct.toFixed(1)}%/${x.f1Pct.toFixed(1)}` : "n/a")
      console.log(
        `${sys.padEnd(23)} | ORG: ${f(be.organization).padStart(11)} | EMAIL: ${f(be.email).padStart(11)} | PHONE*: ${f(be.phone).padStart(11)} | PNR*: ${f(be.personnummer).padStart(11)} | ADR: ${f(be.address).padStart(11)} | ZIP: ${f(be.postcode).padStart(11)}`,
      )
    }
  }

  const outIdx = process.argv.indexOf("--out")
  if (outIdx >= 0 && process.argv[outIdx + 1]) {
    const sanitizedMetas = Object.fromEntries(
      Object.entries(metas).map(([k, v]) => {
        const copy = { ...v }
        delete copy.modelDiskBytes
        return [k, copy]
      }),
    )
    writeFileSync(
      resolve(repoRoot, process.argv[outIdx + 1]),
      `${JSON.stringify({ metas: sanitizedMetas, full: full.summary, matched: matched?.summary ?? null }, null, 2)}\n`,
    )
  }
}

main()

#!/usr/bin/env node
/**
 * Score every system's detections on the independent corpora with one rule
 * set, so all systems are measured the same way.
 *
 * Inputs: corpora from build_corpora.py (tmp/indep/corpora/<corpus>.jsonl)
 * and detections from the runners (tmp/indep/preds/<system>/<corpus>.jsonl).
 *
 * Leakage boundary:
 *   Both spaCy sv_core_news_lg and KB/bert-base-swedish-cased-ner are trained
 *   on SUC 3.0. Therefore `summary` (the headline metrics) pools ONLY the
 *   leak-free non-SUC corpora (ai4privacy-sv, multiconer-sv, sic2-sv; 11,057
 *   Swedish texts), and `suc3` reports SUC 3.0 (12,923 cased + 12,923
 *   lowercased sentences) separately.
 *
 * Metrics, per corpus and gold type (PER, LOC, ORG, ADDRESS, ...):
 *   - typed: one-to-one overlap matching between gold spans and detections of
 *     the same mapped type -> tp / fp / fn, precision, recall, F1.
 *   - maskedRecall: share of gold spans overlapped by any detection of any
 *     label. This is what a masking product is judged on: was the value
 *     hidden at all, whatever it was called.
 *   - clean: on sentences with no gold entity of any kind, the share with at
 *     least one detection (over-masking), plus per-label breakdown.
 *
 * Usage: node bench/independent/score.mjs [--systems a,b] [--out file.json]
 */

import { createHash } from "node:crypto"
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { basename, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const repoRoot = fileURLToPath(new URL("../../", import.meta.url))

const PRESIDIO_LABEL_MAP = {
  PERSON: "PER",
  LOCATION: "LOC",
  ORGANIZATION: "ORG",
  EMAIL_ADDRESS: "EMAIL",
  PHONE_NUMBER: "PHONE",
  SE_PHONE_NUMBER: "PHONE",
  SE_POSTAL_CODE: "ZIPCODE",
  SE_PERSONNUMMER: "PERSONNUMMER",
  SE_SAMORDNINGSNUMMER: "PERSONNUMMER",
  CREDIT_CARD: "CARD",
}

/** Each system's own labels mapped to the shared gold types. */
export const TYPE_OF = {
  maskera: {
    NAMN: "PER",
    PLATS: "LOC",
    ADRESS: "ADDRESS",
    POSTNUMMER: "ZIPCODE",
    LAGENHETSNUMMER: "ADDRESS",
    ORGANISATION: "ORG",
    EPOST: "EMAIL",
    TELEFON: "PHONE",
    PERSONNUMMER: "PERSONNUMMER",
    SAMORDNINGSNUMMER: "PERSONNUMMER",
    KORTNUMMER: "CARD",
  },
  presidio: PRESIDIO_LABEL_MAP,
  "presidio-a-spacy": PRESIDIO_LABEL_MAP,
  "presidio-b-spacy-se": PRESIDIO_LABEL_MAP,
  "presidio-c-kb-bert-hbg": PRESIDIO_LABEL_MAP,
  "presidio-d-combined": PRESIDIO_LABEL_MAP,
  "openai-privacy-filter": {
    private_person: "PER",
    private_address: "ADDRESS",
    private_email: "EMAIL",
    private_phone: "PHONE",
    account_number: "CARD",
  },
  "swedish-pii": {
    PER_FIRST: "PER",
    PER_LAST: "PER",
    SE_STREET_ADDRESS: "ADDRESS",
    SE_POSTAL_CODE: "ZIPCODE",
    SE_CITY: "LOC",
    EMAIL_ADDRESS: "EMAIL",
    PHONE_NUMBER: "PHONE",
  },
}

/** Gold types that also accept a detection mapped to another type. */
export const ALSO_ACCEPTS = {
  LOC: ["ADDRESS"],
  ADDRESS: ["LOC", "ZIPCODE"],
  ZIPCODE: ["ADDRESS"],
}

/** Dataset licenses and whether publishing benchmark metrics is allowed. */
export const DATASET_LICENSES = {
  "suc3-test-cased": {
    dataset: "SUC 3.0 (KBLab/sucx3_ner)",
    license:
      "CC BY 4.0 (KBLab HF conversion; original Sprakbanken SUC 3.0 uses an individual research license)",
    url: "https://huggingface.co/datasets/KBLab/sucx3_ner",
    allowsPublishingResults: true,
    notes:
      "Attribution required under CC BY 4.0; raw corpus sentences are not checked into git. Both spaCy sv_core_news_lg and KB/bert-base-swedish-cased-ner are fine-tuned on SUC 3.0, so SUC 3.0 is excluded from the main headline.",
  },
  "suc3-test-lower": {
    dataset: "SUC 3.0 lowercased (KBLab/sucx3_ner)",
    license: "CC BY 4.0 (derived from KBLab/sucx3_ner test split)",
    url: "https://huggingface.co/datasets/KBLab/sucx3_ner",
    allowsPublishingResults: true,
    notes:
      "Same sentences as suc3-test-cased forced to lowercase; reported separately from the main headline.",
  },
  "sic2-sv": {
    dataset: "SIC2 - Stockholm Internet Corpus v2 (Sprakbanken Text, DOI 10.23695/se5f-d274)",
    license:
      "CC BY 4.0 (Sprakbanken XML distribution metadata; original SIC2 README cites CC BY-SA 3.0 Unported)",
    url: "https://spraakbanken.gu.se/resurser/sic2",
    allowsPublishingResults: true,
    notes:
      "Attribution required; aggregate benchmark metrics are not corpus redistributions and may be published freely.",
  },
  "multiconer-sv": {
    dataset: "MultiCoNER v2 Swedish test split (MultiCoNER/multiconer_v2)",
    license: "CC BY 4.0",
    url: "https://huggingface.co/datasets/MultiCoNER/multiconer_v2",
    allowsPublishingResults: true,
    notes: "Attribution required; publishing aggregate evaluation results is permitted.",
  },
  "ai4privacy-sv": {
    dataset: "ai4privacy OpenPII 1.5M validation split (ai4privacy/pii-masking-openpii-1.5m)",
    license: "CC BY 4.0 (Ai4Privacy / Ai Suisse SA, synthetic PII only)",
    url: "https://huggingface.co/datasets/ai4privacy/pii-masking-openpii-1.5m",
    allowsPublishingResults: true,
    notes:
      "Explicitly permits research, commercial use, redistribution and modification with attribution to Ai4Privacy / Ai Suisse SA.",
  },
}

const overlaps = (a, b) => Math.max(a.start, b.start) < Math.min(a.end, b.end)

export function typeOf(system, label) {
  const table = TYPE_OF[system] ?? (system.startsWith("presidio-") ? PRESIDIO_LABEL_MAP : {})
  if (table[label]) return table[label]
  if (system === "swedish-pii" && /^SE_(PERSONAL_IDENTITY|COORDINATION)_NUMBER/.test(label)) {
    return "PERSONNUMMER"
  }
  if (system === "swedish-pii" && /_CREDIT_CARD$/.test(label)) return "CARD"
  return null
}

/**
 * Join a system's detections of the same mapped type that touch or are
 * separated only by spaces (swedish-pii splits "Anna Andersson" into a first
 * and a last name). Applied to every system alike, so one name is one
 * detection whoever found it.
 */
export function mergeAdjacent(system, text, preds) {
  const sorted = [...preds].sort((a, b) => a.start - b.start)
  const out = []
  for (const p of sorted) {
    const last = out[out.length - 1]
    const type = typeOf(system, p.label)
    if (
      last &&
      type &&
      typeOf(system, last.label) === type &&
      p.start >= last.end &&
      text.slice(last.end, p.start).trim() === ""
    ) {
      last.end = Math.max(last.end, p.end)
    } else {
      out.push({ ...p })
    }
  }
  return out
}

/** Gold types marked with * have unreliable values; they score like the plain type. */
const baseType = (type) => type.replace(/\*$/, "")

export function prf(tp, fp, fn) {
  const p = tp + fp ? tp / (tp + fp) : 0
  const r = tp + fn ? tp / (tp + fn) : 0
  const f = p + r ? (2 * p * r) / (p + r) : 0
  const pct = (x) => Math.round(x * 1000) / 10
  return { tp, fp, fn, precisionPct: pct(p), recallPct: pct(r), f1Pct: pct(f) }
}

/**
 * Score one system on one corpus. `rows` and `preds` are aligned by id.
 * `countCleanFp` adds typed detections in clean sentences to fp.
 */
export function scoreCorpus(system, rows, predsById, { countCleanFp = true } = {}) {
  const types = [...new Set(rows.flatMap((row) => row.gold.map((g) => g.type)))].sort()
  const typed = Object.fromEntries(
    types.map((t) => [t, { tp: 0, fp: 0, fn: 0, masked: 0, total: 0 }]),
  )
  let cleanTotal = 0
  let cleanAny = 0
  let cleanSpans = 0
  const cleanByLabel = {}
  for (const row of rows) {
    const preds = mergeAdjacent(system, row.text, predsById.get(row.id) ?? [])
    if (row.gold.length === 0 && row.clean !== false) {
      cleanTotal += 1
      if (preds.length) {
        cleanAny += 1
        cleanSpans += preds.length
        for (const p of preds) {
          cleanByLabel[p.label] = (cleanByLabel[p.label] ?? 0) + 1
        }
      }
      if (countCleanFp) {
        for (const t of types) {
          typed[t].fp += preds.filter((p) => typeOf(system, p.label) === baseType(t)).length
        }
      }
      continue
    }
    if (row.gold.length === 0) continue
    for (const t of types) {
      const base = baseType(t)
      const accepts = new Set([base, ...(ALSO_ACCEPTS[base] ?? [])])
      const typedPreds = preds.filter((p) => accepts.has(typeOf(system, p.label)))
      const own = preds.filter((p) => typeOf(system, p.label) === base)
      const matched = new Set()
      for (const g of row.gold.filter((x) => x.type === t)) {
        typed[t].total += 1
        if (preds.some((p) => overlaps(g, p))) typed[t].masked += 1
        const index = typedPreds.findIndex((p, i) => !matched.has(i) && overlaps(g, p))
        if (index >= 0) {
          typed[t].tp += 1
          matched.add(index)
        } else {
          typed[t].fn += 1
        }
      }
      // Unmatched detections of exactly this type count against precision.
      const matchedOwn = [...matched].filter((i) => own.includes(typedPreds[i])).length
      typed[t].fp += own.length - matchedOwn
    }
  }
  const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : null)
  return {
    texts: rows.length,
    byType: Object.fromEntries(
      types.map((t) => [
        t,
        {
          entities: typed[t].total,
          masked: typed[t].masked,
          ...prf(typed[t].tp, typed[t].fp, typed[t].fn),
          maskedRecallPct: pct(typed[t].masked, typed[t].total),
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

/**
 * Leak-free headline cells: excludes SUC 3.0 because both spaCy sv_core_news_lg
 * and KB/bert-base-swedish-cased-ner are fine-tuned on SUC 3.0.
 * Pools only ai4privacy-sv, multiconer-sv, and sic2-sv (11,057 Swedish texts).
 */
export const SUMMARY = {
  names: {
    corpora: ["multiconer-sv", "ai4privacy-sv", "sic2-sv"],
    types: ["PER"],
  },
  namesLowercase: { corpora: ["multiconer-sv"], types: ["PER"] },
  places: { corpora: ["ai4privacy-sv", "sic2-sv"], types: ["LOC"] },
  addresses: { corpora: ["ai4privacy-sv"], types: ["ADDRESS", "ZIPCODE"] },
}

export const OVER_MASKING_CORPORA = ["sic2-sv"]

/** Full pooled entity breakdown on the leak-free non-SUC corpora. */
export const ENTITY_BREAKDOWN = {
  person: { corpora: ["ai4privacy-sv", "multiconer-sv", "sic2-sv"], types: ["PER"] },
  personLowercase: { corpora: ["multiconer-sv"], types: ["PER"] },
  location: { corpora: ["ai4privacy-sv", "sic2-sv"], types: ["LOC"] },
  addressAndPostcode: { corpora: ["ai4privacy-sv"], types: ["ADDRESS", "ZIPCODE"] },
  address: { corpora: ["ai4privacy-sv"], types: ["ADDRESS"] },
  postcode: { corpora: ["ai4privacy-sv"], types: ["ZIPCODE"] },
  organization: { corpora: ["sic2-sv"], types: ["ORG"] },
  email: { corpora: ["ai4privacy-sv"], types: ["EMAIL"] },
  phone: { corpora: ["ai4privacy-sv"], types: ["PHONE*"] },
  personnummer: { corpora: ["ai4privacy-sv"], types: ["PERSONNUMMER*"] },
}

function poolCell(results, system, corpora, types) {
  let masked = 0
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
      total += m.entities ?? 0
      tp += m.tp ?? 0
      fp += m.fp ?? 0
      fn += m.fn ?? 0
    }
  }
  return {
    masked,
    total,
    maskedPct: total ? Math.round((masked / total) * 1000) / 10 : null,
    ...prf(tp, fp, fn),
  }
}

export function summarize(results) {
  const systems = [...new Set(Object.values(results).flatMap((bySystem) => Object.keys(bySystem)))]
  const summary = {}
  for (const system of systems) {
    summary[system] = {}
    for (const [cell, { corpora, types }] of Object.entries(SUMMARY)) {
      summary[system][cell] = poolCell(results, system, corpora, types)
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
        poolCell(results, system, corpora, types),
      ]),
    )
  }
  return summary
}

/** Separate SUC 3.0 summary (in-domain / trained-on for spaCy sv_core_news_lg and KB-BERT NER). */
export function summarizeSuc3(results) {
  const systems = [
    ...new Set(
      ["suc3-test-cased", "suc3-test-lower"].flatMap((c) => Object.keys(results[c] ?? {})),
    ),
  ]
  const out = {}
  for (const system of systems) {
    out[system] = {
      cased: results["suc3-test-cased"]?.[system] ?? null,
      lower: results["suc3-test-lower"]?.[system] ?? null,
    }
  }
  return out
}

function readJsonl(path) {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
}

function main() {
  const args = process.argv.slice(2)
  const flag = (name, fallback) => {
    const index = args.indexOf(name)
    return index >= 0 ? args[index + 1] : fallback
  }
  const corporaDir = resolve(repoRoot, flag("--corpora", "tmp/indep/corpora"))
  const predsDir = resolve(repoRoot, flag("--preds", "tmp/indep/preds"))
  const only = flag("--only", "")
  const systemsArg = flag("--systems", "")
  const systems = systemsArg
    ? systemsArg
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : readdirSync(predsDir)
        .filter((name) => !name.startsWith("."))
        .sort()
  const results = {}
  const corpora = {}
  const systemMeta = {}
  for (const system of systems) {
    const metaPath = resolve(predsDir, system, "meta.json")
    if (existsSync(metaPath)) {
      systemMeta[system] = JSON.parse(readFileSync(metaPath, "utf8"))
    }
  }
  for (const file of readdirSync(corporaDir)
    .filter((name) => name.endsWith(".jsonl"))
    .sort()) {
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
    for (const system of systems) {
      const path = resolve(predsDir, system, file)
      if (!existsSync(path)) continue
      const preds = new Map(readJsonl(path).map((r) => [r.id, r.preds]))
      results[corpus][system] = scoreCorpus(system, rows, preds)
    }
  }
  const payload = {
    leakagePolicy:
      "SUC 3.0 (suc3-test-cased and suc3-test-lower) is excluded from summary because both spaCy sv_core_news_lg and KB/bert-base-swedish-cased-ner are fine-tuned on SUC 3.0. SUC 3.0 is reported separately under suc3 and results.",
    labelMapping: {
      maskera: TYPE_OF.maskera,
      presidio: PRESIDIO_LABEL_MAP,
      alsoAccepts: ALSO_ACCEPTS,
    },
    datasetLicenses: DATASET_LICENSES,
    systemMeta,
    corpora,
    summary: summarize(results),
    suc3: summarizeSuc3(results),
    results,
  }
  const out = flag("--out", "")
  const json = `${JSON.stringify(payload, null, 2)}\n`
  if (out) writeFileSync(resolve(repoRoot, out), json)
  else process.stdout.write(json)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main()

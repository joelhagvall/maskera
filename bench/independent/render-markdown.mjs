#!/usr/bin/env node
/**
 * Render the independent-benchmark section of docs/BENCHMARKS.md from the
 * result file, so the report never carries a hand-copied number.
 *
 *   node bench/independent/render-markdown.mjs          # rewrite the section
 *   node bench/independent/render-markdown.mjs --check  # exit 1 on drift
 *
 * scripts/check-benchmark-sync.mjs runs the same comparison on every build.
 */

import { readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"

const repoRoot = fileURLToPath(new URL("../../", import.meta.url))
export const START = "<!-- independent-benchmark:start -->"
export const END = "<!-- independent-benchmark:end -->"

const NAMES = {
  maskera: "Maskera v28 (q4)",
  "presidio-a-spacy": "Presidio A: spaCy sv_core_news_lg (baseline)",
  "presidio-b-spacy-se": "Presidio B: spaCy lg + built-in SE IDs",
  "presidio-c-kb-bert-hbg": "Presidio C: KB-BERT NER (helsingborg-stad config)",
  "presidio-d-combined": "Presidio D: KB-BERT + spaCy lg + SE rules",
  "swedish-pii": "swedish-pii 1.2.0",
  "openai-privacy-filter": "OpenAI Privacy Filter (q4 ONNX)",
}
const ORDER = [
  "maskera",
  "presidio-c-kb-bert-hbg",
  "presidio-d-combined",
  "presidio-b-spacy-se",
  "presidio-a-spacy",
  "swedish-pii",
  "openai-privacy-filter",
]
const PRESIDIO_COMPARE_ORDER = [
  "maskera",
  "presidio-a-spacy",
  "presidio-b-spacy-se",
  "presidio-c-kb-bert-hbg",
  "presidio-d-combined",
]
const CELLS = [
  ["names", "Names"],
  ["namesLowercase", "Lowercase names"],
  ["places", "Places"],
  ["addresses", "Street addresses + postcodes"],
]
const ENTITY_ROWS = [
  ["person", "Person name (PER, non-SUC)"],
  ["personLowercase", "Lowercase person name (MultiCoNER)"],
  ["location", "Location (LOC, non-SUC)"],
  ["addressAndPostcode", "Street address + postcode (ai4privacy)"],
  ["address", "Street address only (ADDRESS)"],
  ["postcode", "Postcode only (ZIPCODE)"],
  ["organization", "Organization (ORG, SIC2, n=21)"],
  ["email", "Email (ai4privacy)"],
  ["phone", "Phone (ai4privacy, synthetic formats*)"],
  ["personnummer", "Personnummer (ai4privacy, synthetic formats*)"],
]
const CORPUS_TITLES = {
  "ai4privacy-sv": "ai4privacy openpii, Swedish validation rows",
  "multiconer-sv": "MultiCoNER v2 Swedish test split (persons only, lowercase)",
  "sic2-sv": "SIC2 Swedish blogs (Språkbanken Text)",
  "suc3-test-cased": "SUC 3.0 test split, normal casing (separate: in-domain for Presidio models)",
  "suc3-test-lower": "SUC 3.0 test split, lowercased (separate: in-domain for Presidio models)",
}
const CORPUS_ORDER = [
  "ai4privacy-sv",
  "multiconer-sv",
  "sic2-sv",
  "suc3-test-cased",
  "suc3-test-lower",
]

const pct = (x) => (x == null ? "not measured" : `${x.toFixed(1)}%`)
const count = (n) => n.toLocaleString("en-US")
const fmtMs = (meta) =>
  meta?.latency?.meanMs != null
    ? `${meta.latency.meanMs.toFixed(1)} ms (${meta.latency.medianMs.toFixed(1)} ms p50)`
    : "n/a"
const fmtSize = (meta) =>
  meta?.modelSize?.sizeMb != null ? `${meta.modelSize.sizeMb.toFixed(1)} MB` : "n/a"

export function renderSection(result) {
  const lines = [START, "", "## Independent Swedish benchmark (what maskera.dev shows)", ""]
  lines.push(
    "Measured 2026-12-09 on CPU (Apple M4 Pro, 24 GB RAM, macOS), on Swedish text",
    "that neither Maskera nor its developer wrote, and that is not in Maskera's",
    "training (v28 trains only on `training/generate_data.mjs` output). Every",
    "system ran on the exact same splits, seed (`seed=42`) and label normalization",
    "(`bench/independent/score.mjs`). Maskera was measured again on 2026-12-23 with",
    "the current packages.",
    "",
    "**Data-leakage policy:** both spaCy `sv_core_news_lg` (3.8.0) and",
    "`KB/bert-base-swedish-cased-ner` (fine-tuned by KBLab on SUC 3.0) were",
    "trained on SUC 3.0. Therefore **SUC 3.0 is excluded from the headline table",
    "below and reported separately**. The headline pools only the three leak-free",
    "non-SUC corpora: `ai4privacy-sv` (8,248 texts), `multiconer-sv` (2,000 texts),",
    "and `sic2-sv` (809 texts) = **11,057 Swedish texts**. **Hidden** means the",
    "value is overlapped by any detection, whatever its label; typed Precision,",
    "Recall and F1 are reported per entity below.",
    "",
    "### Leak-free headline (11,057 non-SUC Swedish texts)",
    "",
    "| System | Model size | CPU latency (mean / p50) | Names | Lowercase names | Places | Street addresses + postcodes | Entity-free SIC2 sentences with a hit |",
    "|---|---|---|---|---|---|---|---|",
  )
  for (const system of ORDER) {
    const s = result.summary[system]
    if (!s) continue
    const meta = result.systemMeta?.[system]
    const cells = CELLS.map(([key]) => {
      const c = s[key]
      return c ? `${pct(c.maskedPct)} (${count(c.masked)}/${count(c.total)})` : "not measured"
    })
    const over = s.overMasking
      ? `${pct(s.overMasking.pct)} (${count(s.overMasking.withDetection)}/${count(s.overMasking.sentences)})`
      : "not measured"
    const name = system === "maskera" ? `**${NAMES[system]}**` : NAMES[system]
    lines.push(`| ${name} | ${fmtSize(meta)} | ${fmtMs(meta)} | ${cells.join(" | ")} | ${over} |`)
  }

  lines.push(
    "",
    "### Per-entity Precision / Recall / F1 and hidden share (Maskera v28 vs Presidio A-D, non-SUC)",
    "",
    "All four Presidio configurations run pinned `presidio-analyzer==2.2.366` and",
    "`presidio-anonymizer==2.2.366` (reproduce with `pnpm bench:presidio`; machine",
    "JSON in [`docs/benchmark-presidio-v28.json`](benchmark-presidio-v28.json)).",
    "",
    "| Entity type (n) | System | Precision | Recall | F1 | Hidden (any label) |",
    "|---|---|---:|---:|---:|---:|",
  )
  for (const [key, label] of ENTITY_ROWS) {
    for (const system of PRESIDIO_COMPARE_ORDER) {
      const c = result.summary[system]?.byEntity?.[key]
      if (!c) continue
      const name = system === "maskera" ? `**${NAMES[system]}**` : NAMES[system]
      lines.push(
        `| ${label} (${count(c.total)}) | ${name} | ${pct(c.precisionPct)} | ${pct(c.recallPct)} | ${pct(c.f1Pct)} | ${pct(c.maskedPct)} |`,
      )
    }
  }

  lines.push(
    "",
    "### SUC 3.0 reported separately (in-domain / trained-on for spaCy `sv_core_news_lg` and `KB/bert-base-swedish-cased-ner`)",
    "",
    "12,923 sentences (`KBLab/sucx3_ner` test split, normal casing and forced",
    "lowercase; 2,307 PER, 1,327 LOC, 461 ORG, 10,161 entity-free sentences).",
    "Both spaCy `sv_core_news_lg` and `KB/bert-base-swedish-cased-ner` were",
    "fine-tuned on SUC 3.0. Maskera's base model `KBLab/bert-base-swedish-cased`",
    "was pretrained unsupervised on broad Swedish text and never trained on SUC",
    "labels.",
    "",
    "| Casing | System | PER P / R / F1 (hidden) | LOC P / R / F1 (hidden) | ORG P / R / F1 (hidden) | Entity-free FP (10,161) |",
    "|---|---|---|---|---|---|",
  )
  for (const [variant, label] of [
    ["cased", "Normal casing"],
    ["lower", "Lowercased"],
  ]) {
    for (const system of PRESIDIO_COMPARE_ORDER) {
      const s = result.suc3?.[system]?.[variant]
      if (!s) continue
      const fmtType = (t) => {
        const m = s.byType[t]
        return `${pct(m.precisionPct)} / ${pct(m.recallPct)} / ${pct(m.f1Pct)} (${pct(m.maskedRecallPct)})`
      }
      const clean = s.clean
        ? `${pct(s.clean.withDetectionPct)} (${count(s.clean.withDetection)}/${count(s.clean.sentences)})`
        : "n/a"
      const name = system === "maskera" ? `**${NAMES[system]}**` : NAMES[system]
      lines.push(
        `| ${label} | ${name} | ${fmtType("PER")} | ${fmtType("LOC")} | ${fmtType("ORG")} | ${clean} |`,
      )
    }
  }

  lines.push("", "### Per corpus (hidden share and typed F1)", "")
  for (const corpus of CORPUS_ORDER) {
    const bySystem = result.results[corpus]
    if (!bySystem) continue
    const meta = result.corpora[corpus]
    const types = Object.keys(Object.values(bySystem)[0]?.byType ?? {})
    lines.push(
      `**${CORPUS_TITLES[corpus] ?? corpus}**: ${count(meta.texts)} texts, ${count(meta.goldSpans)} gold spans, sha256 \`${meta.sha256}\``,
      "",
      `| System | ${types.map((t) => `${t} hidden / F1`).join(" | ")} |`,
      `|---|${types.map(() => "---").join("|")}|`,
    )
    for (const system of ORDER) {
      const m = bySystem[system]
      if (!m) continue
      const cells = types.map(
        (t) => `${pct(m.byType[t].maskedRecallPct)} / ${pct(m.byType[t].f1Pct)}`,
      )
      lines.push(`| ${NAMES[system]} | ${cells.join(" | ")} |`)
    }
    lines.push("")
  }

  lines.push(
    "### Entity label normalization (Maskera vs Presidio)",
    "",
    "| Shared gold type | Maskera labels | Presidio labels (A-D) | Symmetric cross-accept (`ALSO_ACCEPTS`) |",
    "|---|---|---|---|",
    "| `PER` | `NAMN` | `PERSON` | none |",
    "| `LOC` | `PLATS` | `LOCATION` | `ADDRESS` |",
    "| `ADDRESS` | `ADRESS`, `LAGENHETSNUMMER` | *(none; street addresses tagged `LOCATION`)* | `LOC`, `ZIPCODE` |",
    "| `ZIPCODE` | `POSTNUMMER` | `SE_POSTAL_CODE` (configs C & D) | `ADDRESS` |",
    "| `ORG` | `ORGANISATION` | `ORGANIZATION` | none |",
    "| `EMAIL` | `EPOST` | `EMAIL_ADDRESS` | none |",
    "| `PHONE` | `TELEFON` | `PHONE_NUMBER`, `SE_PHONE_NUMBER` (configs C & D) | none |",
    "| `PERSONNUMMER` | `PERSONNUMMER`, `SAMORDNINGSNUMMER` | `SE_PERSONNUMMER` (B, C, D), `SE_SAMORDNINGSNUMMER` (C) | none |",
    "| `CARD` | `KORTNUMMER` | `CREDIT_CARD` | none |",
    "",
    "### Dataset licenses and publication rights",
    "",
    "| Dataset | License | Publishing aggregate results allowed? | Notes |",
    "|---|---|---|---|",
    "| **SUC 3.0** (`KBLab/sucx3_ner`) | CC BY 4.0 (KBLab HF conversion; original Språkbanken distribution uses an individual research license) | Yes (with attribution) | Raw corpus text is not committed; excluded from main headline due to Presidio training overlap. |",
    "| **SIC2** (Stockholm Internet Corpus v2, Språkbanken Text, DOI `10.23695/se5f-d274`) | CC BY 4.0 (Språkbanken XML metadata; original SIC2 README cites CC BY-SA 3.0 Unported) | Yes (with attribution) | Informal Swedish blogs; aggregate evaluation metrics are not corpus redistributions. |",
    "| **MultiCoNER v2** (`MultiCoNER/multiconer_v2`) | CC BY 4.0 | Yes (with attribution) | Swedish test split (all lowercase, persons only, `seed=42` 2,000-text sample). |",
    "| **ai4privacy OpenPII 1.5M** (`ai4privacy/pii-masking-openpii-1.5m`) | CC BY 4.0 (Ai4Privacy / Ai Suisse SA) | Yes (with attribution) | Explicitly allows research and commercial use; synthetic PII only. |",
    "",
    "Notes:",
    "",
    "- **Presidio configurations:** A = `sv_core_news_lg` 3.8.0 with default predefined `sv` recognizers; B = A + built-in Luhn-validated `SePersonnummerRecognizer` and `SeOrganisationsnummerRecognizer` (added in 2.2.363, disabled by default); C = `TransformersNlpEngine` with `KB/bert-base-swedish-cased-ner` (`5226665bfceabcfe48ed424744c4b89e7731a2ad`) + `sv_core_news_sm` + exact `github.com/helsingborg-stad/presidio-config` (`nlp_config.yaml`, `recognizers.yaml`, `analyzer_config.yaml`); D = KB-BERT with full compound SUC tag mapping (`ORG/PRS`, `LOC/PRS`, `PRS/WRK`, `LOC/ORG`, `OBJ/ORG`) + `sv_core_news_lg` fallback NER + built-in Luhn Swedish IDs + `PhoneRecognizer(regions=SE,US,GB,DE)` + Helsingborg Swedish phone/postal/bankgiro patterns, without `DateRecognizer`.",
    "- **Address vs Location precision note:** Presidio has no `ADDRESS` entity label and tags street addresses as `LOCATION`. Because `ALSO_ACCEPTS` credits `LOCATION` hits on gold `ADDRESS` spans, Presidio receives full recall on `ADDRESS` (and reads 100.0% `ADDRESS`-only precision since it emits no `ADDRESS` label), while those same street-address `LOCATION` spans count as unmatched `LOC` spans on `ai4privacy-sv`, lowering Presidio's `LOC` precision.",
    "- **Latency measurement:** single-process sequential CPU inference on Apple M4 Pro (24 GB RAM, macOS) over the same deterministic 400-text stratified sample (`seed42`, 100 texts each from `ai4privacy-sv`, `multiconer-sv`, `sic2-sv`, `suc3-test-cased`, after 10 warmup texts, `torch.set_num_threads(1)`).",
    "- **KB-BERT base vs NER:** Maskera's base model `KBLab/bert-base-swedish-cased` was pretrained unsupervised on broad Swedish text and never saw SUC NER labels, whereas `KB/bert-base-swedish-cased-ner` (Presidio C & D) was fine-tuned on SUC 3.0.",
    "- **MultiCoNER v2** scores persons only: its place and organisation labels mark common words and the split injects typos.",
    "- **ai4privacy types marked `*`** (`PHONE*`, `PERSONNUMMER*`, `CARD*`) hold many synthetic values that are not valid Swedish formats or Luhn checksums; unvalidated regexes (like Presidio C's `SwedishPersonnummerRecognizer`) therefore score higher on `PERSONNUMMER*` than strict Luhn validators (Presidio B/D), while rejecting non-Swedish phone formats lowers Presidio C's `PHONE*` recall.",
    "- **SIC2** excludes sentences with any other `<name>` type (work, animal, product, time) from the entity-free over-masking count (639 clean sentences).",
    "- Adjacent detections of the same mapped type are merged for every system (`swedish-pii` splits first and last names).",
    "- Reproduce the full Presidio A-D comparison from scratch with `pnpm bench:presidio`.",
    "- The author-written suites below remain internal release gates and are not shown on maskera.dev.",
    "",
    END,
  )
  return lines.join("\n")
}

export function replaceSection(markdown, section) {
  const start = markdown.indexOf(START)
  const end = markdown.indexOf(END)
  if (start < 0 || end < 0)
    throw new Error("independent-benchmark markers missing in BENCHMARKS.md")
  return markdown.slice(0, start) + section + markdown.slice(end + END.length)
}

function main() {
  const result = JSON.parse(
    readFileSync(resolve(repoRoot, "docs/benchmark-independent-v28.json"), "utf8"),
  )
  const path = resolve(repoRoot, "docs/BENCHMARKS.md")
  const markdown = readFileSync(path, "utf8")
  const next = replaceSection(markdown, renderSection(result))
  if (process.argv.includes("--check")) {
    if (next !== markdown) {
      console.error(
        "docs/BENCHMARKS.md independent section is stale: run node bench/independent/render-markdown.mjs",
      )
      process.exit(1)
    }
    return
  }
  writeFileSync(path, next)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main()

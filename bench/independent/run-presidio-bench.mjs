#!/usr/bin/env node
/**
 * Single-command reproducible Swedish Presidio benchmark (Maskera v28 vs
 * Microsoft Presidio 2.2.366 in configurations A, B, C, and D).
 *
 * Reproduces everything from scratch:
 *   1. Builds the pinned Swedish corpora if missing (tmp/indep/corpora/*.jsonl).
 *   2. Runs Maskera v28 (published q4 ONNX + rules, CPU) with shared latency sample.
 *   3. Runs Presidio 2.2.366 in all 4 configurations (A: spaCy lg baseline,
 *      B: spaCy lg + built-in Swedish ID recognizers, C: TransformersNlpEngine
 *      with KB/bert-base-swedish-cased-ner matching helsingborg-stad/presidio-config,
 *      D: combined KB-BERT + spaCy lg + built-in Luhn Swedish IDs + SE phone/postal).
 *   4. Scores all systems with one rule set (SUC 3.0 excluded from headline and
 *      reported separately) and writes JSON results to docs/benchmark-presidio-v28.json
 *      (or --out <path>).
 *
 * Run:
 *   pnpm bench:presidio
 *   node bench/independent/run-presidio-bench.mjs [--skip-build] [--workers 6] [--out docs/benchmark-presidio-v28.json]
 */

import { execFileSync } from "node:child_process"
import { existsSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"

const repoRoot = fileURLToPath(new URL("../../", import.meta.url))
const args = process.argv.slice(2)
const flag = (name, fallback) => {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : fallback
}
const hasFlag = (name) => args.includes(name)

const pythonBin = resolve(repoRoot, "bench/.venv/bin/python")
if (!existsSync(pythonBin)) {
  console.error(
    "Missing bench/.venv. Create it with:\n" +
      "  uv venv -p python3.13 bench/.venv\n" +
      "  uv pip install -p bench/.venv/bin/python -r bench/independent/requirements.txt",
  )
  process.exit(1)
}

const corpora = [
  "tmp/indep/corpora/ai4privacy-sv.jsonl",
  "tmp/indep/corpora/multiconer-sv.jsonl",
  "tmp/indep/corpora/sic2-sv.jsonl",
  "tmp/indep/corpora/suc3-test-cased.jsonl",
  "tmp/indep/corpora/suc3-test-lower.jsonl",
]

const run = (cmd, cmdArgs) => {
  console.log(`\n$ ${cmd} ${cmdArgs.join(" ")}`)
  execFileSync(cmd, cmdArgs, { cwd: repoRoot, stdio: "inherit" })
}

const missingCorpora = corpora.filter((file) => !existsSync(resolve(repoRoot, file)))
if (!hasFlag("--skip-build") && missingCorpora.length > 0) {
  run(pythonBin, ["bench/independent/build_corpora.py"])
}

if (!existsSync(resolve(repoRoot, "packages/ner/dist/index.js"))) {
  run("pnpm", ["-C", "packages/core", "build"])
  run("pnpm", ["-C", "packages/ner", "build"])
}

if (!hasFlag("--skip-maskera")) {
  run("node", ["bench/independent/run-maskera.mjs", ...corpora])
}

const workers = flag("--workers", "")
const presidioArgs = ["bench/independent/run_presidio_configs.py", ...corpora]
if (workers) presidioArgs.push("--workers", workers)
run(pythonBin, presidioArgs)

const outJson = flag("--out", "docs/benchmark-presidio-v28.json")
const systems = [
  "maskera",
  "presidio-a-spacy",
  "presidio-b-spacy-se",
  "presidio-c-kb-bert-hbg",
  "presidio-d-combined",
].join(",")
run("node", ["bench/independent/score.mjs", "--systems", systems, "--out", outJson])
console.log(`\nWrote Presidio benchmark results to ${outJson}`)

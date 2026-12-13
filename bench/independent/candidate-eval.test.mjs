import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import {
  alignPredictions,
  isFullyCovered,
  METRIC_VERSION,
  mergeMetaFiles,
  resolveCandidateModelSize,
  scoreCandidateCorpus,
  summarizeCandidate,
} from "./candidate-eval.mjs"

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url))
const row = (id, text, gold, clean = gold.length === 0) => ({ id, text, gold, clean })

test("resolveCandidateModelSize inspects actual candidate ONNX weights instead of demo metadata", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "maskera-cand-size-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const onnxDir = join(dir, "student-test-onnx", "onnx")
  mkdirSync(onnxDir, { recursive: true })
  writeFileSync(join(onnxDir, "model_q4.onnx"), Buffer.alloc(4321, 7))

  const demoFallback = { directory: "maskera-sv-ner-v28", onnxBytes: 67_764_132 }
  const info = resolveCandidateModelSize(dir, "student-test-onnx", "q4", demoFallback)
  assert.equal(info.bytes, 4321)
  assert.equal(info.onnxFile, "model_q4.onnx")
  assert.match(info.onnxSha256, /^[0-9a-f]{64}$/)
  assert.equal(info.components["student-test-onnx"], 4321)

  assert.throws(
    () => resolveCandidateModelSize(dir, "missing-candidate", "q4", demoFallback),
    /Could not locate ONNX weights/,
  )
})

test("mergeMetaFiles combines parallel worker meta fragments cleanly without races", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "maskera-meta-merge-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  writeFileSync(
    join(dir, "meta-sic2-sv.json"),
    JSON.stringify({
      system: "maskera",
      model: "student-test-onnx",
      latency: { sampleTexts: 100, meanMs: 8.1 },
      corpusTimings: { "sic2-sv": { texts: 1000, wallSec: 4.2, workers: 1 } },
    }),
  )
  writeFileSync(
    join(dir, "meta-ai4privacy-sv.json"),
    JSON.stringify({
      system: "maskera",
      model: "student-test-onnx",
      latency: { sampleTexts: 200, meanMs: 7.4 },
      corpusTimings: { "ai4privacy-sv": { texts: 2000, wallSec: 9.5, workers: 1 } },
    }),
  )

  const merged = mergeMetaFiles(dir)
  assert.equal(merged.mergedWorkers, 2)
  assert.equal(merged.latency.sampleTexts, 300)
  assert.deepEqual(Object.keys(merged.latency.byCorpus), ["ai4privacy-sv", "sic2-sv"])
  assert.deepEqual(Object.keys(merged.corpusTimings), ["ai4privacy-sv", "sic2-sv"])
  assert.equal(existsSync(join(dir, "meta.json")), true)
  assert.equal(existsSync(join(dir, "meta-sic2-sv.json")), false)
  assert.equal(existsSync(join(dir, "meta-ai4privacy-sv.json")), false)
  const onDisk = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8"))
  assert.equal(onDisk.corpusTimings["sic2-sv"].texts, 1000)

  // Mixed model hashes must throw instead of silently merging under the first model
  const mismatchDir = mkdtempSync(join(tmpdir(), "maskera-meta-mismatch-"))
  t.after(() => rmSync(mismatchDir, { recursive: true, force: true }))
  writeFileSync(
    join(mismatchDir, "meta-a.json"),
    JSON.stringify({
      system: "maskera",
      model: "m1",
      dtype: "q4",
      modelSize: { onnxSha256: "aaa" },
      corpusTimings: { a: { texts: 1 } },
    }),
  )
  writeFileSync(
    join(mismatchDir, "meta-b.json"),
    JSON.stringify({
      system: "maskera",
      model: "m1",
      dtype: "q4",
      modelSize: { onnxSha256: "bbb" },
      corpusTimings: { b: { texts: 1 } },
    }),
  )
  assert.throws(() => mergeMetaFiles(mismatchDir), /mismatched ONNX SHA-256/)
})

test("candidate-eval CLI --merge-meta merges worker meta files via subprocess", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "maskera-meta-cli-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(
    join(dir, "meta-a.json"),
    JSON.stringify({ system: "maskera", corpusTimings: { a: { texts: 5 } } }),
  )
  writeFileSync(
    join(dir, "meta-b.json"),
    JSON.stringify({ system: "maskera", corpusTimings: { b: { texts: 7 } } }),
  )
  const res = spawnSync(
    "node",
    [join(REPO_ROOT, "bench/independent/candidate-eval.mjs"), "--merge-meta", dir],
    { encoding: "utf8" },
  )
  assert.equal(res.status, 0, res.stderr)
  const merged = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8"))
  assert.equal(merged.mergedWorkers, 2)
  assert.equal(merged.corpusTimings.a.texts, 5)
  assert.equal(merged.corpusTimings.b.texts, 7)
})

test("full non-whitespace coverage separates partial hits from fully protected values", () => {
  assert.equal(METRIC_VERSION, "2026-12-non-suc-v2")
  const text = "Kontakta Anna Lindqvist på Provgatan 12B."
  const goldName = { start: 9, end: 23, type: "PER" }
  const goldAddr = { start: 27, end: 40, type: "ADDRESS" }

  assert.equal(isFullyCovered(text, goldName, [{ start: 9, end: 13 }]), false)
  assert.equal(
    isFullyCovered(text, goldName, [
      { start: 9, end: 13 },
      { start: 14, end: 23 },
    ]),
    true,
  )

  const rows = [row("d1", text, [goldName, goldAddr])]
  const preds = [
    [
      { start: 9, end: 13, label: "NAMN" },
      { start: 27, end: 40, label: "ADRESS" },
    ],
  ]
  const scored = scoreCandidateCorpus("maskera", rows, preds)
  assert.equal(scored.byType.PER.masked, 1)
  assert.equal(scored.byType.PER.fullMasked, 0)
  assert.equal(scored.byType.PER.partialMasked, 1)
  assert.equal(scored.byType.PER.maskedRecallPct, 100)
  assert.equal(scored.byType.PER.fullMaskedRecallPct, 0)
  assert.equal(scored.byType.ADDRESS.fullMasked, 1)
  assert.equal(scored.byType.ADDRESS.fullMaskedRecallPct, 100)
  assert.equal(scored.docsWithGold, 1)
  assert.equal(scored.docsWithAnyLeak, 1)
  assert.equal(scored.docLeakPct, 100)

  const summary = summarizeCandidate({
    "multiconer-sv": { maskera: scored },
    "ai4privacy-sv": { maskera: scored },
    "sic2-sv": {
      maskera: {
        ...scored,
        clean: { sentences: 10, withDetection: 1, withDetectionPct: 10 },
      },
    },
  })
  assert.equal(summary.maskera.names.maskedPct, 100)
  assert.equal(summary.maskera.names.fullMaskedPct, 0)
  assert.equal(summary.maskera.names.partialMasked, 3)
})

test("alignPredictions preserves duplicate IDs by occurrence and reports completeness", () => {
  const rows = [
    row("dup-1", "Anna bor här", [{ start: 0, end: 4, type: "PER" }]),
    row("dup-1", "Erik bor där", [{ start: 0, end: 4, type: "PER" }]),
    row("uniq-2", "Bo ringer", [{ start: 0, end: 2, type: "PER" }]),
  ]
  const predRows = [
    { id: "dup-1", preds: [{ start: 0, end: 4, label: "NAMN" }] },
    { id: "dup-1", preds: [] },
    { id: "uniq-2", preds: [{ start: 0, end: 2, label: "NAMN" }] },
  ]
  const { aligned, completeness } = alignPredictions(rows, predRows)
  assert.equal(completeness.complete, true)
  assert.equal(completeness.duplicateRowIds, 1)
  assert.equal(completeness.duplicatePredIds, 1)
  assert.equal(completeness.missingPredRows, 0)
  assert.equal(completeness.extraPredRows, 0)

  const scored = scoreCandidateCorpus("maskera", rows, aligned)
  assert.equal(scored.byType.PER.masked, 2)
  assert.equal(scored.byType.PER.fullMasked, 2)
  assert.equal(scored.byType.PER.missed, 1)

  const incomplete = alignPredictions(rows, [predRows[0], { id: "ghost", preds: [] }])
  assert.equal(incomplete.completeness.complete, false)
  assert.equal(incomplete.completeness.missingPredRows, 2)
  assert.equal(incomplete.completeness.extraPredRows, 1)

  // Empty row list or malformed prediction row without `preds` array must be incomplete
  assert.equal(alignPredictions([], []).completeness.complete, false)
  const malformed = alignPredictions([rows[0]], [{ id: "dup-1" }])
  assert.equal(malformed.completeness.complete, false)
  assert.equal(malformed.completeness.malformedPredRows, 1)

  // Out-of-bounds gold span must fail closed instead of silently reporting false coverage
  assert.throws(
    () => isFullyCovered("Hej", { start: 0, end: 10 }, [{ start: 0, end: 3 }]),
    /Invalid UTF-16 gold bounds/,
  )

  // Out-of-bounds prediction [-5, 100] on 4-char text must yield complete=false and 0% coverage
  const oobRows = [row("o1", "Anna", [{ start: 0, end: 4, type: "PER" }])]
  const oobPreds = [{ id: "o1", preds: [{ start: -5, end: 100, label: "NAMN" }] }]
  const oobAligned = alignPredictions(oobRows, oobPreds)
  assert.equal(oobAligned.completeness.complete, false)
  assert.equal(oobAligned.completeness.invalidPredSpans, 1)
  assert.equal(isFullyCovered("Anna", { start: 0, end: 4 }, [{ start: -5, end: 100 }]), false)
  assert.equal(
    scoreCandidateCorpus("maskera", oobRows, oobAligned.aligned).byType.PER.fullMasked,
    0,
  )
})

test("candidate-eval CLI --score writes metricVersion, completeness, and fullMaskedPct", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "maskera-cand-cli-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  mkdirSync(join(dir, "corpora"), { recursive: true })
  mkdirSync(join(dir, "preds/maskera"), { recursive: true })
  // Loose non-directory file in preds/ must be ignored rather than treated as a system
  writeFileSync(join(dir, "preds/README.txt"), "ignore me\n")
  const corpusRow = `${JSON.stringify(row("c1", "Anna Lindqvist", [{ start: 0, end: 14, type: "PER" }]))}\n`
  const predRow = `${JSON.stringify({ id: "c1", preds: [{ start: 0, end: 4, label: "NAMN" }] })}\n`
  for (const name of ["ai4privacy-sv", "multiconer-sv", "sic2-sv"]) {
    writeFileSync(join(dir, "corpora", `${name}.jsonl`), corpusRow)
    writeFileSync(join(dir, "preds/maskera", `${name}.jsonl`), predRow)
  }
  const outPath = join(dir, "score.json")
  const res = spawnSync(
    "node",
    [
      join(REPO_ROOT, "bench/independent/candidate-eval.mjs"),
      "--score",
      "--corpora",
      join(dir, "corpora"),
      "--preds",
      join(dir, "preds"),
      "--out",
      outPath,
    ],
    { encoding: "utf8" },
  )
  assert.equal(res.status, 0, res.stderr)
  const payload = JSON.parse(readFileSync(outPath, "utf8"))
  assert.equal(payload.metricVersion, METRIC_VERSION)
  assert.equal(payload.completeness.complete, true)
  assert.equal(payload.summary.maskera.names.maskedPct, 100)
  assert.equal(payload.summary.maskera.names.fullMaskedPct, 0)

  // Empty corpora dir or --only filter must yield complete=false
  const emptyDir = mkdtempSync(join(tmpdir(), "maskera-empty-score-"))
  t.after(() => rmSync(emptyDir, { recursive: true, force: true }))
  mkdirSync(join(emptyDir, "corpora"), { recursive: true })
  mkdirSync(join(emptyDir, "preds/maskera"), { recursive: true })
  const emptyOut = join(emptyDir, "score.json")
  const rEmpty = spawnSync(
    "node",
    [
      join(REPO_ROOT, "bench/independent/candidate-eval.mjs"),
      "--score",
      "--corpora",
      join(emptyDir, "corpora"),
      "--preds",
      join(emptyDir, "preds"),
      "--out",
      emptyOut,
    ],
    { encoding: "utf8" },
  )
  assert.equal(rEmpty.status, 0, rEmpty.stderr)
  assert.equal(JSON.parse(readFileSync(emptyOut, "utf8")).completeness.complete, false)

  const filteredOut = join(dir, "filtered.json")
  const rFiltered = spawnSync(
    "node",
    [
      join(REPO_ROOT, "bench/independent/candidate-eval.mjs"),
      "--score",
      "--corpora",
      join(dir, "corpora"),
      "--preds",
      join(dir, "preds"),
      "--only",
      "sic2",
      "--out",
      filteredOut,
    ],
    { encoding: "utf8" },
  )
  assert.equal(rFiltered.status, 0, rFiltered.stderr)
  assert.equal(JSON.parse(readFileSync(filteredOut, "utf8")).completeness.complete, false)
})

test("score_sealed.mjs and score_final_blind.mjs emit full-coverage and completeness metadata", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "maskera-tier34-cli-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  mkdirSync(join(dir, "corpora"), { recursive: true })
  mkdirSync(join(dir, "preds/maskera-cand"), { recursive: true })
  const corpusRows = [
    row("dup", "Anna Lindqvist", [{ start: 0, end: 14, type: "PER" }]),
    row("dup", "Erik Berg", [{ start: 0, end: 9, type: "PER" }]),
  ]
  const predRows = [
    { id: "dup", preds: [{ start: 0, end: 4, label: "NAMN" }] },
    { id: "dup", preds: [{ start: 0, end: 9, label: "NAMN" }] },
  ]
  writeFileSync(
    join(dir, "corpora/uner-sv-talbanken-cased.jsonl"),
    `${corpusRows.map((r) => JSON.stringify(r)).join("\n")}\n`,
  )
  writeFileSync(
    join(dir, "preds/maskera-cand/uner-sv-talbanken-cased.jsonl"),
    `${predRows.map((r) => JSON.stringify(r)).join("\n")}\n`,
  )

  const sealedOut = join(dir, "sealed.json")
  const rSealed = spawnSync(
    "node",
    [
      join(REPO_ROOT, "bench/independent/score_sealed.mjs"),
      "--corpora",
      join(dir, "corpora"),
      "--preds",
      join(dir, "preds"),
      "--out",
      sealedOut,
    ],
    { encoding: "utf8" },
  )
  assert.equal(rSealed.status, 0, rSealed.stderr)
  const sJson = JSON.parse(readFileSync(sealedOut, "utf8"))
  assert.equal(sJson.metricVersion, METRIC_VERSION)
  assert.equal(sJson.completeness.complete, true)
  assert.equal(sJson.summary["maskera-cand"].perCased.pct, 100)
  assert.equal(sJson.summary["maskera-cand"].perCased.fullPct, 50)

  const blindOut = join(dir, "blind.json")
  const rBlind = spawnSync(
    "node",
    [
      join(REPO_ROOT, "bench/independent/score_final_blind.mjs"),
      "--corpora",
      join(dir, "corpora"),
      "--preds",
      join(dir, "preds"),
      "--out",
      blindOut,
    ],
    { encoding: "utf8" },
  )
  assert.equal(rBlind.status, 0, rBlind.stderr)
  const bJson = JSON.parse(readFileSync(blindOut, "utf8"))
  assert.equal(bJson._meta.metricVersion, METRIC_VERSION)
  assert.equal(bJson._meta.completeness.complete, true)
  assert.equal(bJson["uner-sv-talbanken-cased"]["maskera-cand"].PER.pct, 100)
  assert.equal(bJson["uner-sv-talbanken-cased"]["maskera-cand"].PER.fullPct, 50)
  assert.equal(bJson["uner-sv-talbanken-cased"]["maskera-cand"].docLeak.pct, 50)
})

test("build_final_blind_v28.py fails closed when exclusion sources are missing or empty", (t) => {
  const emptyRepo = mkdtempSync(join(tmpdir(), "maskera-empty-excl-"))
  t.after(() => rmSync(emptyRepo, { recursive: true, force: true }))

  // Also create a second temp repo with all 8 paths present but empty 0-row files
  const zeroRowRepo = mkdtempSync(join(tmpdir(), "maskera-zero-excl-"))
  t.after(() => rmSync(zeroRowRepo, { recursive: true, force: true }))
  const filesToTouch = [
    "tmp/indep/corpora/ai4privacy-sv.jsonl",
    "tmp/indep/corpora/multiconer-sv.jsonl",
    "tmp/indep/corpora/sic2-sv.jsonl",
    "tmp/indep/corpora/suc3-test-cased.jsonl",
    "tmp/indep/corpora/suc3-test-lower.jsonl",
    "tmp/indep/sealed_corpora/uner-sv-talbanken-cased.jsonl",
    "tmp/indep/sealed_corpora/uner-sv-pud-cased.jsonl",
    "tmp/indep/sealed_corpora/wikiann-sv.jsonl",
    "tmp/indep/sealed_corpora/swener-1800.jsonl",
    "tmp/indep/sealed_corpora/swedish-medical-1177.jsonl",
    "tmp/indep/final_blind_corpora/swenerc-cased.jsonl",
    "tmp/indep/final_blind_corpora/swenerc-lower.jsonl",
    "tmp/indep/final_blind_corpora/lakartidningen-2k.jsonl",
    "tmp/indep/final_blind_v24_corpora/uner-talbanken-virgin-cased.jsonl",
    "tmp/indep/final_blind_v24_corpora/wikiann-virgin-sv.jsonl",
    "tmp/indep/final_blind_v24_corpora/lakartidningen-v24-2k.jsonl",
    "tmp/indep/final_blind_v24_corpora/med-wiki-1500.jsonl",
    "tmp/indep/final_blind_v25_corpora/suc3-dev-virgin-cased.jsonl",
    "tmp/indep/final_blind_v25_corpora/wikiann-v25-virgin-sv.jsonl",
    "tmp/indep/final_blind_v25_corpora/multiconer-v25-virgin-sv.jsonl",
    "tmp/indep/final_blind_v25_corpora/lakartidningen-v25-2k.jsonl",
    "tmp/indep/final_blind_v25_corpora/med-wiki-v25-1500.jsonl",
    "training/data/train.jsonl",
    "training/data/v28f_freeform_consensus.jsonl",
    "training/data/v28i_freeform_clean.jsonl",
  ]
  for (const rel of filesToTouch) {
    const abs = join(zeroRowRepo, rel)
    mkdirSync(join(abs, ".."), { recursive: true })
    writeFileSync(abs, "")
  }

  const pyCheck = spawnSync(
    "python3",
    [
      "-c",
      `
import importlib.util, sys, types
from pathlib import Path
spec = importlib.util.spec_from_file_location("b", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
sys.modules.setdefault("pyarrow", types.ModuleType("pyarrow"))
sys.modules.setdefault("pyarrow.parquet", types.ModuleType("pyarrow.parquet"))
hf = types.ModuleType("huggingface_hub")
hf.hf_hub_download = lambda *a, **k: ""
hf.hf_hub_url = lambda *a, **k: ""
sys.modules.setdefault("huggingface_hub", hf)
suc = types.ModuleType("benchmark_suc3_external_v20")
suc.SUC_REPO = ""
suc.SUC_REV = ""
suc.detokenize_with_spans = lambda *a, **k: ("", [])
sys.modules.setdefault("benchmark_suc3_external_v20", suc)
spec.loader.exec_module(mod)
try:
    mod.load_exclusion_sets(repo_root=Path(sys.argv[2]), allow_missing=False)
except RuntimeError as exc:
    assert "missing or empty exclusion sources" in str(exc)
    print("FAIL_MISSING_OK")
else:
    raise SystemExit("Expected RuntimeError when exclusions are missing")
try:
    mod.load_exclusion_sets(repo_root=Path(sys.argv[3]), allow_missing=False)
except RuntimeError as exc:
    assert "empty files" in str(exc) or "0 usable rows" in str(exc)
    print("FAIL_EMPTY_OK")
else:
    raise SystemExit("Expected RuntimeError when exclusions are empty")
# Populate a corpus file + manifest missing sha256 -> must fail closed
bad_dir = Path(sys.argv[3]) / "tmp/indep/final_blind_v25_corpora"
(bad_dir / "suc3-dev-virgin-cased.jsonl").write_text('{"id":"1","text":"Hej Anna"}\\n', encoding="utf-8")
(bad_dir / "manifest.json").write_text('{"suc3-dev-virgin-cased":{"texts":1}}\\n', encoding="utf-8")
try:
    mod.load_exclusion_sets(repo_root=Path(sys.argv[3]), allow_missing=False)
except RuntimeError as exc:
    assert "missing valid 64-hex sha256" in str(exc)
    print("FAIL_NO_SHA_OK")
else:
    raise SystemExit("Expected RuntimeError when manifest lacks sha256")
# Valid 64-hex but wrong digest -> must fail closed
(bad_dir / "manifest.json").write_text('{"suc3-dev-virgin-cased":{"sha256":"' + '0'*64 + '"}}\\n', encoding="utf-8")
try:
    mod.load_exclusion_sets(repo_root=Path(sys.argv[3]), allow_missing=False)
except RuntimeError as exc:
    assert "manifest sha256 mismatch" in str(exc)
    print("FAIL_SHA_OK")
else:
    raise SystemExit("Expected RuntimeError on manifest sha256 mismatch")
# Short punctuated training row with tokens must index both spaced and detokenized forms
train_p = Path(sys.argv[3]) / "training/data/train.jsonl"
train_p.write_text('{"tokens":["Anna","bor","här","."]}\\n', encoding="utf-8")
ex_t, _, _, _ = mod.load_exclusion_sets(repo_root=Path(sys.argv[3]), allow_missing=True)
assert "anna bor här." in ex_t, f"detokenized form missing from {ex_t}"
print("DETOK_OK")
ex, px, checked, missing = mod.load_exclusion_sets(repo_root=Path(sys.argv[2]), allow_missing=True)
assert len(checked) == 0 and len(missing) == 8
print("OVERRIDE_OK")
`,
      join(REPO_ROOT, "bench/independent/build_final_blind_v28.py"),
      emptyRepo,
      zeroRowRepo,
    ],
    { encoding: "utf8" },
  )
  assert.equal(pyCheck.status, 0, pyCheck.stderr)
  assert.match(pyCheck.stdout, /FAIL_MISSING_OK/)
  assert.match(pyCheck.stdout, /FAIL_EMPTY_OK/)
  assert.match(pyCheck.stdout, /FAIL_NO_SHA_OK/)
  assert.match(pyCheck.stdout, /FAIL_SHA_OK/)
  assert.match(pyCheck.stdout, /DETOK_OK/)
  assert.match(pyCheck.stdout, /OVERRIDE_OK/)
})

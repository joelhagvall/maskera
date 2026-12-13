import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { resolve } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { assertNotLockedBlindCorpus, isLockedBlindPath } from "./blind-lock.mjs"

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url))

test("isLockedBlindPath flags final_blind and sealed paths and allows standard corpora", () => {
  assert.equal(isLockedBlindPath("tmp/indep/corpora/suc3-test-cased.jsonl"), false)
  assert.equal(isLockedBlindPath("tmp/indep/corpora/ai4privacy-sv.jsonl"), false)
  assert.equal(isLockedBlindPath("tmp/indep/final_blind_v25_corpora/swenerc.jsonl"), true)
  assert.equal(isLockedBlindPath("tmp/indep/final_blind_corpora/test.jsonl"), true)
  assert.equal(isLockedBlindPath("tmp/indep/sealed_corpora"), true)
  assert.equal(isLockedBlindPath("tmp/indep/sealed_holdout/rows.jsonl"), true)
  assert.equal(isLockedBlindPath("tmp\\indep\\final_blind_v24_corpora\\x.jsonl"), true)
})

test("assertNotLockedBlindCorpus fails closed unless MASKERA_ALLOW_FINAL_BLIND=1", () => {
  assert.doesNotThrow(() =>
    assertNotLockedBlindCorpus(["tmp/indep/corpora/suc3-test-cased.jsonl"], {}),
  )
  assert.throws(
    () => assertNotLockedBlindCorpus(["tmp/indep/final_blind_v25_corpora/swenerc.jsonl"], {}),
    /MASKERA_ALLOW_FINAL_BLIND=1/,
  )
  assert.doesNotThrow(() =>
    assertNotLockedBlindCorpus(["tmp/indep/final_blind_v25_corpora/swenerc.jsonl"], {
      MASKERA_ALLOW_FINAL_BLIND: "1",
    }),
  )
})

test("run_final_blind.sh, score_final_blind.mjs, and score_sealed.mjs fail closed without approval", () => {
  const cleanEnv = { ...process.env }
  delete cleanEnv.MASKERA_ALLOW_FINAL_BLIND

  const sh = spawnSync(
    "bash",
    ["bench/independent/run_final_blind.sh", "--model", "dummy", "--tag", "dummy"],
    { cwd: REPO_ROOT, encoding: "utf8", env: cleanEnv },
  )
  assert.notEqual(sh.status, 0)
  assert.match(sh.stderr, /MASKERA_ALLOW_FINAL_BLIND=1/)

  const blindScore = spawnSync("node", ["bench/independent/score_final_blind.mjs"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    env: cleanEnv,
  })
  assert.notEqual(blindScore.status, 0)
  assert.match(blindScore.stderr, /MASKERA_ALLOW_FINAL_BLIND=1/)

  const sealedScore = spawnSync("node", ["bench/independent/score_sealed.mjs"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    env: cleanEnv,
  })
  assert.notEqual(sealedScore.status, 0)
  assert.match(sealedScore.stderr, /MASKERA_ALLOW_FINAL_BLIND=1/)
})

test("candidate refuses sealed evaluation before model lookup or output setup", () => {
  const env = { ...process.env }
  delete env.MASKERA_ALLOW_FINAL_BLIND
  const result = spawnSync(
    "bash",
    ["bench/independent/run_candidate.sh", "--model", "absent", "--tag", "test", "--with-sealed"],
    { cwd: REPO_ROOT, encoding: "utf8", env },
  )
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /MASKERA_ALLOW_FINAL_BLIND=1/)
  assert.doesNotMatch(result.stderr, /Missing model/)
})

test("candidate-eval CLI refuses locked blind/sealed paths on both --run and --score, and refuses baseline --out-dir", () => {
  const env = { ...process.env }
  delete env.MASKERA_ALLOW_FINAL_BLIND

  const runBlind = spawnSync(
    "node",
    [
      "bench/independent/candidate-eval.mjs",
      "--run",
      "--out-dir",
      "tmp/indep/preds-test-guard",
      "tmp/indep/final_blind_v25_corpora/swenerc.jsonl",
    ],
    { cwd: REPO_ROOT, encoding: "utf8", env },
  )
  assert.notEqual(runBlind.status, 0)
  assert.match(runBlind.stderr, /MASKERA_ALLOW_FINAL_BLIND=1/)

  const scoreBlind = spawnSync(
    "node",
    [
      "bench/independent/candidate-eval.mjs",
      "--score",
      "--corpora",
      "tmp/indep/sealed_corpora",
      "--preds",
      "tmp/indep/preds-test-guard",
    ],
    { cwd: REPO_ROOT, encoding: "utf8", env },
  )
  assert.notEqual(scoreBlind.status, 0)
  assert.match(scoreBlind.stderr, /MASKERA_ALLOW_FINAL_BLIND=1/)

  const runMissingOut = spawnSync(
    "node",
    ["bench/independent/candidate-eval.mjs", "--run", "tmp/indep/corpora/sic2-sv.jsonl"],
    { cwd: REPO_ROOT, encoding: "utf8", env },
  )
  assert.notEqual(runMissingOut.status, 0)
  assert.match(runMissingOut.stderr, /--out-dir <dir> is required/)

  const runBaseline = spawnSync(
    "node",
    [
      "bench/independent/candidate-eval.mjs",
      "--run",
      "--out-dir",
      "tmp/indep/preds",
      "tmp/indep/corpora/sic2-sv.jsonl",
    ],
    { cwd: REPO_ROOT, encoding: "utf8", env },
  )
  assert.notEqual(runBaseline.status, 0)
  assert.match(runBaseline.stderr, /protected baseline directory/)
})

test("run_final_blind.sh blocks an already-consumed blind tier before model lookup when training ledger is present", () => {
  const trainingRepo = resolve(REPO_ROOT, "../maskera-training")
  if (!existsSync(resolve(trainingRepo, "training/experiments/blind-consumptions.json"))) return
  const env = { ...process.env, MASKERA_ALLOW_FINAL_BLIND: "1" }
  delete env.MASKERA_ALLOW_CONSUMED_BLIND
  const res = spawnSync(
    "bash",
    [
      "bench/independent/run_final_blind.sh",
      "--model",
      "absent",
      "--tag",
      "test-cand",
      "--out",
      "tmp/indep/final_blind_v28_score.json",
    ],
    { cwd: REPO_ROOT, encoding: "utf8", env },
  )
  assert.notEqual(res.status, 0)
  assert.match(res.stderr, /already consumed/)
  assert.doesNotMatch(res.stderr, /Missing model/)
})

import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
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
    "sh",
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

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

import { handleEvent, readLedger } from "./record_experiment.mjs"

test("automates sweep-start, sweep-done, and eval-done into history.jsonl and EXPERIMENT_STATE.md", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "maskera-exp-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  mkdirSync(join(dir, "training/presets"), { recursive: true })
  mkdirSync(join(dir, "training/experiments"), { recursive: true })
  mkdirSync(join(dir, "training/.tmp"), { recursive: true })
  mkdirSync(join(dir, "tmp/indep"), { recursive: true })

  const statePath = join(dir, "training/EXPERIMENT_STATE.md")
  const ledgerPath = join(dir, "training/experiments/history.jsonl")
  writeFileSync(
    statePath,
    "# State\n\n**Last updated:** old\n\n<!-- AUTO-LEDGER:START -->\nold\n<!-- AUTO-LEDGER:END -->\n",
  )
  writeFileSync(
    ledgerPath,
    `${JSON.stringify({
      id: "v22g-s42",
      status: "shipped",
      verdict: "champion",
      arch: { q4Mb: 43.25 },
      primary: {
        names: 95.3,
        namesLowercase: 91.1,
        places: 96.2,
        addresses: 95.7,
        overMasking: 5.6,
      },
      sealed: {
        perCased: 91.5,
        perLower: 88.9,
        locCased: 76.9,
        orgCased: 67.4,
        overMaskProse: 2.9,
        overMaskMedical1177: 2.8,
      },
    })}\n`,
  )
  writeFileSync(
    join(dir, "training/presets/v23x.env"),
    'CANDIDATE_PREFIX="v23x"\nSTUDENT_LAYERS="8"\nEMBED_RANK="256"\nVOCAB_SIZE="24000"\n',
  )

  // 1. sweep-start
  handleEvent({
    repo: dir,
    ledger: ledgerPath,
    state: statePath,
    event: "sweep-start",
    prefix: "v23x",
    preset: "training/presets/v23x.env",
    session: "maskera-fast",
  })
  let rows = readLedger(ledgerPath)
  assert.equal(rows.find((r) => r.id === "v23x")?.status, "training")

  // 2. sweep-done
  const reportPath = join(dir, "training/.tmp/v23x-sweep-report.json")
  writeFileSync(
    reportPath,
    JSON.stringify({
      results: [
        {
          model: "student-v23x-s42-onnx",
          mb: 43.25,
          releaseGatesPass: true,
          adr: { spanF1: 100 },
          curated: { spanF1: 99.3 },
          clinical: { cleanTexts: 97, totalTexts: 102 },
        },
        {
          model: "student-v23x-s777-onnx",
          mb: 43.25,
          releaseGatesPass: false,
          adr: { spanF1: 97.1 },
          curated: { spanF1: 98.0 },
          gold: { typeF1: 95.0 },
        },
      ],
    }),
  )
  handleEvent({
    repo: dir,
    ledger: ledgerPath,
    state: statePath,
    event: "sweep-done",
    prefix: "v23x",
    report: reportPath,
  })
  rows = readLedger(ledgerPath)
  assert.equal(rows.find((r) => r.id === "v23x-s42")?.releaseGate, "PASS")
  assert.equal(rows.find((r) => r.id === "v23x-s777")?.releaseGate, "FAIL")

  // 3. eval-done (strong candidate beating champion)
  const scorePath = join(dir, "tmp/indep/score-v23x-s42.json")
  const sealedPath = join(dir, "tmp/indep/sealed_score.json")
  writeFileSync(
    scorePath,
    JSON.stringify({
      summary: {
        maskera: {
          names: { maskedPct: 95.8 },
          namesLowercase: { maskedPct: 92.0 },
          places: { maskedPct: 97.5 },
          addresses: { maskedPct: 95.9 },
          overMasking: { pct: 4.2 },
        },
      },
      results: {
        "suc3-test-cased": {
          maskera: {
            byType: {
              PER: { maskedRecallPct: 92.5 },
              LOC: { maskedRecallPct: 90.8 },
              ORG: { maskedRecallPct: 75.1 },
            },
          },
        },
        "suc3-test-lower": { maskera: { byType: { PER: { maskedRecallPct: 88.2 } } } },
      },
    }),
  )
  writeFileSync(
    sealedPath,
    JSON.stringify({
      summary: {
        "maskera-v23x-s42": {
          perCased: { pct: 92.0 },
          perLower: { pct: 89.5 },
          locCased: { pct: 81.4 },
          orgCased: { pct: 72.8 },
          overMaskProse: { pct: 2.3 },
          overMaskMedical1177: { pct: 2.4 },
        },
      },
    }),
  )
  handleEvent({
    repo: dir,
    ledger: ledgerPath,
    state: statePath,
    event: "eval-done",
    tag: "v23x-s42",
    model: "training/student-v23x-s42-onnx",
    score: scorePath,
    sealed: sealedPath,
  })
  rows = readLedger(ledgerPath)
  const winner = rows.find((r) => r.id === "v23x-s42")
  assert.equal(winner?.verdict, "strong-candidate")
  assert.equal(winner?.primary?.places, 97.5)
  assert.equal(winner?.sealed?.locCased, 81.4)

  const md = readFileSync(statePath, "utf8")
  assert.match(md, /v23x-s42/)
  assert.match(md, /97\.5/)
  assert.match(md, /strong-candidate/)

  // 4. duplicate guard blocks identical recipe under a new prefix
  writeFileSync(
    join(dir, "training/presets/v23y.env"),
    'CANDIDATE_PREFIX="v23y"\nSTUDENT_LAYERS="8"\nEMBED_RANK="256"\nVOCAB_SIZE="24000"\n',
  )
  assert.throws(
    () =>
      handleEvent({
        repo: dir,
        ledger: ledgerPath,
        state: statePath,
        event: "check-duplicate",
        prefix: "v23y",
        preset: "training/presets/v23y.env",
      }),
    /Duplicate experiment blocked \(identical-recipe\)/,
  )

  // 5. blind-done records Tier-4 final blind scores cleanly
  const blindPath = join(dir, "tmp/indep/final_blind_v22_score.json")
  writeFileSync(
    blindPath,
    JSON.stringify({
      "swenerc-cased": {
        "maskera-v23x-s42": {
          PER: { pct: 92.1 },
          LOC: { pct: 89.5 },
          ORG: { pct: 74.2 },
          cleanHit: { pct: 4.8 },
        },
      },
      "swenerc-lower": {
        "maskera-v23x-s42": {
          PER: { pct: 89.0 },
          LOC: { pct: 83.2 },
          ORG: { pct: 69.1 },
          cleanHit: { pct: 5.0 },
        },
      },
      "lakartidningen-2k": {
        "maskera-v23x-s42": {
          cleanHit: { pct: 8.9 },
        },
      },
    }),
  )
  handleEvent({
    repo: dir,
    ledger: ledgerPath,
    state: statePath,
    event: "blind-done",
    tag: "v23x-s42",
    blind: blindPath,
  })
  rows = readLedger(ledgerPath)
  const blindWin = rows.find((r) => r.id === "v23x-s42")
  assert.equal(blindWin?.blind?.swenercCased?.LOC, 89.5)
  assert.equal(blindWin?.blind?.lakartidningen2k?.cleanHit, 8.9)
})

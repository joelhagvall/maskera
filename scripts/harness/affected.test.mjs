import assert from "node:assert/strict"
import test from "node:test"
import { classifyChangedPaths } from "./affected.mjs"

test("classifyChangedPaths fails open when diff is unavailable", () => {
  assert.deepEqual(classifyChangedPaths(null), {
    demo: true,
    claims: true,
    mcp: true,
    perf: true,
    coreOrNer: true,
  })
})

test("classifyChangedPaths skips model-eval and Node 18 jobs for docs-only edits", () => {
  const res = classifyChangedPaths([
    "README.md",
    "docs/TRANSPARENCY.md",
    "docs/product-contract.json",
    "docs/BENCHMARKS.md",
  ])
  assert.equal(res.coreOrNer, false)
  assert.equal(res.mcp, false)
  assert.equal(res.demo, false)
})

test("classifyChangedPaths triggers all five surfaces on packages/core and four on tsconfig.base.json", () => {
  assert.deepEqual(classifyChangedPaths(["packages/core/src/index.ts"]), {
    demo: true,
    claims: true,
    mcp: true,
    perf: true,
    coreOrNer: true,
  })
  assert.deepEqual(classifyChangedPaths(["tsconfig.base.json"]), {
    demo: true,
    claims: false,
    mcp: true,
    perf: true,
    coreOrNer: true,
  })
})

test("classifyChangedPaths triggers coreOrNer on every direct input to model-eval and package-node18", () => {
  const directInputs = [
    "packages/core/src/index.ts",
    "packages/ner/src/index.ts",
    "training/eval/gold.txt",
    "training/eval/rare-surnames.txt",
    "apps/demo/scripts/fetch-model.mjs",
    "apps/demo/scripts/evaluate-candidate-gates.mjs",
    "scripts/verify-published-eval.mjs",
    "scripts/benchmark-contract.mjs",
    "scripts/pack-smoke.mjs",
    "tsconfig.base.json",
    ".github/workflows/ci.yml",
  ]
  for (const file of directInputs) {
    assert.equal(
      classifyChangedPaths([file]).coreOrNer,
      true,
      `expected ${file} to trigger coreOrNer`,
    )
  }
})

test("classifyChangedPaths triggers demo and perf without coreOrNer or mcp on apps/demo edits", () => {
  const res = classifyChangedPaths(["apps/demo/src/App.tsx"])
  assert.equal(res.demo, true)
  assert.equal(res.claims, true)
  assert.equal(res.perf, true)
  assert.equal(res.mcp, false)
  assert.equal(res.coreOrNer, false)
})

test("classifyChangedPaths triggers MCP on packages/files edits (matching mcp-audit.yml)", () => {
  const res = classifyChangedPaths(["packages/files/src/pdf.ts"])
  assert.equal(res.mcp, true)
  assert.equal(res.demo, true)
  assert.equal(res.coreOrNer, false)
})

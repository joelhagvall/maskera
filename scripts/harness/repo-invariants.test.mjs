import assert from "node:assert/strict"
import test from "node:test"
import {
  auditRepoInvariants,
  checkBranchPolicy,
  checkChangesetsEnglish,
  checkLayersSvgParity,
  checkPackageManagerLockfiles,
  checkTransformersPatch,
} from "./repo-invariants.mjs"

test("checkBranchPolicy allows main, detached HEAD, CI, and explicit override; blocks task branches", () => {
  assert.deepEqual(checkBranchPolicy({ ci: false, branch: "main", allowBranch: false }), [])
  assert.deepEqual(checkBranchPolicy({ ci: false, branch: null, allowBranch: false }), [])
  assert.deepEqual(checkBranchPolicy({ ci: true, branch: "codex/test", allowBranch: false }), [])
  assert.deepEqual(checkBranchPolicy({ ci: false, branch: "feat/x", allowBranch: true }), [])

  const errors = checkBranchPolicy({ ci: false, branch: "codex/refactor", allowBranch: false })
  assert.equal(errors.length, 1)
  assert.match(errors[0], /work directly on "main"/)
})

test("checkPackageManagerLockfiles rejects npm/bun/yarn lockfiles and non-pnpm packageManager", () => {
  assert.deepEqual(
    checkPackageManagerLockfiles({
      packageManager: "pnpm@10.33.0",
      presentForbiddenLockfiles: [],
    }),
    [],
  )
  const errors = checkPackageManagerLockfiles({
    packageManager: "bun@1.2.0",
    presentForbiddenLockfiles: ["bun.lock", "packages/core/package-lock.json"],
  })
  assert.equal(errors.length, 3)
})

test("checkLayersSvgParity detects byte drift and missing files", () => {
  const svg = Buffer.from("<svg/>")
  assert.deepEqual(checkLayersSvgParity({ docsBytes: svg, demoBytes: Buffer.from("<svg/>") }), [])
  assert.equal(
    checkLayersSvgParity({ docsBytes: svg, demoBytes: Buffer.from("<svg id='x'/>") }).length,
    1,
  )
  assert.equal(checkLayersSvgParity({ docsBytes: null, demoBytes: svg }).length, 1)
})

test("checkChangesetsEnglish allows English prose with backticked Swedish identifiers and rejects Swedish prose", () => {
  const ok = checkChangesetsEnglish([
    {
      name: "good-entry.md",
      content:
        '---\n"@maskera/core": patch\n---\n\nFix `postnummer` and `lägenhetsnummer` edge cases.\n',
    },
  ])
  assert.deepEqual(ok, [])

  const badDiacritic = checkChangesetsEnglish([
    {
      name: "sv-diacritic.md",
      content: "---\nmaskera: patch\n---\n\nFörbättrar detektion av adresser.\n",
    },
  ])
  assert.equal(badDiacritic.length, 1)
  assert.match(badDiacritic[0], /English/)

  const badWord = checkChangesetsEnglish([
    {
      name: "sv-word.md",
      content: "---\nmaskera: patch\n---\n\nFixar bugg med personnummer.\n",
    },
  ])
  assert.equal(badWord.length, 1)
})

test("checkTransformersPatch enforces the _get_file_metadata body-cancel fix and version carryover", () => {
  assert.deepEqual(
    checkTransformersPatch({
      patchedDependencies: {
        "@huggingface/transformers@4.2.0": "patches/@huggingface__transformers@4.2.0.patch",
      },
      patchContent: "await response.body?.cancel();",
    }),
    [],
  )
  assert.equal(checkTransformersPatch({ patchedDependencies: {}, patchContent: null }).length, 1)
  assert.equal(
    checkTransformersPatch({
      patchedDependencies: { "@huggingface/transformers@4.3.0": "patches/x.patch" },
      patchContent: "await response.body?.cancel();",
    }).length,
    1,
  )
  assert.equal(
    checkTransformersPatch({
      patchedDependencies: { "@huggingface/transformers@4.2.0": "patches/x.patch" },
      patchContent: "no cancel here",
    }).length,
    1,
  )
})

test("current repository passes all repo invariants", () => {
  assert.deepEqual(auditRepoInvariants(), [])
})

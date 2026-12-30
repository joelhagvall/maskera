import assert from "node:assert/strict"
import test from "node:test"
import {
  auditRepoInvariants,
  checkAgentsMdBudget,
  checkBranchPolicy,
  checkChangesetsEnglish,
  checkLayersSvgModelSize,
  checkLayersSvgParity,
  checkLockfileConfigParity,
  checkMarkdownRelativeLinks,
  checkNoDormantGatewayCopy,
  checkNoEmDashes,
  checkNoStaleBenchmarkImports,
  checkNoticeAttributionParity,
  checkPackageManagerLockfiles,
  checkSecuritySurfaceFuzzCoverage,
  checkSuppressionReasons,
  checkTransformersPatch,
  extractTransparencyModelIds,
  parseLockfileHeader,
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

test("checkLayersSvgModelSize rejects stale model MB labels across all layers*.svg variants", () => {
  assert.deepEqual(
    checkLayersSvgModelSize({
      expectedMb: 68,
      svgFiles: [{ path: "apps/demo/public/layers-sv.svg", content: "<text>68 MB</text>" }],
    }),
    [],
  )
  const stale = checkLayersSvgModelSize({
    expectedMb: 68,
    svgFiles: [{ path: "apps/demo/public/layers-sv.svg", content: "<text>43 MB</text>" }],
  })
  assert.equal(stale.length, 1)
  assert.match(stale[0], /43 MB/)
  assert.match(stale[0], /68 MB/)
})

test("checkMarkdownRelativeLinks catches broken and gitignored doc links while ignoring fenced code and URLs", () => {
  const ok = checkMarkdownRelativeLinks(
    [
      {
        path: "README.md",
        content:
          "See [security](SECURITY.md) and [web](https://maskera.dev).\n```md\n[dead](NOPE.md)\n```\n",
      },
    ],
    undefined,
    { nonIgnoredPaths: new Set(["SECURITY.md"]) },
  )
  assert.deepEqual(ok, [])

  const bad = checkMarkdownRelativeLinks([
    { path: "docs/EXAMPLE.md", content: "Broken [ref](DOES_NOT_EXIST.md#top).\n" },
  ])
  assert.equal(bad.length, 1)
  assert.match(bad[0], /DOES_NOT_EXIST\.md/)

  const ignored = checkMarkdownRelativeLinks(
    [{ path: "docs/EXAMPLE.md", content: "Ignored [ref](../SECURITY.md).\n" }],
    undefined,
    { nonIgnoredPaths: new Set() },
  )
  assert.equal(ignored.length, 1)
  assert.match(ignored[0], /gitignored path/)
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

test("checkAgentsMdBudget enforces byte ratchets and skips absent files", () => {
  assert.deepEqual(checkAgentsMdBudget({ agentsBytes: null, outreachAgentsBytes: null }), [])
  assert.deepEqual(
    checkAgentsMdBudget({
      agentsBytes: 800,
      outreachAgentsBytes: 300,
      maxAgentsBytes: 1000,
      maxOutreachBytes: 400,
    }),
    [],
  )
  const over = checkAgentsMdBudget({
    agentsBytes: 1200,
    outreachAgentsBytes: 550,
    maxAgentsBytes: 1000,
    maxOutreachBytes: 400,
  })
  assert.equal(over.length, 2)
  assert.match(over[0], /AGENTS\.md/)
  assert.match(over[1], /docs\/outreach\/AGENTS\.md/)
})

test("checkNoDormantGatewayCopy rejects hosted masking / Maskera Gateway while allowing negations", () => {
  assert.deepEqual(
    checkNoDormantGatewayCopy([
      {
        path: "apps/demo/public/llms.txt",
        content: "There is no hosted masking API. Not a fit: a hosted masking API.\n",
      },
    ]),
    [],
  )
  const bad = checkNoDormantGatewayCopy([
    { path: "README.md", content: "Try Maskera Gateway at /api/v1/mask for hosted masking.\n" },
  ])
  assert.equal(bad.length, 1)
  assert.match(bad[0], /README\.md:1/)
})

test("checkNoEmDashes rejects U+2014 in markdown and TypeScript test files and allows hyphens", () => {
  assert.deepEqual(checkNoEmDashes([{ path: "README.md", content: "Clean - ASCII only.\n" }]), [])
  const bad = checkNoEmDashes([
    { path: "README.md", content: "Line 1\nHas em \u2014 dash\n" },
    { path: "packages/mcp/test/vault-ttl.test.ts", content: "// expires \u2014 fail closed\n" },
  ])
  assert.equal(bad.length, 2)
  assert.match(bad[0], /README\.md:2/)
  assert.match(bad[1], /packages\/mcp\/test\/vault-ttl\.test\.ts:1/)
})

test("checkNoStaleBenchmarkImports flags obsolete benchmark-independent-v*.json imports", () => {
  assert.deepEqual(
    checkNoStaleBenchmarkImports({
      activeIndependentFile: "benchmark-independent-v25.json",
      files: [
        {
          path: "apps/demo/src/independentBench.ts",
          content: 'import b from "../../../docs/benchmark-independent-v25.json"\n',
        },
      ],
    }),
    [],
  )
  const stale = checkNoStaleBenchmarkImports({
    activeIndependentFile: "benchmark-independent-v25.json",
    files: [
      {
        path: "apps/demo/test/seo.test.ts",
        content: 'import b from "../../../docs/benchmark-independent-v24.json"\n',
      },
    ],
  })
  assert.equal(stale.length, 1)
  assert.match(stale[0], /benchmark-independent-v24\.json/)
})

test("checkSecuritySurfaceFuzzCoverage flags untested parsers, workers, and MCP tools", () => {
  const errs = checkSecuritySurfaceFuzzCoverage({
    filesParserModules: ["xml.ts", "new_parser.ts"],
    filesFuzzCorpus: "escapeXml()",
    demoWorkerModules: ["apps/demo/src/new.worker.ts"],
    demoFuzzCorpus: "nerWorker",
    mcpTools: ["maskera_redact", "maskera_new_tool"],
    mcpFuzzCorpus: "maskera_redact",
  })
  assert.equal(errs.length, 3)
  assert.match(errs[0], /new_parser\.ts/)
  assert.match(errs[1], /new\.worker\.ts/)
  assert.match(errs[2], /maskera_new_tool/)
})

test("checkLockfileConfigParity catches override and patchedDependencies drift between package.json and pnpm-lock.yaml", () => {
  assert.deepEqual(
    checkLockfileConfigParity({
      lockfilePresent: true,
      packageOverrides: { esbuild: "0.28.1" },
      lockfileOverrides: { esbuild: "0.28.1" },
      packagePatchedDeps: {
        "@huggingface/transformers@4.2.0": "patches/@huggingface__transformers@4.2.0.patch",
      },
      lockfilePatchedDeps: {
        "@huggingface/transformers@4.2.0": {
          hash: "abc",
          path: "patches/@huggingface__transformers@4.2.0.patch",
        },
      },
    }),
    [],
  )
  assert.equal(checkLockfileConfigParity({ lockfilePresent: false }).length, 1)

  const drift = checkLockfileConfigParity({
    lockfilePresent: true,
    packageOverrides: { esbuild: "0.28.1", undici: "7.30.1" },
    lockfileOverrides: { esbuild: "0.28.0", "brace-expansion": "2.1.4" },
    packagePatchedDeps: {
      "@huggingface/transformers@4.2.0": "patches/@huggingface__transformers@4.2.0.patch",
    },
    lockfilePatchedDeps: {
      "@huggingface/transformers@4.2.0": { hash: "abc", path: "patches/other.patch" },
    },
  })
  assert.equal(drift.length, 4)
  assert.match(drift[0], /brace-expansion/)
  assert.match(drift[1], /esbuild/)
  assert.match(drift[2], /undici/)
  assert.match(drift[3], /@huggingface\/transformers@4\.2\.0/)
})

test("parseLockfileHeader slices header before importers/packages and falls back when overrides appear later", () => {
  const normal = [
    "lockfileVersion: '9.0'",
    "overrides:",
    "  esbuild: 0.28.1",
    "importers:",
    "  .: {}",
    "packages:",
    "  esbuild@0.28.1: {}",
  ].join("\n")
  assert.deepEqual(parseLockfileHeader(normal).overrides, { esbuild: "0.28.1" })

  const lateOverrides = [
    "lockfileVersion: '9.0'",
    "importers:",
    "  .: {}",
    "overrides:",
    "  undici: 7.30.1",
  ].join("\n")
  assert.deepEqual(parseLockfileHeader(lateOverrides).overrides, { undici: "7.30.1" })
})

test("checkSuppressionReasons rejects unexplained suppressions and accepts reasoned ones", () => {
  const bad = checkSuppressionReasons([
    { path: "packages/core/src/a.ts", content: "// @ts-expect-error\nconst x = 1\n" },
    { path: "packages/core/src/b.ts", content: "// biome-ignore lint/suspicious/noExplicitAny\n" },
    {
      path: "packages/core/src/c.ts",
      content: "// biome-ignore lint/suspicious/noExplicitAny:\n",
    },
    {
      path: "packages/core/src/d.ts",
      content: "// biome-ignore lint/a/one lint/b/two:   \n",
    },
    {
      path: "packages/core/src/e.ts",
      content: "// @ts-expect-error\n// biome-ignore lint/suspicious/noExplicitAny\nconst y = 2\n",
    },
  ])
  assert.equal(bad.length, 6)

  const ok = checkSuppressionReasons([
    {
      path: "packages/core/src/a.ts",
      content: "// @ts-expect-error plain .mjs corpus without type declarations\nconst x = 1\n",
    },
    {
      path: "packages/core/src/b.ts",
      content:
        "// biome-ignore lint/suspicious/noExplicitAny: upstream callback requires unknown payload\n",
    },
    {
      path: "packages/core/src/c.ts",
      content:
        "// Required by upstream callback signature.\n// biome-ignore lint/suspicious/noExplicitAny\n",
    },
  ])
  assert.deepEqual(ok, [])
})

test("checkNoticeAttributionParity catches missing teacher models and stale model revisions", () => {
  const transparency =
    "- **Base model boundary:** `KBLab/bert-base-swedish-cased` and teachers `AI-Sweden-Models/ModernBERT-large`.\n"
  const ids = extractTransparencyModelIds(transparency)
  assert.deepEqual(ids, ["KBLab/bert-base-swedish-cased", "AI-Sweden-Models/ModernBERT-large"])

  assert.deepEqual(
    checkNoticeAttributionParity({
      expectedModelIds: ids,
      expectedModelRevision: "rev123",
      noticeFiles: [
        {
          path: "packages/ner/NOTICE",
          requireModelRevision: true,
          content:
            "Model revision: rev123\nKBLab/bert-base-swedish-cased\nAI-Sweden-Models/ModernBERT-large\n",
        },
      ],
    }),
    [],
  )

  const drift = checkNoticeAttributionParity({
    expectedModelIds: ids,
    expectedModelRevision: "rev123",
    noticeFiles: [
      {
        path: "packages/ner/NOTICE",
        requireModelRevision: true,
        content: "Revision: oldbase\nKBLab/bert-base-swedish-cased\n",
      },
      { path: "packages/mcp/NOTICE", requireModelRevision: false, content: null },
    ],
  })
  assert.equal(drift.length, 3)
  assert.match(drift[0], /ModernBERT-large/)
  assert.match(drift[1], /rev123/)
  assert.match(drift[2], /missing packages\/mcp\/NOTICE/)
})

test("current repository passes all repo invariants", () => {
  assert.deepEqual(auditRepoInvariants(), [])
})

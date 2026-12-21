import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import {
  extractStoreUrls,
  linkedStoreUrls,
  verifyStoreUrl,
} from "../../apps/demo/scripts/check-extension-download.mjs"
import { validateIndexingHeaders, validateRobotsTxtForGoogle } from "./audit-production.mjs"
import { copySiblingChunks } from "./check-mutations.mjs"
import {
  buildAdversarial50kbCorpus,
  findStaticNativeImport,
  summarizeSamples,
} from "./check-performance.mjs"
import { scanTextForSecrets } from "./check-secrets.mjs"
import { runDeepFuzz } from "./deep-fuzz.mjs"
import {
  applyRatchetProposals,
  BUNDLE_MARGIN,
  computeRatchetProposals,
  METRIC_MAP,
  recordRunIntoHistory,
  TIMING_HEAP_MARGIN,
} from "./ratchet-baselines.mjs"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..")

test("secret scanner flags live keys and private key blocks while ignoring clean code", () => {
  const clean = scanTextForSecrets('const greeting = "Hej världen"\nexport const x = 42\n')
  assert.equal(clean.length, 0)

  const liveStripe = scanTextForSecrets(
    `const k = "${["sk", "live", "99aBcDeFgHiJkLmNoPqRsTuVw"].join("_")}"`,
  )
  assert.equal(liveStripe.length, 1)
  assert.equal(liveStripe[0].rule, "Stripe live secret key")

  const begin = ["-----BEGIN ", "PRIVATE KEY-----"].join("")
  const end = ["-----END ", "PRIVATE KEY-----"].join("")
  const privKey = scanTextForSecrets(`${begin}\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw\n${end}`)
  assert.equal(privKey.length, 1)
  assert.equal(privKey[0].rule, "Private key block")

  const ghToken = scanTextForSecrets(
    `token="${["ghp", "AbCdEfGhIjKlMnOpQrStUvWxYz9876543219"].join("_")}"`,
  )
  assert.equal(ghToken.length, 1)
  assert.equal(ghToken[0].rule, "GitHub PAT")
})

test("qa-baselines.json stays aligned with benchmark-release.json model artifact bytes", () => {
  const qa = JSON.parse(readFileSync(join(ROOT, "docs/qa-baselines.json"), "utf8"))
  const bench = JSON.parse(readFileSync(join(ROOT, "docs/benchmark-release.json"), "utf8"))
  assert.equal(qa.modelQuality.release, bench.release)
  assert.equal(qa.modelQuality.model, bench.artifact.model)
  assert.equal(qa.modelQuality.onnxBytes, bench.artifact.bytes)
})

test("package.json exposes every required standard QA release-gate command", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"))
  for (const script of [
    "test:quick",
    "test:full",
    "test:stress",
    "test:stress:nightly",
    "test:mutations",
    "test:fuzz:nightly",
    "qa:ratchet",
    "test:e2e",
    "test:security",
    "test:performance",
    "test:compatibility",
    "audit:production",
    "release:verify",
  ]) {
    assert.equal(typeof pkg.scripts[script], "string", `Missing root script ${script}`)
  }
})

test("findStaticNativeImport catches folded @napi-rs/canvas imports and allows dynamic join", () => {
  assert.equal(
    findStaticNativeImport("let m = await import('@napi-rs/canvas')"),
    "import('@napi-rs/canvas')",
  )
  assert.equal(
    findStaticNativeImport('let m = await import("@napi-rs/canvas")'),
    'import("@napi-rs/canvas")',
  )
  assert.equal(
    findStaticNativeImport('let m = await import(["@napi-rs", "canvas"].join("/"))'),
    null,
  )
})

test("summarizeSamples computes exact median, p95, p99, max and rejects empty arrays", () => {
  assert.throws(() => summarizeSamples([]), /at least one/)
  // 20 samples: 1..19 plus a single tail spike at 100
  const samples = [100, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19]
  const stats = summarizeSamples(samples)
  assert.equal(stats.runs, 20)
  assert.equal(stats.median, 10)
  assert.equal(stats.p95, 19)
  assert.equal(stats.p99, 100)
  assert.equal(stats.max, 100)
})

test("buildAdversarial50kbCorpus produces a deterministic 50 KB ReDoS & homoglyph payload", () => {
  const corpus = buildAdversarial50kbCorpus()
  assert.equal(corpus.length, 50_000)
  assert.equal(corpus, buildAdversarial50kbCorpus())
  assert.ok(corpus.includes("\u0430"), "should include Cyrillic homoglyph sample")
  assert.ok(corpus.includes("(((((("), "should include nested punctuation sample")
})

test("ratchet-baselines tightens strictly downward after 3 consecutive green runs >10% below ceiling and refuses loosening", () => {
  const baselines = {
    performance: { core100kbDenseMaxMs: 400 },
    stress: { core5mbMaxMs: 1200 },
  }
  const greenRun = {
    ok: true,
    checkedAt: "2026-12-07T08:00:00Z",
    checks: [
      { name: "core.100kbDense.p99", actual: 100, status: "pass" },
      { name: "stress.core5mb.p99", actual: 220, status: "pass" },
    ],
  }

  let history = { schemaVersion: 1, metrics: {} }
  history = recordRunIntoHistory(history, greenRun)
  history = recordRunIntoHistory(history, greenRun)
  // Fewer than 3 consecutive runs -> zero proposals
  assert.equal(computeRatchetProposals(baselines, history).length, 0)

  // 3rd consecutive green run -> proposes tighter baselines only
  history = recordRunIntoHistory(history, greenRun)
  const proposals = computeRatchetProposals(baselines, history)
  assert.equal(proposals.length, 2)
  for (const p of proposals) {
    assert.ok(p.proposed < p.current, `Expected tighter proposal ${p.proposed} < ${p.current}`)
  }

  const applied = applyRatchetProposals(baselines, proposals)
  assert.ok(applied.performance.core100kbDenseMaxMs < 400)
  assert.ok(applied.stress.core5mbMaxMs < 1200)

  // Refuses loosening loudly
  assert.throws(
    () =>
      applyRatchetProposals(baselines, [
        { section: "performance", key: "core100kbDenseMaxMs", current: 400, proposed: 450 },
      ]),
    /Refusing to loosen/,
  )

  // Failed run resets streaks
  const reset = recordRunIntoHistory(history, { ok: false, checks: [] })
  assert.equal(computeRatchetProposals(baselines, reset).length, 0)
})

test("ratchet-baselines keeps 2x headroom on timing/heap metrics and skips already-tight ceilings", () => {
  for (const [name, spec] of Object.entries(METRIC_MAP)) {
    if (spec.section === "bundleBudgetsKb") {
      assert.ok(spec.margin >= BUNDLE_MARGIN, `${name} bundle margin too tight`)
    } else {
      assert.ok(
        spec.margin >= TIMING_HEAP_MARGIN,
        `${name} timing/heap margin must stay >= ${TIMING_HEAP_MARGIN}x to avoid Pi 5 flake alerts`,
      )
    }
  }

  // Heavy PDF/ONNX metric already within 2x of its ceiling must NOT propose a flaky tightening
  const tightBaselines = {
    performance: { filesPdfRedactMaxMs: 1500 },
    stress: { filesLargePdfMaxMs: 4000, nerParallel16MaxMs: 5000 },
  }
  const run = {
    ok: true,
    checkedAt: "2026-12-08T01:22:00Z",
    checks: [
      { name: "files.pdfBurnVerify.p99", actual: 800, status: "pass" },
      { name: "stress.filesLargePdf.p99", actual: 2716.76, status: "pass" },
      { name: "stress.nerParallel16.elapsed", actual: 3336.88, status: "pass" },
    ],
  }
  let history = { schemaVersion: 1, metrics: {} }
  for (let i = 0; i < 3; i += 1) history = recordRunIntoHistory(history, run)
  assert.equal(computeRatchetProposals(tightBaselines, history).length, 0)
})

test("deep-fuzz automatically writes a reproducible regression fixture on finding", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "maskera-fuzz-repro-"))
  try {
    const report = await runDeepFuzz({
      seed: 12345,
      runs: 10,
      outFixtures: tmpDir,
      customSurfaces: [
        {
          name: "synthetic.fault",
          runs: 10,
          run(i) {
            if (i === 3) throw new Error("planted synthetic leak")
            return `ok-${i}`
          },
        },
      ],
    })
    assert.equal(report.ok, false)
    assert.equal(report.findings.length, 1)
    const fixturePath = report.findings[0].fixturePath
    assert.ok(existsSync(fixturePath), "Regression fixture file must be written on finding")
    const saved = JSON.parse(readFileSync(fixturePath, "utf8"))
    assert.equal(saved.surface, "synthetic.fault")
    assert.equal(saved.iteration, 3)
    assert.match(saved.error, /planted synthetic leak/)
    assert.match(saved.reproCommand, /--surface=synthetic\.fault/)
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test("deep-fuzz exercises built-in files.image-binary surface cleanly", async () => {
  const report = await runDeepFuzz({
    seed: 0x20261209,
    runs: 60,
    surfaceFilter: "files.image-binary",
  })
  assert.equal(report.ok, true)
  assert.equal(report.results.length, 1)
  assert.equal(report.results[0].surface, "files.image-binary")
  assert.equal(report.results[0].completedRuns, 60)
})

test("qa-baselines.json and ratchet METRIC_MAP include image/OCR and MCP privacy stress ceilings", () => {
  const qa = JSON.parse(readFileSync(join(ROOT, "docs/qa-baselines.json"), "utf8"))
  for (const key of [
    "filesImage4kOcrMaxMs",
    "filesImageOcrBatch10MaxMs",
    "filesScannedPdfOcr3pMaxMs",
    "filesImageOcrHeapGrowthMaxMb",
    "mcpPrivacyBurstMaxMs",
    "mcpPrivacyBurstHeapGrowthMaxMb",
  ]) {
    assert.equal(typeof qa.stress[key], "number", `Missing stress baseline ${key}`)
  }
  for (const metric of [
    "stress.filesImage4kOcr.p99",
    "stress.filesImageOcrBatch10.elapsed",
    "stress.filesScannedPdfOcr3p.elapsed",
    "stress.filesImageOcr.heapDelta",
    "stress.mcpPrivacyBurst.elapsed",
    "stress.mcpPrivacyBurst.heapDelta",
  ]) {
    assert.ok(METRIC_MAP[metric], `Missing ratchet metric ${metric}`)
  }
})

test("deep-fuzz exercises all 4 MCP privacy and observability surfaces cleanly", async () => {
  for (const surface of [
    "mcp.surrogates-roundtrip",
    "mcp.c413-receipts",
    "mcp.anti-smuggling",
    "mcp.audit-log-parser",
  ]) {
    const report = await runDeepFuzz({
      seed: 0x20261210,
      runs: 50,
      surfaceFilter: surface,
    })
    assert.equal(report.ok, true, `Surface ${surface} failed deep-fuzz`)
    assert.equal(report.results.length, 1)
    assert.equal(report.results[0].completedRuns, 50)
  }
})

test("audit-production and check-extension-download catch taken-down Chrome Web Store and disabled AMO listings", async () => {
  const auditSrc = readFileSync(join(ROOT, "scripts/qa/audit-production.mjs"), "utf8")
  assert.match(auditSrc, /extractStoreUrls/, "audit-production must crawl live store URLs")
  assert.match(auditSrc, /verifyStoreUrl/, "audit-production must verify every live store URL")

  const storeUrls = linkedStoreUrls()
  assert.ok(storeUrls.length >= 1, "at least one live store URL should be configured")
  const extracted = extractStoreUrls(
    'href="https://chromewebstore.google.com/detail/maskera/gjllhfldkkmbdhjhldjkglcihjdicbbe" and https://addons.mozilla.org/en-US/firefox/addon/maskera/',
  )
  assert.equal(extracted.length, 2)

  const takenDown = await verifyStoreUrl(extracted[0], async () => ({
    status: 301,
    headers: new Headers({
      location:
        "https://chromewebstore.google.com/detail/empty-title/gjllhfldkkmbdhjhldjkglcihjdicbbe",
    }),
  }))
  assert.equal(takenDown.ok, false)

  const disabledAmo = await verifyStoreUrl(extracted[1], async () => ({
    status: 200,
    json: async () => ({ status: "disabled", is_disabled: true }),
  }))
  assert.equal(disabledAmo.ok, false)
})

test("copySiblingChunks stages split dist chunks so mutated entry modules resolve relative imports", async () => {
  const distDir = mkdtempSync(join(tmpdir(), "maskera-dist-"))
  const stageDir = mkdtempSync(join(tmpdir(), "maskera-stage-"))
  try {
    writeFileSync(join(distDir, "chunk-TEST1234.js"), "export const answer = 42;\n", "utf8")
    writeFileSync(
      join(distDir, "index.js"),
      'import { answer } from "./chunk-TEST1234.js"; export const value = answer;\n',
      "utf8",
    )
    copySiblingChunks(distDir, stageDir)
    assert.equal(existsSync(join(stageDir, "chunk-TEST1234.js")), true)
    assert.equal(existsSync(join(stageDir, "index.js")), false)
    const entryPath = join(stageDir, "MUT-01.mjs")
    writeFileSync(
      entryPath,
      'import { answer } from "./chunk-TEST1234.js"; export const value = answer + 1;\n',
      "utf8",
    )
    const mod = await import(pathToFileURL(entryPath).href)
    assert.equal(mod.value, 43)
  } finally {
    rmSync(distDir, { recursive: true, force: true })
    rmSync(stageDir, { recursive: true, force: true })
  }
})

test("validateRobotsTxtForGoogle accepts Allow:/ without Googlebot Disallow and rejects blocking regressions", () => {
  const valid = [
    "User-agent: *",
    "Content-Signal: search=yes, ai-input=yes, ai-train=yes",
    "Allow: /",
    "",
    "Sitemap: https://maskera.dev/sitemap.xml",
  ].join("\n")
  assert.equal(validateRobotsTxtForGoogle(valid).ok, true)

  const regressedGooglebot = `${valid}\n\nUser-agent: Googlebot\nAllow: /\nDisallow: /*.md$\n`
  const res1 = validateRobotsTxtForGoogle(regressedGooglebot)
  assert.equal(res1.ok, false)
  assert.match(res1.detail, /Disallow/)

  const regressedWildcard =
    "User-agent: *\nAllow: /\nDisallow: /.well-known/\n\nSitemap: https://maskera.dev/sitemap.xml\n"
  const res2 = validateRobotsTxtForGoogle(regressedWildcard)
  assert.equal(res2.ok, false)
  assert.match(res2.detail, /Disallow/)

  // Second duplicate wildcard group with a Disallow must also be caught.
  const duplicateWildcard = `${valid}\n\nUser-agent: *\nDisallow: /index.md\n`
  const res3 = validateRobotsTxtForGoogle(duplicateWildcard)
  assert.equal(res3.ok, false)
  assert.match(res3.detail, /Disallow/)
})

test("validateIndexingHeaders enforces canonical pages, googlebot: noindex direct .md and machine files", () => {
  assert.equal(
    validateIndexingHeaders(
      "/",
      new Headers({
        "Content-Type": "text/html; charset=utf-8",
        Link: '<https://maskera.dev/>; rel="canonical"',
      }),
      "canonical-page",
      "text/html",
    ).ok,
    true,
  )
  assert.equal(
    validateIndexingHeaders(
      "/",
      new Headers({
        "Content-Type": "text/html; charset=utf-8",
        Link: '<https://maskera.dev/>; rel="canonical"',
      }),
      "canonical-page",
      "text/markdown",
    ).ok,
    false,
  )
  assert.equal(
    validateIndexingHeaders(
      "/",
      new Headers({
        "Content-Type": "text/html; charset=utf-8",
        "X-Robots-Tag": "googlebot: noindex",
        Link: '<https://maskera.dev/>; rel="canonical"',
      }),
      "canonical-page",
      "text/html",
    ).ok,
    false,
  )

  assert.equal(
    validateIndexingHeaders(
      "/index.md",
      new Headers({
        "Content-Type": "text/markdown; charset=utf-8",
        "X-Robots-Tag": "googlebot: noindex",
        Link: '<https://maskera.dev/>; rel="alternate"; type="text/html", </llms.txt>; rel="describedby"; type="text/plain"',
      }),
      "direct-md",
      "text/markdown",
    ).ok,
    true,
  )
  assert.equal(
    validateIndexingHeaders(
      "/index.md",
      new Headers({
        "Content-Type": "text/markdown; charset=utf-8",
        "X-Robots-Tag": "googlebot: noindex",
        Link: '<https://maskera.dev/>; rel="canonical"',
      }),
      "direct-md",
      "text/markdown",
    ).ok,
    false,
  )
  assert.equal(
    validateIndexingHeaders(
      "/index.md",
      new Headers({
        "Content-Type": "text/markdown; charset=utf-8",
        Link: '<https://maskera.dev/>; rel="alternate"; type="text/html"',
      }),
      "direct-md",
      "text/markdown",
    ).ok,
    false,
  )

  assert.equal(
    validateIndexingHeaders(
      "/.well-known/security.txt",
      new Headers({
        "Content-Type": "text/plain; charset=utf-8",
        "X-Robots-Tag": "googlebot: noindex",
      }),
      "machine-noindex",
      "text/plain",
    ).ok,
    true,
  )
  assert.equal(
    validateIndexingHeaders(
      "/.well-known/security.txt",
      new Headers({
        "Content-Type": "text/html; charset=utf-8",
        "X-Robots-Tag": "googlebot: noindex",
      }),
      "machine-noindex",
      "text/plain",
    ).ok,
    false,
  )
  assert.equal(
    validateIndexingHeaders(
      "/.well-known/security.txt",
      new Headers({ "Content-Type": "text/plain; charset=utf-8" }),
      "machine-noindex",
      "text/plain",
    ).ok,
    false,
  )
})

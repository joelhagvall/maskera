#!/usr/bin/env node
/**
 * Deterministic performance & bundle-size baseline gate.
 *
 * Enforces the committed ceilings in docs/qa-baselines.json across:
 *   - @maskera/core 100 KB dense & clean redaction speed (median + p99 tail)
 *   - @maskera/core 50 KB adversarial/ReDoS worst-case redaction speed (p99 tail)
 *   - @maskera/files nested DOCX & PDF redaction speed (median + p99 tail)
 *   - Built JS/CSS bundle sizes across packages/core, packages/ner, packages/files,
 *     packages/mcp, apps/demo, and sibling maskera-extension (when built)
 *
 * Exits non-zero on any ceiling breach so performance or bundle regressions
 * cannot slip past CI or release verification.
 */
import { spawnSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join, resolve } from "node:path"
import { performance } from "node:perf_hooks"
import { fileURLToPath, pathToFileURL } from "node:url"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const BASELINES = JSON.parse(readFileSync(join(ROOT, "docs/qa-baselines.json"), "utf8"))
const SIBLING_EXT = resolve(ROOT, "../maskera-extension")

function kb(bytes) {
  return Number((bytes / 1024).toFixed(1))
}

function roundMs(ms) {
  return Number(ms.toFixed(2))
}

/** Reject static native canvas imports that minifiers fold into browser-consumed bundles. */
export function findStaticNativeImport(bundleSource) {
  const match = bundleSource.match(/\bimport\s*\(\s*["']@napi-rs\/canvas["']\s*\)/)
  return match ? match[0] : null
}

/** Pure nearest-rank percentile summary (non-vacuous: rejects empty sample lists). */
export function summarizeSamples(samples) {
  if (!Array.isArray(samples) || samples.length === 0) {
    throw new Error("summarizeSamples requires at least one numeric sample")
  }
  const sorted = [...samples].sort((a, b) => a - b)
  const at = (q) =>
    sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * q) - 1))]
  return {
    runs: sorted.length,
    median: roundMs(at(0.5)),
    p95: roundMs(at(0.95)),
    p99: roundMs(at(0.99)),
    max: roundMs(sorted[sorted.length - 1]),
  }
}

/**
 * Deterministic 50 KB pathological input combining ReDoS backtracking traps
 * (long digit/hyphen runs, nested brackets/parens, near-match emails/URLs,
 * mixed Cyrillic homoglyphs, and card/IBAN-like sequences).
 */
export function buildAdversarial50kbCorpus() {
  const patterns = [
    "1990-01-01-2385-9999-8888-7777 070-174 06 58 00 11 22 33 44 ",
    "((((((([[[[[NAMN_1]]]]]))))))) [PERSONNUMMER_999999999999] ",
    "a.b.c.d.e.f.g.h.i.j.k.l.m.n@sub.sub.sub.sub.example.com ",
    "https://a.b.c.d.e.f.example.com/path/to/19900101-2385?x=1&y=2 ",
    "Ann\u0430 Testsson Provgatan 12A 123 45 SE42 8000 0890 1191 4616 8423 ",
    "4242-4242-4242-4242-0000-1111 202100-4748-9999 ",
  ]
  const block = `${patterns.join("\n")}\n`
  return block.repeat(Math.ceil(50_000 / block.length)).slice(0, 50_000)
}

function measureSync(fn, runs = 25) {
  fn() // warmup 1
  fn() // warmup 2
  const samples = []
  for (let i = 0; i < runs; i++) {
    const start = performance.now()
    fn()
    samples.push(performance.now() - start)
  }
  return summarizeSamples(samples)
}

async function measureAsync(fn, runs = 5) {
  await fn() // warmup
  const samples = []
  for (let i = 0; i < runs; i++) {
    const start = performance.now()
    await fn()
    samples.push(performance.now() - start)
  }
  return summarizeSamples(samples)
}

async function main() {
  const { redact } = await import("../../packages/core/dist/index.js")
  const { redactFile } = await import("../../packages/files/dist/index.js")
  const filesRequire = createRequire(join(ROOT, "packages/files/package.json"))
  const { zipSync } = await import(pathToFileURL(filesRequire.resolve("fflate")).href)
  const { PDFDocument, rgb, StandardFonts } = await import(
    pathToFileURL(filesRequire.resolve("pdf-lib")).href
  )

  const jsonMode = process.argv.includes("--json")
  const checks = []
  const failures = []

  const record = (name, actual, limit, unit, extra = undefined) => {
    const ok = actual <= limit
    checks.push({ name, actual, limit, unit, status: ok ? "pass" : "fail", ...(extra ?? {}) })
    if (!ok) failures.push(`${name}: ${actual} ${unit} > limit ${limit} ${unit}`)
  }

  // 1. @maskera/core 100 KB dense & clean throughput (median + p99 tail)
  const denseChunk =
    "Personnummer 19900101-2385, telefon 070-174 06 58, e-post anna.testsson@example.com, IBAN SE4280000890119146168423.\n"
  const dense100kb = denseChunk.repeat(Math.ceil(100_000 / denseChunk.length)).slice(0, 100_000)
  const cleanChunk = "Detta är vanlig svensk löptext utan några känsliga identifierare i texten.\n"
  const clean100kb = cleanChunk.repeat(Math.ceil(100_000 / cleanChunk.length)).slice(0, 100_000)
  const adversarial50kb = buildAdversarial50kbCorpus()

  const denseStats = measureSync(() => redact(dense100kb))
  record("core.100kbDense.p99", denseStats.p99, BASELINES.performance.core100kbDenseMaxMs, "ms", {
    median: denseStats.median,
    p95: denseStats.p95,
    max: denseStats.max,
  })
  const cleanStats = measureSync(() => redact(clean100kb))
  record("core.100kbClean.p99", cleanStats.p99, BASELINES.performance.core100kbCleanMaxMs, "ms", {
    median: cleanStats.median,
    p95: cleanStats.p95,
    max: cleanStats.max,
  })
  const advStats = measureSync(() => redact(adversarial50kb))
  record("core.adversarial50kb.p99", advStats.p99, BASELINES.performance.coreReDoS50kbMaxMs, "ms", {
    median: advStats.median,
    p95: advStats.p95,
    max: advStats.max,
  })

  // 2. @maskera/files DOCX + PDF latency (median + p99 tail)
  const enc = new TextEncoder()
  const docx = zipSync({
    "[Content_Types].xml": enc.encode(
      '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>',
    ),
    "word/document.xml": enc.encode(
      `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${"<w:p><w:r><w:t>Personnummer 19900101-2385 anna.testsson@example.com</w:t></w:r></w:p>".repeat(40)}</w:body></w:document>`,
    ),
  })
  const docxStats = await measureAsync(() =>
    redactFile(docx, async (t) => redact(t), { fileName: "perf.docx" }),
  )
  record(
    "files.docx40Paragraphs.p99",
    docxStats.p99,
    BASELINES.performance.filesDocxNestedRedactMaxMs,
    "ms",
    { median: docxStats.median, p95: docxStats.p95, max: docxStats.max },
  )

  const pdfDoc = await PDFDocument.create()
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica)
  const page = pdfDoc.addPage([595, 842])
  page.drawText("Patientnummer: 19900101-2385", {
    x: 50,
    y: 740,
    size: 12,
    font,
    color: rgb(0, 0, 0),
  })
  page.drawText("Telefon: 070-174 06 58", { x: 50, y: 715, size: 12, font, color: rgb(0, 0, 0) })
  const pdfBytes = new Uint8Array(await pdfDoc.save())
  const pdfStats = await measureAsync(() =>
    redactFile(pdfBytes, async (t) => redact(t), { fileName: "perf.pdf", verify: true }),
  )
  record("files.pdfBurnVerify.p99", pdfStats.p99, BASELINES.performance.filesPdfRedactMaxMs, "ms", {
    median: pdfStats.median,
    p95: pdfStats.p95,
    max: pdfStats.max,
  })

  // 2b. @maskera/mcp HTTP proxy contract lock & fixed-arrival-rate p99 gate
  const mcpDistEntry = join(ROOT, "packages/mcp/dist/index.js")
  if (existsSync(mcpDistEntry)) {
    const contractRun = spawnSync(
      process.execPath,
      [join(ROOT, "packages/mcp/scripts/proxy-contract-lock.mjs")],
      { cwd: ROOT, encoding: "utf8" },
    )
    if (contractRun.status !== 0) {
      failures.push(
        `mcp.proxy.contractLock failed:\n${(contractRun.stderr || contractRun.stdout || "").trim()}`,
      )
      checks.push({
        name: "mcp.proxy.contractLock",
        actual: 1,
        limit: 0,
        unit: "diffs",
        status: "fail",
      })
    } else {
      checks.push({
        name: "mcp.proxy.contractLock",
        actual: 0,
        limit: 0,
        unit: "diffs",
        status: "pass",
      })
    }

    const loadRun = spawnSync(
      process.execPath,
      [join(ROOT, "packages/mcp/scripts/proxy-load-test.mjs"), "--gate", "--json"],
      { cwd: ROOT, encoding: "utf8" },
    )
    if (loadRun.status !== 0) {
      failures.push(
        `mcp.proxy.loadGate exited ${loadRun.status}:\n${(loadRun.stderr || loadRun.stdout || "").trim()}`,
      )
    } else {
      const loadReport = JSON.parse(loadRun.stdout)
      if (loadReport.upstreamLeaks > 0 || loadReport.totalErrors > 0) {
        failures.push(
          `mcp.proxy.loadGate reported ${loadReport.upstreamLeaks} upstream leak(s) and ${loadReport.totalErrors} error(s)`,
        )
      }
      const proxyChecks = [
        ["mcp.proxy.messagesJson.p99", "messages_json", "mcpProxyMessagesJsonP99MaxMs"],
        ["mcp.proxy.messagesSse.p99", "messages_sse", "mcpProxyMessagesSseP99MaxMs"],
        ["mcp.proxy.receiptsCsv.p99", "receipts_csv", "mcpProxyReceiptsCsvP99MaxMs"],
        ["mcp.proxy.combined.p99", "combined", "mcpProxyCombinedP99MaxMs"],
      ]
      for (const [checkName, endpointKey, baselineKey] of proxyChecks) {
        const ep = loadReport.endpoints?.[endpointKey]
        if (!ep) {
          failures.push(`mcp.proxy.loadGate missing endpoint "${endpointKey}"`)
          continue
        }
        record(checkName, ep.p99, BASELINES.performance[baselineKey], "ms", {
          median: ep.p50,
          p95: ep.p95,
          max: ep.max,
        })
      }
    }
  }

  // 3. Built bundle size budgets
  const directArtifacts = [
    "packages/core/dist/index.js",
    "packages/ner/dist/index.js",
    "packages/files/dist/index.js",
    "packages/mcp/dist/cli.js",
  ]
  for (const rel of directArtifacts) {
    const abs = join(ROOT, rel)
    if (!existsSync(abs)) {
      failures.push(`Missing built artifact: ${rel} (run pnpm build first)`)
      checks.push({
        name: `bundle.${rel}`,
        actual: null,
        limit: BASELINES.bundleBudgetsKb[rel],
        unit: "KB",
        status: "fail",
      })
      continue
    }
    record(`bundle.${rel}`, kb(statSync(abs).size), BASELINES.bundleBudgetsKb[rel], "KB")
    if (rel === "packages/files/dist/index.js") {
      const staticNative = findStaticNativeImport(readFileSync(abs, "utf8"))
      if (staticNative) {
        failures.push(
          `${rel} contains static native import "${staticNative}" (breaks Vite optimizeDeps/browser bundlers; keep specifier dynamic)`,
        )
      }
    }
  }

  // Demo main JS & CSS entry chunks (if apps/demo/dist is built)
  const demoAssetsDir = join(ROOT, "apps/demo/dist/assets")
  if (existsSync(demoAssetsDir)) {
    const files = readdirSync(demoAssetsDir)
    const entryJs = files.find((f) => /^(?:main|index)-[^.]+\.js$/.test(f))
    const entryCss = files.find((f) => /^(?:main|index)-[^.]+\.css$/.test(f))
    if (entryJs) {
      record(
        "bundle.apps/demo/dist/entryJs",
        kb(statSync(join(demoAssetsDir, entryJs)).size),
        BASELINES.bundleBudgetsKb["apps/demo/dist/entryJs"],
        "KB",
      )
    }
    if (entryCss) {
      record(
        "bundle.apps/demo/dist/entryCss",
        kb(statSync(join(demoAssetsDir, entryCss)).size),
        BASELINES.bundleBudgetsKb["apps/demo/dist/entryCss"],
        "KB",
      )
    }

    // Eager startup JS chunk count and total KB (BFS from main entry in Vite manifest)
    const manifestPath = join(ROOT, "apps/demo/dist/.vite/manifest.json")
    if (!existsSync(manifestPath)) {
      failures.push(
        "Missing apps/demo/dist/.vite/manifest.json (enable build.manifest in apps/demo/vite.config.ts)",
      )
    } else {
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
      const entryKey =
        (manifest["index.html"]?.file ? "index.html" : null) ??
        Object.keys(manifest).find(
          (k) =>
            (entryJs && manifest[k]?.file === `assets/${entryJs}`) ||
            (manifest[k]?.name === "main" && manifest[k]?.file?.endsWith(".js")),
        )
      if (!entryKey) {
        failures.push("apps/demo/dist/.vite/manifest.json has no index.html or main JS entry chunk")
      } else {
        const visited = new Set()
        const queue = [entryKey]
        const eagerJsFiles = new Set()
        while (queue.length > 0) {
          const key = queue.shift()
          if (visited.has(key)) continue
          visited.add(key)
          const node = manifest[key]
          if (!node) {
            failures.push(
              `apps/demo/dist/.vite/manifest.json references missing manifest key "${key}"`,
            )
            continue
          }
          if (typeof node.file === "string" && node.file.endsWith(".js")) {
            eagerJsFiles.add(node.file)
          }
          for (const imp of node.imports ?? []) {
            if (!visited.has(imp)) queue.push(imp)
          }
        }
        let totalEagerBytes = 0
        for (const relFile of eagerJsFiles) {
          const absFile = join(ROOT, "apps/demo/dist", relFile)
          if (!existsSync(absFile)) {
            failures.push(`apps/demo/dist/.vite/manifest.json references missing chunk ${relFile}`)
          } else {
            totalEagerBytes += statSync(absFile).size
          }
        }
        record(
          "bundle.apps/demo/dist/maxEagerChunks",
          eagerJsFiles.size,
          BASELINES.bundleBudgetsKb["apps/demo/dist/maxEagerChunks"],
          "chunks",
        )
        record(
          "bundle.apps/demo/dist/eagerJs",
          kb(totalEagerBytes),
          BASELINES.bundleBudgetsKb["apps/demo/dist/eagerJs"],
          "KB",
        )
      }
    }
  }

  // Sibling extension bundles (if present and built)
  for (const file of ["background.js", "content.js", "popup.js", "offscreen.js"]) {
    const key = `maskera-extension/dist/${file}`
    const abs = join(SIBLING_EXT, "dist", file)
    if (existsSync(abs)) {
      record(`bundle.${key}`, kb(statSync(abs).size), BASELINES.bundleBudgetsKb[key], "KB")
    }
  }

  const report = {
    checkedAt: new Date().toISOString(),
    ok: failures.length === 0,
    checks,
    failures,
  }

  if (jsonMode) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    for (const c of checks) {
      const detail =
        typeof c.median === "number"
          ? ` (median ${c.median} ${c.unit}, max ${c.max} ${c.unit})`
          : ""
      console.log(
        `[${c.status.toUpperCase()}] ${c.name}: ${c.actual ?? "missing"} ${c.unit}${detail} (limit ${c.limit} ${c.unit})`,
      )
    }
    if (failures.length > 0) {
      for (const f of failures) console.error(`  - ${f}`)
      console.error(`\nperformance gate: FAIL (${failures.length} budget violation(s))`)
      process.exit(1)
    }
    console.log(`\nperformance gate: PASS (${checks.length} checks within baseline ceilings)`)
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err)
    process.exit(1)
  })
}

#!/usr/bin/env node
/**
 * Deterministic performance & bundle-size baseline gate.
 *
 * Enforces the committed ceilings in docs/qa-baselines.json across:
 *   - @maskera/core 100 KB dense & clean redaction speed
 *   - @maskera/files nested DOCX & PDF redaction speed
 *   - Built JS/CSS bundle sizes across packages/core, packages/ner, packages/files,
 *     packages/mcp, apps/demo, and sibling maskera-extension (when built)
 *
 * Exits non-zero on any ceiling breach so performance or bundle regressions
 * cannot slip past CI or release verification.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join, resolve } from "node:path"
import { performance } from "node:perf_hooks"
import { fileURLToPath, pathToFileURL } from "node:url"
import { redact } from "../../packages/core/dist/index.js"
import { redactFile } from "../../packages/files/dist/index.js"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const filesRequire = createRequire(join(ROOT, "packages/files/package.json"))
const { zipSync } = await import(pathToFileURL(filesRequire.resolve("fflate")).href)
const { PDFDocument, rgb, StandardFonts } = await import(
  pathToFileURL(filesRequire.resolve("pdf-lib")).href
)
const BASELINES = JSON.parse(readFileSync(join(ROOT, "docs/qa-baselines.json"), "utf8"))
const SIBLING_EXT = resolve(ROOT, "../maskera-extension")

function kb(bytes) {
  return Number((bytes / 1024).toFixed(1))
}

function measureMedian(fn, runs = 5) {
  fn() // warmup
  const samples = []
  for (let i = 0; i < runs; i++) {
    const start = performance.now()
    fn()
    samples.push(performance.now() - start)
  }
  samples.sort((a, b) => a - b)
  return Number(samples[Math.floor(samples.length / 2)].toFixed(2))
}

async function measureAsyncMedian(fn, runs = 3) {
  await fn() // warmup
  const samples = []
  for (let i = 0; i < runs; i++) {
    const start = performance.now()
    await fn()
    samples.push(performance.now() - start)
  }
  samples.sort((a, b) => a - b)
  return Number(samples[Math.floor(samples.length / 2)].toFixed(2))
}

async function main() {
  const jsonMode = process.argv.includes("--json")
  const checks = []
  const failures = []

  const record = (name, actual, limit, unit) => {
    const ok = actual <= limit
    checks.push({ name, actual, limit, unit, status: ok ? "pass" : "fail" })
    if (!ok) failures.push(`${name}: ${actual} ${unit} > limit ${limit} ${unit}`)
  }

  // 1. @maskera/core 100 KB dense & clean throughput
  const denseChunk =
    "Personnummer 19900101-2385, telefon 070-174 06 58, e-post anna.testsson@example.com, IBAN SE4280000890119146168423.\n"
  const dense100kb = denseChunk.repeat(Math.ceil(100_000 / denseChunk.length)).slice(0, 100_000)
  const cleanChunk = "Detta är vanlig svensk löptext utan några känsliga identifierare i texten.\n"
  const clean100kb = cleanChunk.repeat(Math.ceil(100_000 / cleanChunk.length)).slice(0, 100_000)

  record(
    "core.100kbDense",
    measureMedian(() => redact(dense100kb)),
    BASELINES.performance.core100kbDenseMaxMs,
    "ms",
  )
  record(
    "core.100kbClean",
    measureMedian(() => redact(clean100kb)),
    BASELINES.performance.core100kbCleanMaxMs,
    "ms",
  )

  // 2. @maskera/files DOCX + PDF latency
  const enc = new TextEncoder()
  const docx = zipSync({
    "[Content_Types].xml": enc.encode(
      '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>',
    ),
    "word/document.xml": enc.encode(
      `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${"<w:p><w:r><w:t>Personnummer 19900101-2385 anna.testsson@example.com</w:t></w:r></w:p>".repeat(40)}</w:body></w:document>`,
    ),
  })
  record(
    "files.docx40Paragraphs",
    await measureAsyncMedian(() =>
      redactFile(docx, async (t) => redact(t), { fileName: "perf.docx" }),
    ),
    BASELINES.performance.filesDocxNestedRedactMaxMs,
    "ms",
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
  record(
    "files.pdfBurnVerify",
    await measureAsyncMedian(() =>
      redactFile(pdfBytes, async (t) => redact(t), { fileName: "perf.pdf", verify: true }),
    ),
    BASELINES.performance.filesPdfRedactMaxMs,
    "ms",
  )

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
  }

  // Sibling extension bundles (if present and built)
  for (const file of ["background.js", "content.js", "popup.js"]) {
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
      console.log(
        `[${c.status.toUpperCase()}] ${c.name}: ${c.actual ?? "missing"} ${c.unit} (limit ${c.limit} ${c.unit})`,
      )
    }
    if (failures.length > 0) {
      console.error(`\nperformance gate: FAIL (${failures.length} budget violation(s))`)
      process.exit(1)
    }
    console.log(`\nperformance gate: PASS (${checks.length} checks within baseline ceilings)`)
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})

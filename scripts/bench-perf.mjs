#!/usr/bin/env node
/**
 * Unified performance benchmark for Maskera across all layers:
 *   - core:    @maskera/core deterministic rules (100 KB dense PII & clean Swedish prose)
 *   - ner:     maskera ONNX NER on Node CPU (short, cached, medium, long, edit-tail, letterless)
 *   - mcp:     @maskera/mcp CLI/proxy/restorer/vault (reuses packages/mcp/scripts/bench-mcp.mjs)
 *              plus bounded hyphenated-compound probing on a 14 KB document
 *   - browser: optional (--browser or --only=...browser) Playwright worker benchmark
 *              (reuses apps/demo/scripts/bench-browser.mjs)
 *
 * Usage:
 *   pnpm bench:perf
 *   pnpm bench:perf -- --browser
 *   pnpm bench:perf -- --only=core,ner --json
 *   pnpm bench:perf -- --save .tmp/perf-before.json
 *   pnpm bench:perf -- --baseline .tmp/perf-before.json
 */

import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import os from "node:os"
import { dirname, resolve } from "node:path"
import { performance } from "node:perf_hooks"
import { fileURLToPath } from "node:url"
import {
  bootstrapMedianDifference,
  evaluateLoadWarnings,
  median,
  sampleMachineLoad,
} from "./bench-stats.mjs"

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, "..")

export const ALL_SUITES = ["core", "ner", "mcp", "browser"]

export function parseBenchPerfArgs(argv) {
  let json = false
  let includeBrowser = false
  let only = null
  let dtypes = ["q4", "q8"]
  let baseline = null
  let save = null
  let rounds = 1

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--json") {
      json = true
    } else if (arg === "--browser") {
      includeBrowser = true
    } else if (arg.startsWith("--only=")) {
      only = arg
        .slice("--only=".length)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    } else if (arg.startsWith("--dtypes=")) {
      dtypes = arg
        .slice("--dtypes=".length)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    } else if (arg === "--rounds" && argv[i + 1]) {
      rounds = Number(argv[++i])
    } else if (arg.startsWith("--rounds=")) {
      rounds = Number(arg.slice("--rounds=".length))
    } else if (arg === "--baseline" && argv[i + 1]) {
      baseline = argv[++i]
    } else if (arg.startsWith("--baseline=")) {
      baseline = arg.slice("--baseline=".length)
    } else if (arg === "--save" && argv[i + 1]) {
      save = argv[++i]
    } else if (arg.startsWith("--save=")) {
      save = arg.slice("--save=".length)
    }
  }

  if (!Number.isInteger(rounds) || rounds < 1 || rounds > 50) {
    throw new Error(`Invalid --rounds "${rounds}": expected integer 1..50`)
  }
  const suites = only ?? (includeBrowser ? [...ALL_SUITES] : ["core", "ner", "mcp"])
  for (const s of suites) {
    if (!ALL_SUITES.includes(s)) {
      throw new Error(`Unsupported suite "${s}". Expected one of: ${ALL_SUITES.join(", ")}`)
    }
  }
  return { json, suites, dtypes, baseline, save, rounds }
}

/**
 * Synthetic, source-backed Swedish benchmark inputs (Skatteverket test PNR,
 * PTS fictional phone range, Navet test org.nr, RFC 2606 domain, fictional streets).
 */
export function buildBenchCorpus() {
  const densePara =
    "Hej! Kontakta Anna Svensson (född 1985-06-01) på anna.svensson@example.com eller 070-174 06 58. Personnummer 19850601-2387, IBAN SE4280000890119146168423, bankgiro 991-2346, fastighetsbeteckning Provbyn Tallen 4:17, bor på Påhittsgatan 12 lgh 1203 i Göteborg, org.nr 202100-4748, url https://example.com/test?a=1. "
  const coreDense100k = Array(360).fill(densePara).join("\n")
  const coreClean100k = Array(1500)
    .fill("Vanlig svensk brödtext utan epost eller siffror i dokumentet idag. ")
    .join("\n")

  const nerShort =
    "Hej! Kontakta Anna Svensson på anna.svensson@example.com eller 070-174 06 58. Personnummer 19850601-2387, bor på Påhittsgatan 12 i Göteborg och jobbar på Nordiska Teknik AB."
  const makeUniquePara = (i) =>
    `Ärende ${i}: Kontakta Karin Lindqvist${i} på karin${i}@example.com, tel 070-174 06 58, Påhittsgatan ${i + 1} i Uppsala, Nordiska Bolaget ${i} AB.`
  const nerMedium = Array.from({ length: 8 }, (_, i) => makeUniquePara(i)).join("\n\n")
  const nerLong = Array.from({ length: 35 }, (_, i) => makeUniquePara(i)).join("\n\n")
  const nerEditTail = Array.from({ length: 34 }, (_, i) => makeUniquePara(i))
    .concat(["Ärende 34: Ny slutrad med Erik Holm i Malmö på Maskeravägen 3."])
    .join("\n\n")
  const nerLetterless = "19850601-2387 / 070-174 06 58 / 202100-4748"

  return {
    coreDense100k,
    coreClean100k,
    nerShort,
    nerMedium,
    nerLong,
    nerEditTail,
    nerLetterless,
  }
}

function round(n) {
  return Math.round(n * 100) / 100
}

function formatDelta(current, before, currentSamples = null, beforeSamples = null) {
  if (typeof current !== "number" || typeof before !== "number" || before <= 0) return ""
  const ratio = before / Math.max(current, 0.001)
  const label = ratio >= 1 ? `${ratio.toFixed(2)}x faster` : `${(1 / ratio).toFixed(2)}x slower`
  if (
    Array.isArray(currentSamples) &&
    Array.isArray(beforeSamples) &&
    currentSamples.length >= 2 &&
    beforeSamples.length >= 2
  ) {
    const ci = bootstrapMedianDifference(beforeSamples, currentSamples)
    const sigTag = ci.significant ? `95% CI [${ci.ciLowMs}, ${ci.ciHighMs}]ms` : "within noise"
    return ` (was ${before}ms, ${label}, ${sigTag})`
  }
  return ` (was ${before}ms, ${label})`
}

export function formatPerfReport(report, baseline = null) {
  const loadNote = report.host.load
    ? `, load1m=${report.host.load.load1} (${report.host.load.loadPerCore}/core)`
    : ""
  const lines = [
    `Maskera performance benchmark (${report.host.cpu}, ${report.host.cores} cores, node ${report.host.node}${loadNote}):`,
  ]
  for (const warning of report.warnings ?? []) {
    lines.push(`  [warn] ${warning}`)
  }

  if (report.core) {
    const b = baseline?.core
    lines.push(
      `  core (100 KB):      dense=${report.core.dense100kMs}ms (${report.core.denseMbPerSec} MB/s)${formatDelta(report.core.dense100kMs, b?.dense100kMs, report.core.samples?.dense100kMs, b?.samples?.dense100kMs)} | clean=${report.core.clean100kMs}ms (${report.core.cleanMbPerSec} MB/s)${formatDelta(report.core.clean100kMs, b?.clean100kMs, report.core.samples?.clean100kMs, b?.samples?.clean100kMs)}`,
    )
  }

  if (report.ner) {
    for (const [dtype, row] of Object.entries(report.ner)) {
      const b = baseline?.ner?.[dtype]
      if (row.skipped) {
        lines.push(`  ner (${dtype}, CPU):    skipped (${row.skipped})`)
        continue
      }
      lines.push(
        `  ner (${dtype}, CPU):    load=${row.loadMs}ms | short=${row.shortMs}ms${formatDelta(row.shortMs, b?.shortMs)} (cached=${row.shortCachedMs}ms) | med=${row.mediumMs}ms${formatDelta(row.mediumMs, b?.mediumMs)} | long=${row.longMs}ms${formatDelta(row.longMs, b?.longMs)} | editTail=${row.editTailMs}ms${formatDelta(row.editTailMs, b?.editTailMs)} | letterless=${row.letterlessMs}ms`,
      )
    }
  }

  if (report.mcp) {
    const bm = baseline?.mcp
    const r = report.mcp.proxyMultiTurn?.rules
    const o = report.mcp.proxyMultiTurn?.onnx
    lines.push(
      `  mcp proxy rules:    turn1=${r?.turn1Ms}ms${formatDelta(r?.turn1Ms, bm?.proxyMultiTurn?.rules?.turn1Ms)} -> turn2=${r?.turn2Ms}ms (${r?.speedup}x)`,
    )
    if (o) {
      lines.push(
        `  mcp proxy ONNX:     turn1=${o.turn1Ms}ms${formatDelta(o.turn1Ms, bm?.proxyMultiTurn?.onnx?.turn1Ms)} -> turn2=${o.turn2Ms}ms (${o.speedup}x)`,
      )
    }
  }

  if (report.browser?.targets) {
    const baseByTarget = new Map((baseline?.browser?.targets ?? []).map((t) => [t.target, t]))
    for (const t of report.browser.targets) {
      const b = baseByTarget.get(t.target)
      lines.push(
        `  browser (${t.target.padEnd(6)}):   short=${t.shortMs}ms${formatDelta(t.shortMs, b?.shortMs)} (cached=${t.shortCachedMs}ms) | med=${t.mediumMs}ms${formatDelta(t.mediumMs, b?.mediumMs)} | long=${t.longMs}ms${formatDelta(t.longMs, b?.longMs)} | editTail=${t.editTailMs}ms${formatDelta(t.editTailMs, b?.editTailMs)}`,
      )
    }
  }

  return lines.join("\n")
}

async function benchCore(corpus, rounds = 1) {
  const coreEntry = resolve(REPO_ROOT, "packages/core/dist/index.js")
  if (!existsSync(coreEntry)) {
    throw new Error(`Built @maskera/core not found at ${coreEntry}. Run "pnpm build" first.`)
  }
  const { defaultDetectors, contextualDetectors, heuristicDetectors, redact } = await import(
    coreEntry
  )
  const detectors = [...defaultDetectors, ...contextualDetectors, ...heuristicDetectors]

  for (let i = 0; i < 3; i++) {
    redact(corpus.coreDense100k, { detectors })
    redact(corpus.coreClean100k, { detectors })
  }

  const runs = 10
  const denseSamples = []
  const cleanSamples = []
  let denseCount = 0

  for (let r = 0; r < rounds; r++) {
    const tDense = performance.now()
    for (let i = 0; i < runs; i++) {
      denseCount = redact(corpus.coreDense100k, { detectors }).redactions.length
    }
    denseSamples.push(round((performance.now() - tDense) / runs))

    const tClean = performance.now()
    for (let i = 0; i < runs; i++) {
      redact(corpus.coreClean100k, { detectors })
    }
    cleanSamples.push(round((performance.now() - tClean) / runs))
  }

  const denseMs = median(denseSamples)
  const cleanMs = median(cleanSamples)
  const denseMb = Buffer.byteLength(corpus.coreDense100k, "utf8") / (1024 * 1024)
  const cleanMb = Buffer.byteLength(corpus.coreClean100k, "utf8") / (1024 * 1024)

  return {
    denseChars: corpus.coreDense100k.length,
    cleanChars: corpus.coreClean100k.length,
    denseRedactions: denseCount,
    dense100kMs: round(denseMs),
    clean100kMs: round(cleanMs),
    denseMbPerSec: round(denseMb / (denseMs / 1000)),
    cleanMbPerSec: round(cleanMb / (cleanMs / 1000)),
    ...(rounds > 1 ? { samples: { dense100kMs: denseSamples, clean100kMs: cleanSamples } } : {}),
  }
}

async function benchNer(corpus, dtypes) {
  const nerEntry = resolve(REPO_ROOT, "packages/ner/dist/index.js")
  if (!existsSync(nerEntry)) {
    throw new Error(`Built maskera not found at ${nerEntry}. Run "pnpm build" first.`)
  }
  const { createNerRecognizer, redactWithNer } = await import(nerEntry)
  const localModelsDir = resolve(REPO_ROOT, "apps/demo/public/models")
  const modelMeta = JSON.parse(
    readFileSync(resolve(REPO_ROOT, "apps/demo/src/model-meta.json"), "utf8"),
  )

  const results = {}
  for (const dtype of dtypes) {
    const localOnnx = resolve(
      localModelsDir,
      modelMeta.directory,
      "onnx",
      dtype === "q4" ? "model_q4.onnx" : "model_quantized.onnx",
    )
    const opts = existsSync(localOnnx)
      ? {
          model: modelMeta.directory,
          localModelPath: localModelsDir,
          allowLocalModels: true,
          allowRemoteModels: false,
          dtype,
        }
      : {
          allowLocalModels: false,
          allowRemoteModels: true,
          dtype,
        }

    try {
      const tLoad = performance.now()
      const recognizer = createNerRecognizer(opts)
      await recognizer.ready
      const loadMs = performance.now() - tLoad

      // Warmup
      await redactWithNer("Uppvärmning för Nora Lind i Lund.", { recognizer })

      const tShort = performance.now()
      await redactWithNer(corpus.nerShort, { recognizer })
      const shortMs = performance.now() - tShort

      const tCached = performance.now()
      await redactWithNer(corpus.nerShort, { recognizer })
      const shortCachedMs = performance.now() - tCached

      const tMed = performance.now()
      await redactWithNer(corpus.nerMedium, { recognizer })
      const mediumMs = performance.now() - tMed

      const tLong = performance.now()
      await redactWithNer(corpus.nerLong, { recognizer })
      const longMs = performance.now() - tLong

      const tEdit = performance.now()
      await redactWithNer(corpus.nerEditTail, { recognizer })
      const editTailMs = performance.now() - tEdit

      const tLetterless = performance.now()
      await recognizer.detect(corpus.nerLetterless)
      const letterlessMs = performance.now() - tLetterless

      results[dtype] = {
        loadMs: round(loadMs),
        shortMs: round(shortMs),
        shortCachedMs: round(shortCachedMs),
        mediumMs: round(mediumMs),
        longMs: round(longMs),
        editTailMs: round(editTailMs),
        letterlessMs: round(letterlessMs),
      }
    } catch (err) {
      results[dtype] = { skipped: err instanceof Error ? err.message.split("\n")[0] : String(err) }
    }
  }
  return results
}

function runJsonSubprocess(scriptPath, args, cwd) {
  const res = spawnSync(process.execPath, [scriptPath, ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  })
  if (res.error) throw res.error
  if (res.status !== 0) {
    throw new Error(`${scriptPath} exited with ${res.status}:\n${res.stderr || res.stdout}`)
  }
  return JSON.parse(res.stdout)
}

async function main() {
  const args = parseBenchPerfArgs(process.argv.slice(2))
  const corpus = buildBenchCorpus()
  const cpus = os.cpus()
  const load = sampleMachineLoad({ cores: cpus.length })
  const warnings = evaluateLoadWarnings(load)
  const report = {
    measuredAt: new Date().toISOString(),
    rounds: args.rounds,
    host: {
      cpu: cpus[0]?.model ?? "unknown",
      cores: cpus.length,
      node: process.version,
      load,
    },
    warnings,
  }

  if (args.suites.includes("core")) {
    report.core = await benchCore(corpus, args.rounds)
  }
  if (args.suites.includes("ner")) {
    report.ner = await benchNer(corpus, args.dtypes)
  }
  if (args.suites.includes("mcp")) {
    report.mcp = runJsonSubprocess(
      resolve(REPO_ROOT, "packages/mcp/scripts/bench-mcp.mjs"),
      ["--json"],
      resolve(REPO_ROOT, "packages/mcp"),
    )
  }
  if (args.suites.includes("browser")) {
    report.browser = runJsonSubprocess(
      resolve(REPO_ROOT, "apps/demo/scripts/bench-browser.mjs"),
      ["--json"],
      resolve(REPO_ROOT, "apps/demo"),
    )
  }

  if (args.save) {
    const dest = resolve(process.cwd(), args.save)
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, `${JSON.stringify(report, null, 2)}\n`)
  }
  const baseline = args.baseline
    ? JSON.parse(readFileSync(resolve(process.cwd(), args.baseline), "utf8"))
    : null

  if (args.json) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    console.log(formatPerfReport(report, baseline))
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  })
}

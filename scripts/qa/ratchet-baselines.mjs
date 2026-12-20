#!/usr/bin/env node
/**
 * Automatic monotonic baseline ratchet for Maskera QA baselines.
 *
 * Tracks consecutive green runs in a local state file (`--history=<path>`, default
 * `tmp/baseline-history.json`). When a metric beats its current ceiling by >10%
 * for 3 consecutive green runs, proposes a strictly tighter baseline (NEVER looser!).
 *
 * Usage:
 *   node scripts/qa/ratchet-baselines.mjs --record=<perf-or-stress.json> [--history=tmp/baseline-history.json]
 *   node scripts/qa/ratchet-baselines.mjs --check [--history=tmp/baseline-history.json] [--json]
 *   node scripts/qa/ratchet-baselines.mjs --apply [--history=tmp/baseline-history.json]
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const BASELINES_PATH = join(ROOT, "docs/qa-baselines.json")
const DEFAULT_HISTORY_PATH = join(ROOT, "tmp/baseline-history.json")

/**
 * Headroom multipliers for monotonic ratcheting:
 * - Timing & heap metrics run on Jarvis (4-core Pi 5) alongside background services,
 *   so 2.0x absorbs V8 GC and CPU contention without false nightly self-heal alerts.
 * - Bundle sizes are deterministic, so 1.10x leaves ~10% headroom for small edits.
 */
export const TIMING_HEAP_MARGIN = 2.0
export const BUNDLE_MARGIN = 1.1

/** Map check-performance / check-stress check names -> docs/qa-baselines.json pointer. */
export const METRIC_MAP = {
  "core.100kbDense.p99": {
    section: "performance",
    key: "core100kbDenseMaxMs",
    minFloor: 20,
    margin: TIMING_HEAP_MARGIN,
  },
  "core.100kbClean.p99": {
    section: "performance",
    key: "core100kbCleanMaxMs",
    minFloor: 20,
    margin: TIMING_HEAP_MARGIN,
  },
  "core.adversarial50kb.p99": {
    section: "performance",
    key: "coreReDoS50kbMaxMs",
    minFloor: 20,
    margin: TIMING_HEAP_MARGIN,
  },
  "files.docx40Paragraphs.p99": {
    section: "performance",
    key: "filesDocxNestedRedactMaxMs",
    minFloor: 35,
    margin: TIMING_HEAP_MARGIN,
  },
  "files.pdfBurnVerify.p99": {
    section: "performance",
    key: "filesPdfRedactMaxMs",
    minFloor: 150,
    margin: TIMING_HEAP_MARGIN,
  },
  "mcp.proxy.messagesJson.p99": {
    section: "performance",
    key: "mcpProxyMessagesJsonP99MaxMs",
    minFloor: 5,
    margin: TIMING_HEAP_MARGIN,
  },
  "mcp.proxy.messagesSse.p99": {
    section: "performance",
    key: "mcpProxyMessagesSseP99MaxMs",
    minFloor: 5,
    margin: TIMING_HEAP_MARGIN,
  },
  "mcp.proxy.receiptsCsv.p99": {
    section: "performance",
    key: "mcpProxyReceiptsCsvP99MaxMs",
    minFloor: 3,
    margin: TIMING_HEAP_MARGIN,
  },
  "mcp.proxy.combined.p99": {
    section: "performance",
    key: "mcpProxyCombinedP99MaxMs",
    minFloor: 6,
    margin: TIMING_HEAP_MARGIN,
  },
  "stress.core5mb.p99": {
    section: "stress",
    key: "core5mbMaxMs",
    minFloor: 150,
    margin: TIMING_HEAP_MARGIN,
  },
  "stress.core5mb.heapDelta": {
    section: "stress",
    key: "core5mbHeapGrowthMaxMb",
    minFloor: 20,
    margin: TIMING_HEAP_MARGIN,
  },
  "stress.core10kUniquePii.p99": {
    section: "stress",
    key: "core10kUniquePiiMaxMs",
    minFloor: 20,
    margin: TIMING_HEAP_MARGIN,
  },
  "stress.core10kUniquePii.heapDelta": {
    section: "stress",
    key: "core10kUniquePiiHeapGrowthMaxMb",
    minFloor: 15,
    margin: TIMING_HEAP_MARGIN,
  },
  "stress.filesLargeDocx.p99": {
    section: "stress",
    key: "filesLargeDocxMaxMs",
    minFloor: 25,
    margin: TIMING_HEAP_MARGIN,
  },
  "stress.filesLargePdf.p99": {
    section: "stress",
    key: "filesLargePdfMaxMs",
    minFloor: 500,
    margin: TIMING_HEAP_MARGIN,
  },
  "stress.filesImage4kOcr.p99": {
    section: "stress",
    key: "filesImage4kOcrMaxMs",
    minFloor: 1500,
    margin: TIMING_HEAP_MARGIN,
  },
  "stress.filesImageOcrBatch10.elapsed": {
    section: "stress",
    key: "filesImageOcrBatch10MaxMs",
    minFloor: 2000,
    margin: TIMING_HEAP_MARGIN,
  },
  "stress.filesScannedPdfOcr3p.elapsed": {
    section: "stress",
    key: "filesScannedPdfOcr3pMaxMs",
    minFloor: 2500,
    margin: TIMING_HEAP_MARGIN,
  },
  "stress.filesImageOcr.heapDelta": {
    section: "stress",
    key: "filesImageOcrHeapGrowthMaxMb",
    minFloor: 25,
    margin: TIMING_HEAP_MARGIN,
  },
  "stress.nerParallel16.elapsed": {
    section: "stress",
    key: "nerParallel16MaxMs",
    minFloor: 200,
    margin: TIMING_HEAP_MARGIN,
  },
  "stress.mcpPrivacyBurst.elapsed": {
    section: "stress",
    key: "mcpPrivacyBurstMaxMs",
    minFloor: 150,
    margin: TIMING_HEAP_MARGIN,
  },
  "stress.mcpPrivacyBurst.heapDelta": {
    section: "stress",
    key: "mcpPrivacyBurstHeapGrowthMaxMb",
    minFloor: 25,
    margin: TIMING_HEAP_MARGIN,
  },
  "bundle.packages/core/dist/index.js": {
    section: "bundleBudgetsKb",
    key: "packages/core/dist/index.js",
    minFloor: 15,
    margin: BUNDLE_MARGIN,
  },
  "bundle.packages/ner/dist/index.js": {
    section: "bundleBudgetsKb",
    key: "packages/ner/dist/index.js",
    minFloor: 30,
    margin: BUNDLE_MARGIN,
  },
  "bundle.packages/files/dist/index.js": {
    section: "bundleBudgetsKb",
    key: "packages/files/dist/index.js",
    minFloor: 30,
    margin: BUNDLE_MARGIN,
  },
  "bundle.packages/mcp/dist/cli.js": {
    section: "bundleBudgetsKb",
    key: "packages/mcp/dist/cli.js",
    minFloor: 150,
    margin: BUNDLE_MARGIN,
  },
}

export const CONSECUTIVE_REQUIRED = 3
export const IMPROVEMENT_RATIO = 0.9 // Must be >10% better (< 90% of current ceiling)

export function loadHistory(historyPath) {
  if (!existsSync(historyPath)) return { schemaVersion: 1, metrics: {} }
  try {
    const parsed = JSON.parse(readFileSync(historyPath, "utf8"))
    if (parsed && typeof parsed === "object" && parsed.metrics) return parsed
  } catch {
    // Ignore corrupt local history and restart cleanly
  }
  return { schemaVersion: 1, metrics: {} }
}

/**
 * Pure update: records a single report's measurements into rolling metric streaks.
 * Non-green reports reset the recorded streak so noisy/failing runs never ratchet.
 */
export function recordRunIntoHistory(history, report) {
  const next = {
    schemaVersion: 1,
    updatedAt: new Date().toISOString(),
    metrics: structuredClone(history.metrics ?? {}),
  }
  if (report?.ok !== true || !Array.isArray(report.checks)) {
    // Reset streaks on failed run
    for (const k of Object.keys(next.metrics)) next.metrics[k] = []
    return next
  }
  for (const check of report.checks) {
    if (
      check.status !== "pass" ||
      typeof check.actual !== "number" ||
      !Number.isFinite(check.actual)
    ) {
      continue
    }
    if (!METRIC_MAP[check.name]) continue
    const list = Array.isArray(next.metrics[check.name]) ? [...next.metrics[check.name]] : []
    list.push({ at: report.checkedAt ?? new Date().toISOString(), value: check.actual })
    // Keep last 10 green samples per metric
    next.metrics[check.name] = list.slice(-10)
  }
  return next
}

/**
 * Pure proposal generator: computes strictly tighter ceilings when ALL of the
 * last `CONSECUTIVE_REQUIRED` green runs beat the current ceiling by >10%.
 * Guarantees proposedValue < currentCeiling (monotonic downward only).
 */
export function computeRatchetProposals(baselines, history) {
  const proposals = []
  for (const [metricName, spec] of Object.entries(METRIC_MAP)) {
    const current = baselines?.[spec.section]?.[spec.key]
    if (typeof current !== "number" || !Number.isFinite(current)) continue
    const samples = history?.metrics?.[metricName]
    if (!Array.isArray(samples) || samples.length < CONSECUTIVE_REQUIRED) continue
    const recent = samples.slice(-CONSECUTIVE_REQUIRED).map((s) => s.value)
    const threshold = current * IMPROVEMENT_RATIO
    if (!recent.every((v) => v < threshold)) continue

    const worstRecent = Math.max(...recent)
    const candidate = Math.max(spec.minFloor, Math.ceil(worstRecent * spec.margin))
    // Monotonic guard: ONLY tighten downward, and require at least 5% real reduction
    if (candidate >= current || candidate > current * 0.95) continue

    proposals.push({
      metric: metricName,
      section: spec.section,
      key: spec.key,
      current,
      proposed: candidate,
      recentMax: worstRecent,
      recentSamples: recent,
      reductionPct: Number((((current - candidate) / current) * 100).toFixed(1)),
    })
  }
  return proposals
}

/**
 * Pure monotonic applier: refuses ANY loosening (proposed >= current).
 */
export function applyRatchetProposals(baselines, proposals) {
  const next = structuredClone(baselines)
  for (const p of proposals) {
    const current = next?.[p.section]?.[p.key]
    if (typeof current !== "number") {
      throw new Error(`Cannot ratchet unknown baseline ${p.section}.${p.key}`)
    }
    if (p.proposed >= current) {
      throw new Error(
        `Refusing to loosen baseline ${p.section}.${p.key}: proposed ${p.proposed} >= current ${current}`,
      )
    }
    next[p.section][p.key] = p.proposed
  }
  if (proposals.length > 0) {
    next.updatedAt = new Date().toISOString().slice(0, 10)
  }
  return next
}

function main() {
  const argv = process.argv.slice(2)
  let historyPath = DEFAULT_HISTORY_PATH
  let recordPath = null
  let apply = false
  let jsonMode = false

  for (const arg of argv) {
    if (arg.startsWith("--history=")) historyPath = resolve(arg.slice("--history=".length))
    else if (arg.startsWith("--record=")) recordPath = resolve(arg.slice("--record=".length))
    else if (arg === "--apply") apply = true
    else if (arg === "--json") jsonMode = true
  }

  let history = loadHistory(historyPath)
  if (recordPath) {
    const report = JSON.parse(readFileSync(recordPath, "utf8"))
    history = recordRunIntoHistory(history, report)
    mkdirSync(dirname(historyPath), { recursive: true })
    writeFileSync(historyPath, `${JSON.stringify(history, null, 2)}\n`, "utf8")
  }

  const baselines = JSON.parse(readFileSync(BASELINES_PATH, "utf8"))
  const proposals = computeRatchetProposals(baselines, history)

  if (apply && proposals.length > 0) {
    const tightened = applyRatchetProposals(baselines, proposals)
    writeFileSync(BASELINES_PATH, `${JSON.stringify(tightened, null, 2)}\n`, "utf8")
  }

  const out = {
    checkedAt: new Date().toISOString(),
    applied: apply && proposals.length > 0,
    proposalCount: proposals.length,
    proposals,
  }

  if (jsonMode) {
    console.log(JSON.stringify(out, null, 2))
  } else if (proposals.length === 0) {
    console.log(
      "baseline-ratchet: no tightening proposals yet (requires 3 consecutive green runs >10% below ceiling)",
    )
  } else {
    for (const p of proposals) {
      console.log(
        `[${apply ? "APPLIED" : "PROPOSED"}] ${p.section}.${p.key}: ${p.current} -> ${p.proposed} (-${p.reductionPct}%, last 3 max=${p.recentMax})`,
      )
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main()
}

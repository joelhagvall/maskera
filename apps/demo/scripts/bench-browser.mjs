#!/usr/bin/env node
/**
 * Reusable browser latency benchmark for Maskera's built production worker
 * (`apps/demo/dist/assets/ner.worker-*.js`).
 *
 * Uses Playwright (already installed in apps/demo) against a local static
 * server serving the exact production COOP + COEP headers, measuring:
 *   - Chromium WebGPU (`device: "auto"` default path)
 *   - Chromium WASM fallback (GPU disabled, multi-threaded SharedArrayBuffer)
 *   - WebKit (Safari engine, `device: "auto"`)
 *
 * Usage:
 *   pnpm bench:browser
 *   pnpm bench:browser -- --targets=webgpu,wasm --json
 *   pnpm bench:browser -- --save .tmp/browser-before.json
 *   pnpm bench:browser -- --baseline .tmp/browser-before.json
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import http from "node:http"
import { dirname, extname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { chromium, webkit } from "playwright"

const HERE = dirname(fileURLToPath(import.meta.url))
const DEMO_ROOT = resolve(HERE, "..")
const DIST_DIR = resolve(DEMO_ROOT, "dist")

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".onnx": "application/octet-stream",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
}

export const ALL_TARGETS = ["webgpu", "wasm", "webkit"]

export function parseBenchBrowserArgs(argv) {
  let json = false
  let targets = [...ALL_TARGETS]
  let baseline = null
  let save = null

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--json") {
      json = true
    } else if (arg.startsWith("--targets=")) {
      targets = arg
        .slice("--targets=".length)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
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

  for (const t of targets) {
    if (!ALL_TARGETS.includes(t)) {
      throw new Error(`Unsupported target "${t}". Expected one of: ${ALL_TARGETS.join(", ")}`)
    }
  }
  return { json, targets, baseline, save }
}

function round(n) {
  return Math.round(n * 100) / 100
}

function startStaticServer(distDir) {
  const server = http.createServer((req, res) => {
    const urlPath = (req.url || "/").split("?")[0]
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin")
    res.setHeader("Cross-Origin-Embedder-Policy", "require-corp")
    let filePath = join(distDir, urlPath === "/" ? "index.html" : urlPath)
    if (existsSync(filePath) && statSync(filePath).isDirectory()) {
      filePath = join(filePath, "index.html")
    }
    if (!existsSync(filePath)) {
      res.statusCode = 404
      res.end("not found")
      return
    }
    res.setHeader("Content-Type", MIME_TYPES[extname(filePath)] || "application/octet-stream")
    res.end(readFileSync(filePath))
  })
  return new Promise((resolveServer) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address()
      resolveServer({ server, port: typeof addr === "object" && addr ? addr.port : 0 })
    })
  })
}

async function runTarget(target, port, workerFile) {
  const browserType = target === "webkit" ? webkit : chromium
  const launchArgs =
    target === "webgpu"
      ? ["--enable-unsafe-webgpu", "--use-gl=angle", "--use-angle=metal"]
      : target === "wasm"
        ? ["--disable-gpu", "--disable-webgpu"]
        : []

  const browser = await browserType.launch({ headless: true, args: launchArgs })
  try {
    const page = await browser.newPage()
    await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "load" })

    const measured = await page.evaluate(async (wf) => {
      const worker = new Worker(`/assets/${wf}`, { type: "module" })
      const tLoad = performance.now()
      await new Promise((resolveReady, rejectReady) => {
        worker.onmessage = (e) => {
          if (e.data.type === "ready") resolveReady(undefined)
          if (e.data.type === "error") rejectReady(new Error("worker error"))
        }
        worker.onerror = (err) => rejectReady(new Error(err.message || "worker script error"))
      })
      const loadMs = performance.now() - tLoad

      let nextId = 1
      const run = (text) =>
        new Promise((resolveRun, rejectRun) => {
          const id = nextId++
          const t0 = performance.now()
          worker.onmessage = (e) => {
            if (e.data.type === "result" && e.data.id === id) {
              if (!e.data.ok) rejectRun(new Error("worker inference failed"))
              else resolveRun({ ms: performance.now() - t0, redactions: e.data.redactions.length })
            }
          }
          worker.postMessage({ id, text })
        })

      // Source-backed synthetic test data (Skatteverket test PNR, PTS phone range, RFC 2606 domain).
      const shortText =
        "Hej! Kontakta Anna Svensson på anna.svensson@example.com eller 070-174 06 58. Personnummer 19850601-2387, bor på Påhittsgatan 12 i Göteborg och jobbar på Nordiska Teknik AB."
      const makePara = (i) =>
        `Ärende ${i}: Kontakta Karin Lindqvist${i} på karin${i}@example.com, tel 070-174 06 58, Påhittsgatan ${i + 1} i Uppsala, Nordiska Bolaget ${i} AB.`
      const mediumText = Array.from({ length: 8 }, (_, i) => makePara(i)).join("\n\n")
      const longText = Array.from({ length: 35 }, (_, i) => makePara(i)).join("\n\n")
      const editTailText = Array.from({ length: 34 }, (_, i) => makePara(i))
        .concat(["Ärende 34: Ny slutrad med Erik Holm i Malmö på Maskeravägen 3."])
        .join("\n\n")

      // First inference warms WebGPU shaders / WASM JIT.
      const warmup = await run("Uppvärmning för Nora Lind i Lund.")
      const shortCold = await run(shortText)
      const shortCached = await run(shortText)
      const medium = await run(mediumText)
      const long = await run(longText)
      const editTail = await run(editTailText)
      worker.terminate()

      return {
        crossOriginIsolated: self.crossOriginIsolated,
        loadMs,
        warmupMs: warmup.ms,
        shortMs: shortCold.ms,
        shortCachedMs: shortCached.ms,
        mediumMs: medium.ms,
        longMs: long.ms,
        editTailMs: editTail.ms,
        chars: {
          short: shortText.length,
          medium: mediumText.length,
          long: longText.length,
        },
        redactions: {
          short: shortCold.redactions,
          medium: medium.redactions,
          long: long.redactions,
          editTail: editTail.redactions,
        },
      }
    }, workerFile)

    return {
      target,
      crossOriginIsolated: measured.crossOriginIsolated,
      loadMs: round(measured.loadMs),
      warmupMs: round(measured.warmupMs),
      shortMs: round(measured.shortMs),
      shortCachedMs: round(measured.shortCachedMs),
      mediumMs: round(measured.mediumMs),
      longMs: round(measured.longMs),
      editTailMs: round(measured.editTailMs),
      chars: measured.chars,
      redactions: measured.redactions,
    }
  } finally {
    await browser.close()
  }
}

function formatDelta(current, before) {
  if (typeof before !== "number" || before <= 0) return ""
  const ratio = before / Math.max(current, 0.01)
  const label = ratio >= 1 ? `${ratio.toFixed(2)}x faster` : `${(1 / ratio).toFixed(2)}x slower`
  return ` (was ${before}ms, ${label})`
}

export function formatBrowserSummary(report, baselineReport = null) {
  const baselineByTarget = new Map((baselineReport?.targets ?? []).map((t) => [t.target, t]))
  const lines = ["Browser worker benchmark (COOP + COEP):"]
  for (const row of report.targets) {
    const base = baselineByTarget.get(row.target)
    lines.push(
      `  ${row.target.padEnd(7)} isolated=${row.crossOriginIsolated} | load=${row.loadMs}ms | short=${row.shortMs}ms${formatDelta(row.shortMs, base?.shortMs)} (cached=${row.shortCachedMs}ms) | med=${row.mediumMs}ms${formatDelta(row.mediumMs, base?.mediumMs)} | long=${row.longMs}ms${formatDelta(row.longMs, base?.longMs)} | editTail=${row.editTailMs}ms${formatDelta(row.editTailMs, base?.editTailMs)}`,
    )
  }
  return lines.join("\n")
}

async function main() {
  const args = parseBenchBrowserArgs(process.argv.slice(2))
  const assetsDir = join(DIST_DIR, "assets")
  if (!existsSync(assetsDir)) {
    throw new Error(
      `Built demo assets not found at ${assetsDir}. Run "pnpm --filter @maskera/demo build" first.`,
    )
  }
  const workerFile = readdirSync(assetsDir).find(
    (f) => f.startsWith("ner.worker-") && f.endsWith(".js"),
  )
  if (!workerFile) {
    throw new Error(`No built ner.worker-*.js found in ${assetsDir}.`)
  }

  const { server, port } = await startStaticServer(DIST_DIR)
  try {
    const results = []
    for (const target of args.targets) {
      results.push(await runTarget(target, port, workerFile))
    }
    const report = {
      measuredAt: new Date().toISOString(),
      workerFile,
      targets: results,
    }
    if (args.save) {
      const dest = resolve(process.cwd(), args.save)
      mkdirSync(dirname(dest), { recursive: true })
      writeFileSync(dest, `${JSON.stringify(report, null, 2)}\n`)
    }
    const baselineReport = args.baseline
      ? JSON.parse(readFileSync(resolve(process.cwd(), args.baseline), "utf8"))
      : null

    if (args.json) {
      console.log(JSON.stringify(report, null, 2))
    } else {
      console.log(formatBrowserSummary(report, baselineReport))
    }
  } finally {
    server.close()
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  })
}

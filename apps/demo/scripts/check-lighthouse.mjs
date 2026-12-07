#!/usr/bin/env node
/**
 * Ratcheted Lighthouse quality gate for @maskera/demo.
 *
 * Serves built apps/demo/dist on loopback, runs Lighthouse across `/` and `/en/`,
 * and enforces the committed category score floors in docs/qa-baselines.json
 * under `lighthouse` (performance, accessibility, bestPractices, seo).
 */
import { execFile } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { dirname, extname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { gzipSync } from "node:zlib"

const execFileAsync = promisify(execFile)

const DEMO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const REPO_ROOT = resolve(DEMO_ROOT, "../..")
const DIST_DIR = join(DEMO_ROOT, "dist")
const REPORTS_DIR = join(DEMO_ROOT, "reports")
const BASELINES = JSON.parse(readFileSync(join(REPO_ROOT, "docs/qa-baselines.json"), "utf8"))

const MIME_BY_EXT = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".wasm": "application/wasm",
  ".onnx": "application/octet-stream",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".woff2": "font/woff2",
  ".ico": "image/x-icon",
}

function startStaticServer(rootDir) {
  const server = createServer((req, res) => {
    const rawPath = (req.url ?? "/").split("?")[0] ?? "/"
    const cleanPath = decodeURIComponent(rawPath).replace(/^\/+/, "")
    const candidates = [
      join(rootDir, cleanPath),
      join(rootDir, cleanPath, "index.html"),
      join(rootDir, "index.html"),
    ]
    let filePath = null
    for (const candidate of candidates) {
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        filePath = candidate
        break
      }
    }
    if (!filePath) {
      res.writeHead(404)
      res.end("Not found")
      return
    }
    const ext = extname(filePath)
    const rawBody = readFileSync(filePath)
    const compressible = /\.(?:html|js|mjs|css|json|svg|txt|md|webmanifest)$/i.test(ext)
    const acceptsGzip = String(req.headers["accept-encoding"] ?? "").includes("gzip")
    const headers = {
      "content-type": MIME_BY_EXT[ext] ?? "application/octet-stream",
      "cross-origin-opener-policy": "same-origin",
      "cross-origin-embedder-policy": "require-corp",
      "cache-control": "public, max-age=3600",
    }
    if (compressible && acceptsGzip) {
      const compressed = gzipSync(rawBody)
      res.writeHead(200, { ...headers, "content-encoding": "gzip", vary: "accept-encoding" })
      res.end(compressed)
      return
    }
    res.writeHead(200, headers)
    res.end(rawBody)
  })
  return new Promise((resolvePromise) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address()
      resolvePromise({ server, origin: `http://127.0.0.1:${addr.port}` })
    })
  })
}

function resolveLighthouseBin() {
  const localBin = join(DEMO_ROOT, "node_modules/.bin/lighthouse")
  if (existsSync(localBin)) return localBin
  const rootBin = join(REPO_ROOT, "node_modules/.bin/lighthouse")
  if (existsSync(rootBin)) return rootBin
  return "lighthouse"
}

export function evaluateLighthouseScores(scores, floors) {
  const mapping = [
    ["performance", "performance"],
    ["accessibility", "accessibility"],
    ["best-practices", "bestPractices"],
    ["seo", "seo"],
  ]
  const failures = []
  for (const [lhKey, baselineKey] of mapping) {
    const actual = scores[lhKey]
    const min = floors[baselineKey]
    if (typeof actual !== "number" || !Number.isFinite(actual)) {
      failures.push(`${lhKey}: missing score (floor ${min})`)
    } else if (actual < min) {
      failures.push(`${lhKey}: ${actual} < floor ${min}`)
    }
  }
  return failures
}

async function main() {
  const jsonMode = process.argv.includes("--json")
  if (!existsSync(join(DIST_DIR, "index.html"))) {
    throw new Error(
      `Missing built demo at ${DIST_DIR}. Run pnpm --filter @maskera/demo build first.`,
    )
  }
  const floors = BASELINES.lighthouse
  if (!floors) {
    throw new Error("Missing lighthouse floors in docs/qa-baselines.json")
  }

  mkdirSync(REPORTS_DIR, { recursive: true })
  const lhBin = resolveLighthouseBin()
  const { server, origin } = await startStaticServer(DIST_DIR)
  const routes = ["/", "/en/"]
  const results = []
  const failures = []

  try {
    const runLighthouseRoute = async (route, outPath) => {
      const chromeFlags = [
        "--headless=new",
        "--no-sandbox",
        "--disable-gpu",
        "--disable-dev-shm-usage",
      ].join(" ")
      await execFileAsync(
        lhBin,
        [
          `${origin}${route}`,
          "--only-categories=performance,accessibility,best-practices,seo",
          `--chrome-flags=${chromeFlags}`,
          "--output=json",
          `--output-path=${outPath}`,
          "--quiet",
        ],
        {
          cwd: DEMO_ROOT,
          maxBuffer: 25 * 1024 * 1024,
          timeout: 120_000,
          env: {
            ...process.env,
            ...(existsSync("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome") &&
            !process.env.CHROME_PATH
              ? { CHROME_PATH: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" }
              : {}),
          },
        },
      )
      const raw = JSON.parse(readFileSync(outPath, "utf8"))
      const scores = {}
      for (const key of ["performance", "accessibility", "best-practices", "seo"]) {
        const s = raw.categories?.[key]?.score
        scores[key] = typeof s === "number" ? Math.round(s * 100) : null
      }
      return { scores, routeFailures: evaluateLighthouseScores(scores, floors) }
    }

    for (const route of routes) {
      const slug =
        route === "/" ? "home-sv" : route.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "")
      const outPath = join(REPORTS_DIR, `lighthouse-${slug}.json`)
      // Allow 1 bounded retry on transient headless-Chrome trace errors or cold
      // single-run performance jitter (never retry accessibility/bp/seo failures).
      let attemptResult
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          attemptResult = await runLighthouseRoute(route, outPath)
          const perfOnlyJitter =
            attemptResult.routeFailures.length === 1 &&
            attemptResult.routeFailures[0]?.startsWith("performance:")
          if (attemptResult.routeFailures.length === 0 || !perfOnlyJitter || attempt === 2) {
            break
          }
          await new Promise((r) => setTimeout(r, 2_000))
        } catch (err) {
          if (attempt === 2) throw err
          await new Promise((r) => setTimeout(r, 2_000))
        }
      }
      const { scores, routeFailures } = attemptResult
      for (const f of routeFailures) failures.push(`${route} ${f}`)
      results.push({ route, scores, ok: routeFailures.length === 0, failures: routeFailures })
    }
  } finally {
    await new Promise((r) => server.close(r))
  }

  const report = {
    checkedAt: new Date().toISOString(),
    ok: failures.length === 0,
    floors,
    results,
    failures,
  }
  writeFileSync(
    join(REPORTS_DIR, "lighthouse-gate.json"),
    `${JSON.stringify(report, null, 2)}\n`,
    "utf8",
  )

  if (jsonMode) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    for (const r of results) {
      const s = r.scores
      console.log(
        `[${r.ok ? "PASS" : "FAIL"}] lighthouse ${r.route}: perf=${s.performance} (min ${floors.performance}), a11y=${s.accessibility} (min ${floors.accessibility}), bp=${s["best-practices"]} (min ${floors.bestPractices}), seo=${s.seo} (min ${floors.seo})`,
      )
    }
    if (!report.ok) {
      console.error(`\nlighthouse gate: FAIL (${failures.length} violation(s))`)
      process.exit(1)
    }
    console.log(`\nlighthouse gate: PASS (${results.length} routes meet ratcheted baselines)`)
  }
  if (!report.ok) process.exit(1)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err)
    process.exit(1)
  })
}

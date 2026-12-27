import { createHash } from "node:crypto"
import {
  createReadStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs"
import { basename, extname, join } from "node:path"
import { fileURLToPath } from "node:url"
import react from "@vitejs/plugin-react"
import { defineConfig, type Plugin } from "vite"
import { registerLocales } from "./src/i18n"
import enCopy from "./src/i18n/en.json"
import svCopy from "./src/i18n/sv.json"
import { summary as independentSummary, sizeMb } from "./src/independentBench"
import { renderRouteHtml } from "./src/routeHtml"
import { getViewPaths, routeHtmlViews, type View } from "./src/routeMeta"

registerLocales({ sv: svCopy, en: enCopy })

function homeProofMetrics() {
  return {
    namesMaskedPct: independentSummary.maskera.names?.maskedPct ?? null,
    maskeraSizeMb: sizeMb("maskera"),
  }
}

/**
 * Drop onnxruntime-web's auto-emitted assets/ort-wasm-*.wasm files from the
 * production bundle. The NER worker sets `wasmPaths = "/ort/"` and loads
 * SHA-256 verified WASM from `/ort/`, so any bundled copy in `dist/assets/`
 * is dead weight (~22 MB).
 */
/**
 * Project large static benchmark and audit evidence JSON files down to the
 * exact fields rendered by `independentBench.ts` and `mcpAudit.ts` during
 * production builds, cutting ~125 KB of unused per-sample/diagnostic JSON from
 * lazy browser chunks while still deriving every number directly from the
 * canonical JSON files on disk.
 */
function projectStaticEvidenceJson(): Plugin {
  const VIRTUAL_PREFIX = "\0maskera-projected:"
  const pickRecord = (
    src: Record<string, unknown> | undefined,
    keys: readonly string[],
  ): Record<string, unknown> => {
    const out: Record<string, unknown> = {}
    if (!src) return out
    for (const k of keys) {
      if (k in src) out[k] = src[k]
    }
    return out
  }

  return {
    name: "project-static-evidence-json",
    apply: "build",
    enforce: "pre",
    async resolveId(source, importer) {
      if (!importer || !source.endsWith(".json")) return null
      const normImporter = importer.replaceAll("\\", "/")
      if (
        !normImporter.endsWith("/src/independentBench.ts") &&
        !normImporter.endsWith("/src/mcpAudit.ts")
      ) {
        return null
      }
      const resolved = await this.resolve(source, importer, { skipSelf: true })
      if (!resolved) return null
      return `${VIRTUAL_PREFIX}${resolved.id}`
    },
    load(id) {
      if (!id.startsWith(VIRTUAL_PREFIX)) return null
      const filePath = id.slice(VIRTUAL_PREFIX.length)
      const fileName = basename(filePath)
      const raw = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>

      const slimCoverage = (
        cell: unknown,
        keepF1: boolean,
      ): Record<string, unknown> | null | undefined => {
        if (cell === null || cell === undefined) return cell as null | undefined
        if (typeof cell !== "object") return cell as never
        const c = cell as Record<string, unknown>
        return {
          masked: c.masked,
          total: c.total,
          maskedPct: c.maskedPct,
          ...(keepF1 && c.f1Pct !== undefined ? { f1Pct: c.f1Pct } : {}),
        }
      }

      const slimSummary = (
        rec: Record<string, unknown> | undefined,
        keys?: readonly string[],
        keepNameF1 = false,
      ) => {
        const out: Record<string, unknown> = {}
        if (!rec) return out
        const list = keys ?? Object.keys(rec)
        for (const k of list) {
          const row = rec[k]
          if (row && typeof row === "object") {
            const r = row as Record<string, unknown>
            const over = r.overMasking as Record<string, unknown> | null | undefined
            out[k] = {
              names: slimCoverage(r.names, keepNameF1),
              namesLowercase: slimCoverage(r.namesLowercase, false),
              places: slimCoverage(r.places, false),
              addresses: slimCoverage(r.addresses, true),
              overMasking: over
                ? {
                    sentences: over.sentences,
                    withDetection: over.withDetection,
                    pct: over.pct,
                  }
                : (over ?? null),
            }
          } else if (k in rec) {
            out[k] = row
          }
        }
        return out
      }

      if (fileName === "benchmark-independent-v28.json") {
        const rawMeta = (raw.systemMeta ?? {}) as Record<
          string,
          { modelSize?: { sizeMb?: number }; latency?: { meanMs?: number | null } }
        >
        const slimMeta: Record<string, unknown> = {}
        for (const [k, v] of Object.entries(rawMeta)) {
          slimMeta[k] = {
            ...(v.modelSize ? { modelSize: { sizeMb: v.modelSize.sizeMb } } : {}),
            ...(v.latency ? { latency: { meanMs: v.latency.meanMs } } : {}),
          }
        }
        const rawSuc3 = (raw.suc3 ?? {}) as Record<
          string,
          {
            cased?: {
              byType?: {
                PER?: { f1Pct?: number; maskedRecallPct?: number }
                ORG?: { f1Pct?: number; maskedRecallPct?: number }
              }
              clean?: { withDetectionPct?: number } | null
            } | null
            lower?: {
              byType?: {
                PER?: { f1Pct?: number; maskedRecallPct?: number }
              }
            } | null
          }
        >
        const slimSuc3: Record<string, unknown> = {}
        for (const k of [
          "maskera",
          "presidio-a-spacy",
          "presidio-b-spacy-se",
          "presidio-c-kb-bert-hbg",
          "presidio-d-combined",
        ]) {
          const entry = rawSuc3[k]
          if (!entry) continue
          slimSuc3[k] = {
            cased: entry.cased
              ? {
                  byType: {
                    PER: {
                      f1Pct: entry.cased.byType?.PER?.f1Pct,
                      maskedRecallPct: entry.cased.byType?.PER?.maskedRecallPct,
                    },
                    ORG: {
                      f1Pct: entry.cased.byType?.ORG?.f1Pct,
                      maskedRecallPct: entry.cased.byType?.ORG?.maskedRecallPct,
                    },
                  },
                  clean: entry.cased.clean
                    ? { withDetectionPct: entry.cased.clean.withDetectionPct }
                    : null,
                }
              : null,
            lower: entry.lower
              ? {
                  byType: {
                    PER: {
                      f1Pct: entry.lower.byType?.PER?.f1Pct,
                      maskedRecallPct: entry.lower.byType?.PER?.maskedRecallPct,
                    },
                  },
                }
              : null,
          }
        }
        return JSON.stringify({
          summary: slimSummary(raw.summary as Record<string, unknown> | undefined),
          suc3: slimSuc3,
          systemMeta: slimMeta,
        })
      }
      if (fileName === "benchmark-extended-v28.json") {
        const full = raw.full as Record<string, unknown> | undefined
        const matched = raw.matched as Record<string, unknown> | undefined
        const metas = raw.metas as Record<
          string,
          { modelDiskMb?: number; cpuLatency?: { meanMs?: number } }
        >
        const slimMetas: Record<string, unknown> = {}
        for (const k of ["gliner-nvidia-pii", "gliner-multi-pii"]) {
          const m = metas?.[k]
          if (m) {
            slimMetas[k] = {
              modelDiskMb: m.modelDiskMb,
              ...(m.cpuLatency ? { cpuLatency: { meanMs: m.cpuLatency.meanMs } } : {}),
            }
          }
        }
        return JSON.stringify({
          full: slimSummary(full, ["gliner-nvidia-pii", "gliner-multi-pii"]),
          matched: slimSummary(matched, ["maskera", "azure-pii-ner", "azure-pii"], true),
          metas: slimMetas,
        })
      }
      if (fileName === "benchmark-release.json") {
        const artifact = raw.artifact as { bytes?: number } | undefined
        return JSON.stringify({ artifact: { bytes: artifact?.bytes ?? 0 } })
      }
      if (fileName === "benchmark-swedish-products-v20.json") {
        const systems = Array.isArray(raw.systems)
          ? (raw.systems as Array<{ id?: string; sizeMb?: number }>)
              .filter((s) => s.id === "swedish-pii" || s.id === "openai-privacy-filter")
              .map((s) => ({ id: s.id, sizeMb: s.sizeMb }))
          : []
        return JSON.stringify({ systems })
      }
      if (fileName === "audit-results.json") {
        const model = raw.model as { revision?: string } | undefined
        const releaseGates = raw.releaseGates as
          | { verdict?: string; release?: boolean; gates?: Array<{ id: string; status: string }> }
          | undefined
        const suites = Array.isArray(raw.suites)
          ? (
              raw.suites as Array<{
                suite: string
                checks?: Array<{ id: string; status: string }>
                metrics?: Record<string, unknown>
              }>
            ).map((s) => {
              const keepMetrics =
                s.suite === "privacy"
                  ? ["canaryLeaks", "canariesTracked", "surfacesChecked"]
                  : s.suite === "security"
                    ? [
                        "mutationsTotal",
                        "mutationsSurvived",
                        "crossSessionLeaks",
                        "failOpenIncidents",
                      ]
                    : s.suite === "offline"
                      ? ["unexpectedEgressAttempts"]
                      : s.suite === "clients"
                        ? ["availableCliClients"]
                        : []
              return {
                suite: s.suite,
                metrics: pickRecord(s.metrics, keepMetrics),
                checks: (s.checks ?? [])
                  .filter(
                    (c) =>
                      c.status !== "PASS" || (s.suite === "clients" && c.id === "local-llm-ollama"),
                  )
                  .map((c) => ({ id: c.id, status: c.status })),
              }
            })
          : []
        return JSON.stringify({
          commitSha: raw.commitSha,
          model: { revision: model?.revision },
          packageVersion: raw.packageVersion,
          timestamp: raw.timestamp,
          releaseGates: {
            verdict: releaseGates?.verdict,
            release: releaseGates?.release,
            gates: (releaseGates?.gates ?? []).map((g) => ({ id: g.id, status: g.status })),
          },
          suites,
        })
      }
      return null
    },
  }
}

function dropBundledOrtWasm(): Plugin {
  return {
    name: "drop-bundled-ort-wasm",
    apply: "build",
    generateBundle(_options, bundle) {
      for (const fileName of Object.keys(bundle)) {
        if (/(?:^|\/)ort-wasm-.*\.wasm$/.test(fileName)) {
          delete bundle[fileName]
        }
      }
    },
  }
}

function heroAssetHashes(): Record<string, string> {
  const dir = fileURLToPath(new URL("./public/hero", import.meta.url))
  if (!existsSync(dir)) return {}
  const hashes: Record<string, string> = {}
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith(".webp")) continue
    const digest = createHash("sha256")
      .update(readFileSync(join(dir, name)))
      .digest("hex")
      .slice(0, 8)
    hashes[`/hero/${name}`] = digest
  }
  return hashes
}

const ORT_MIME: Record<string, string> = {
  ".mjs": "text/javascript",
  ".wasm": "application/wasm",
}

/**
 * Serve public/ort/ as plain static files in dev. The ONNX runtime loads its
 * WASM loader with a runtime `import("/ort/....mjs")`, and Vite's dev server
 * refuses module imports of files in public/ (in the production build they
 * are ordinary static files, so this is a dev-only problem). Registered via
 * configureServer, this middleware runs before Vite's internal ones and
 * answers the request before the refusal kicks in. Answering early also skips
 * Vite's `server.headers`, so the middleware copies them: ORT spawns its
 * pthread workers from this same .mjs, and under COEP require-corp Chrome
 * blocks a worker script that lacks COEP (ERR_BLOCKED_BY_RESPONSE), which
 * leaves the model stuck at "starting".
 */
function serveOrtInDev(): Plugin {
  return {
    name: "serve-ort-in-dev",
    apply: "serve",
    configureServer(server) {
      const dir = fileURLToPath(new URL("./public/ort", import.meta.url))
      server.middlewares.use("/ort", (req, res, next) => {
        const name = basename((req.url ?? "").split("?")[0])
        const type = ORT_MIME[extname(name)]
        const file = join(dir, name)
        if (!type || !existsSync(file)) return next()
        for (const [key, value] of Object.entries(server.config.server.headers ?? {})) {
          if (value !== undefined) res.setHeader(key, value)
        }
        res.setHeader("Content-Type", type)
        createReadStream(file).pipe(res)
      })
    },
  }
}

/**
 * Match Cloudflare Worker sub-route resolution in `vite preview` so `/tjanster`
 * serves `dist/tjanster/index.html` instead of falling back to the root shell
 * (which causes React hydration mismatch #418 without a trailing slash).
 */
function serveSubroutesInPreview(): Plugin {
  return {
    name: "serve-subroutes-in-preview",
    configurePreviewServer(server) {
      const distDir = fileURLToPath(new URL("./dist", import.meta.url))
      server.middlewares.use((req, _res, next) => {
        if (!req.url) return next()
        const [pathname, query] = req.url.split("?")
        if (pathname && pathname !== "/" && !pathname.endsWith("/") && !extname(pathname)) {
          const candidate = join(distDir, pathname.slice(1), "index.html")
          if (existsSync(candidate)) {
            req.url = `${pathname}/index.html${query ? `?${query}` : ""}`
          }
        }
        next()
      })
    },
  }
}

// Localized HTML shells are generated from src/meta.ts (the same data
// applyViewMeta uses for SPA navigation), so titles, descriptions and locale
// alternates cannot drift from the client. Written at config load so dev,
// build, preview and vitest all see fresh files; the output is gitignored.
// The Swedish index stays hand-authored with its richer JSON-LD @graph.
const routeInputs: Record<string, string> = {
  index: fileURLToPath(new URL("./index.html", import.meta.url)),
}
for (const locale of ["sv", "en"] as const) {
  const paths = getViewPaths(locale)
  const views: readonly View[] = locale === "sv" ? routeHtmlViews : ["demo", ...routeHtmlViews]
  for (const view of views) {
    const path = paths[view]
    const dir = fileURLToPath(new URL(`.${path}`, import.meta.url))
    const outFile = join(dir, "index.html")
    const renderedHtml = renderRouteHtml(view, locale)
    if (!existsSync(outFile) || readFileSync(outFile, "utf8") !== renderedHtml) {
      mkdirSync(dir, { recursive: true })
      writeFileSync(outFile, renderedHtml)
    }
    routeInputs[path.slice(1).replaceAll("/", "-")] = outFile
  }
}

export default defineConfig({
  plugins: [
    projectStaticEvidenceJson(),
    react(),
    serveOrtInDev(),
    serveSubroutesInPreview(),
    dropBundledOrtWasm(),
  ],
  define: {
    __HERO_ASSET_HASHES__: JSON.stringify(heroAssetHashes()),
    __HOME_PROOF_METRICS__: JSON.stringify(homeProofMetrics()),
  },
  // BENCH=1 also builds bench.html (the latency bench page, never deployed);
  // see scripts/bench-browser.mjs.
  build: {
    manifest: true,
    rollupOptions: {
      input:
        process.env.BENCH === "1"
          ? {
              ...routeInputs,
              bench: fileURLToPath(new URL("./bench.html", import.meta.url)),
            }
          : routeInputs,
    },
  },
  // host: true exposes the dev server on the LAN so you can open it on a phone.
  // COOP+COEP enables crossOriginIsolated so ONNX Runtime WASM fallback uses
  // SharedArrayBuffer multi-threading (same headers as vercel.json).
  server: {
    port: 5180,
    open: true,
    host: true,
    headers: {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
    },
  },
  preview: {
    headers: {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
    },
  },
  // Transformers.js / onnxruntime-web don't play well with esbuild prebundling.
  optimizeDeps: { exclude: ["@huggingface/transformers"] },
  // The NER worker dynamic-imports Transformers.js, which needs code
  // splitting inside the worker bundle, and only the ES format supports that.
  worker: { format: "es", plugins: () => [dropBundledOrtWasm()] },
})

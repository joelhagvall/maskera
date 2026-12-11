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
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "index.html"), renderRouteHtml(view, locale))
    routeInputs[path.slice(1).replaceAll("/", "-")] = join(dir, "index.html")
  }
}

export default defineConfig({
  plugins: [react(), serveOrtInDev(), serveSubroutesInPreview(), dropBundledOrtWasm()],
  define: {
    __HERO_ASSET_HASHES__: JSON.stringify(heroAssetHashes()),
    __HOME_PROOF_METRICS__: JSON.stringify(homeProofMetrics()),
  },
  // BENCH=1 also builds bench.html (the latency bench page, never deployed);
  // see scripts/bench-browser.mjs.
  build: {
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

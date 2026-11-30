#!/usr/bin/env node
/**
 * Prepares apps/demo/dist for Cloudflare Workers Static Assets deployment:
 * 1. Writes dist/.assetsignore so large R2-backed trees (models/, ort/) are
 *    excluded from Workers Static Assets while keeping dist/ intact for local
 *    vite preview, prova and E2E tests.
 * 2. Writes dist/_headers from src/site-headers.ts so Asset Worker routes
 *    (/assets/*, /fonts/*, /hero/*) share the exact CSP and cache headers.
 * 3. Asserts every remaining uploaded static asset is strictly under
 *    Cloudflare's 25 MiB per-file limit.
 */
import { existsSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { renderCloudflareHeadersFile } from "../src/site-headers.ts"

const DEMO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)))
const DIST_DIR = join(DEMO_ROOT, "dist")
const CF_ASSET_LIMIT_BYTES = 25 * 1024 * 1024

const IGNORED_PREFIXES = ["models/", "ort/"]
const IGNORED_FILES = new Set([".assetsignore", "_headers", "bench.html", ".DS_Store"])

if (!existsSync(join(DIST_DIR, "index.html"))) {
  console.error(`Missing built demo at ${DIST_DIR}. Run pnpm --filter @maskera/demo build first.`)
  process.exit(1)
}

const assetsIgnore = [
  "# Exclude R2-backed model weights and ONNX WASM runtimes from Workers Static Assets.",
  "models/**",
  "ort/**",
  "bench.html",
  ".DS_Store",
  "",
].join("\n")

writeFileSync(join(DIST_DIR, ".assetsignore"), assetsIgnore, "utf8")
writeFileSync(join(DIST_DIR, "_headers"), renderCloudflareHeadersFile(), "utf8")

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      walk(full, out)
    } else if (entry.isFile()) {
      out.push(full)
    }
  }
  return out
}

const files = walk(DIST_DIR)
const oversized = []
let uploadedCount = 0
let largest = { rel: "", bytes: 0 }

for (const file of files) {
  const rel = relative(DIST_DIR, file).replaceAll("\\", "/")
  if (IGNORED_FILES.has(rel) || IGNORED_PREFIXES.some((prefix) => rel.startsWith(prefix))) {
    continue
  }
  const size = statSync(file).size
  uploadedCount += 1
  if (size > largest.bytes) largest = { rel, bytes: size }
  if (size >= CF_ASSET_LIMIT_BYTES) {
    oversized.push({ rel, size })
  }
}

if (oversized.length > 0) {
  for (const item of oversized) {
    console.error(
      `Cloudflare static asset limit exceeded (>= 25 MiB): ${item.rel} (${item.size} bytes)`,
    )
  }
  console.error("Move large files to R2 and exclude them in dist/.assetsignore.")
  process.exit(1)
}

const largestMiB = (largest.bytes / (1024 * 1024)).toFixed(2)
console.log(
  `cloudflare assets ready: ${uploadedCount} files under 25 MiB (largest: ${largest.rel} at ${largestMiB} MiB)`,
)

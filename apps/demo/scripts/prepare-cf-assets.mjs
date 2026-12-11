#!/usr/bin/env node
/**
 * Prepares apps/demo/dist for Cloudflare Workers Static Assets deployment:
 * 1. Verifies every model file against src/model-integrity.json and every
 *    ONNX WASM binary against src/ort-integrity.json so build-time drift fails
 *    before anything ships to Workers Static Assets or R2.
 * 2. Writes dist/.assetsignore so ONLY large binary R2-backed files
 *    (models/<dir>/onnx/** and ort/*.wasm) are excluded from Workers Static
 *    Assets while keeping dist/ intact for local vite preview, prova and E2E
 *    tests. Small model metadata/tokenizer files and executable ort/*.mjs
 *    loaders stay inside immutable Workers Static Assets (zero JS from R2).
 * 3. Writes dist/_headers from src/site-headers.ts so Asset Worker routes
 *    (/assets/*, /fonts/*, /hero/*) share the exact CSP and cache headers.
 * 4. Asserts every remaining uploaded static asset is strictly under
 *    Cloudflare's 25 MiB per-file limit.
 */
import { createHash } from "node:crypto"
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import modelIntegrity from "../src/model-integrity.json" with { type: "json" }
import modelMeta from "../src/model-meta.json" with { type: "json" }
import ortIntegrity from "../src/ort-integrity.json" with { type: "json" }
import { renderCloudflareHeadersFile } from "../src/site-headers.ts"

const DEMO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)))
const DIST_DIR = join(DEMO_ROOT, "dist")
const CF_ASSET_LIMIT_BYTES = 25 * 1024 * 1024

const IGNORED_FILES = new Set([".assetsignore", "_headers", "bench.html", ".DS_Store"])

function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex")
}

function isR2BinaryAsset(relPath) {
  return /^models\/[^/]+\/onnx\//.test(relPath) || /^ort\/[^/]+\.wasm$/.test(relPath)
}

if (!existsSync(join(DIST_DIR, "index.html"))) {
  console.error(`Missing built demo at ${DIST_DIR}. Run pnpm --filter @maskera/demo build first.`)
  process.exit(1)
}

// Verify all pinned model files and ONNX WASM runtimes match src/*-integrity.json.
const modelFiles = modelIntegrity.files ?? { "onnx/model_q4.onnx": modelIntegrity.onnxSha256 }
if (modelFiles["onnx/model_q4.onnx"] !== modelIntegrity.onnxSha256) {
  console.error("src/model-integrity.json files['onnx/model_q4.onnx'] !== onnxSha256")
  process.exit(1)
}
for (const [rel, expected] of Object.entries(modelFiles)) {
  const full = join(DIST_DIR, "models", modelMeta.directory, rel)
  if (!existsSync(full)) {
    console.error(`Missing built model file ${full}`)
    process.exit(1)
  }
  const actual = sha256File(full)
  if (actual !== expected) {
    console.error(`Model checksum mismatch for ${rel}: expected ${expected}, got ${actual}`)
    process.exit(1)
  }
}

const ortDir = join(DIST_DIR, "ort")
const distWasm = existsSync(ortDir)
  ? readdirSync(ortDir)
      .filter((f) => f.endsWith(".wasm"))
      .sort()
  : []
const expectedWasm = Object.keys(ortIntegrity).sort()
if (JSON.stringify(distWasm) !== JSON.stringify(expectedWasm)) {
  console.error(
    `Built dist/ort/*.wasm (${distWasm.join(", ")}) != src/ort-integrity.json (${expectedWasm.join(", ")})`,
  )
  process.exit(1)
}
for (const file of distWasm) {
  const actual = sha256File(join(ortDir, file))
  if (actual !== ortIntegrity[file]) {
    console.error(
      `ORT WASM checksum mismatch for ${file}: expected ${ortIntegrity[file]}, got ${actual}`,
    )
    process.exit(1)
  }
}

const assetsIgnore = [
  "# Exclude only large binary R2-backed model weights and ONNX WASM files from",
  "# Workers Static Assets. Executable ort/*.mjs loaders and small model",
  "# config/tokenizer files stay in immutable Workers Static Assets.",
  "models/*/onnx/**",
  "ort/*.wasm",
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
const deadOrtWasm = files
  .map((file) => relative(DIST_DIR, file).replaceAll("\\", "/"))
  .filter((rel) => /^assets\/ort-wasm-.*\.wasm$/.test(rel))
if (deadOrtWasm.length > 0) {
  console.error(
    `Dead bundled ORT WASM found in dist/assets/ (${deadOrtWasm.join(", ")}). The worker serves verified WASM from /ort/; dropBundledOrtWasm in vite.config.ts must strip these.`,
  )
  process.exit(1)
}
const oversized = []
let uploadedCount = 0
let largest = { rel: "", bytes: 0 }

for (const file of files) {
  const rel = relative(DIST_DIR, file).replaceAll("\\", "/")
  if (IGNORED_FILES.has(rel) || isR2BinaryAsset(rel)) {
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

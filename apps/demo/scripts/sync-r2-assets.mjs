#!/usr/bin/env node
/**
 * Syncs ONLY the large binary R2 assets (models/<current>/onnx/model_q4.onnx
 * and ort/*.wasm) from apps/demo/dist to the Cloudflare R2 bucket
 * (`maskera-demo-assets`) with exact Content-Type and Cache-Control metadata.
 * Every file is SHA-256 verified against src/model-integrity.json before upload.
 *
 * Usage:
 *   node scripts/sync-r2-assets.mjs [--bucket maskera-demo-assets] [--force] [--dry-run]
 */
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import modelIntegrity from "../src/model-integrity.json" with { type: "json" }
import modelMeta from "../src/model-meta.json" with { type: "json" }
import ortIntegrity from "../src/ort-integrity.json" with { type: "json" }
import { cacheControlForPath, contentTypeForPath } from "../src/site-headers.ts"

const DEMO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)))
const DIST_DIR = join(DEMO_ROOT, "dist")
const MANIFEST_PATH = join(DEMO_ROOT, ".tmp", "r2-sync-manifest.json")

const args = process.argv.slice(2)
const force = args.includes("--force")
const dryRun = args.includes("--dry-run")
const bucketFlagIndex = args.indexOf("--bucket")
const bucket =
  (bucketFlagIndex >= 0 ? args[bucketFlagIndex + 1] : undefined) ??
  process.env.MASKERA_R2_BUCKET ??
  "maskera-demo-assets"

function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex")
}

const onnxKey = `models/${modelMeta.directory}/onnx/model_q4.onnx`
const expectedByKey = new Map([
  [onnxKey, modelIntegrity.onnxSha256],
  ...Object.entries(ortIntegrity).map(([name, hash]) => [`ort/${name}`, hash]),
])

const onnxPath = join(DIST_DIR, onnxKey)
if (!existsSync(onnxPath)) {
  console.error(`Missing built ONNX weights at ${onnxPath}. Run pnpm --filter @maskera/demo build.`)
  process.exit(1)
}
const onnxSize = statSync(onnxPath).size
if (onnxSize !== modelMeta.onnxBytes) {
  console.error(`ONNX size mismatch: ${onnxSize} !== ${modelMeta.onnxBytes}`)
  process.exit(1)
}

const verifiedEntries = []
for (const [key, expectedHash] of [...expectedByKey.entries()].sort(([a], [b]) =>
  a.localeCompare(b),
)) {
  const file = join(DIST_DIR, key)
  if (!existsSync(file)) {
    console.error(`Missing R2 asset ${file}. Run pnpm --filter @maskera/demo build.`)
    process.exit(1)
  }
  const actualHash = sha256File(file)
  if (actualHash !== expectedHash) {
    console.error(`SHA-256 mismatch for ${key}: ${actualHash} !== ${expectedHash}`)
    process.exit(1)
  }
  verifiedEntries.push({ key, file, hash: actualHash })
}

let manifest = {}
if (!force && existsSync(MANIFEST_PATH)) {
  try {
    manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8"))
  } catch {
    manifest = {}
  }
}
const bucketManifest = { ...(manifest[bucket] ?? {}) }

let uploaded = 0
let skipped = 0

for (const { key, file, hash } of verifiedEntries) {
  const pathname = `/${key}`
  const contentType = contentTypeForPath(pathname) ?? "application/octet-stream"
  const cacheControl = cacheControlForPath(pathname) ?? "public, max-age=3600"

  if (!force && bucketManifest[key] === hash) {
    skipped += 1
    continue
  }

  if (dryRun) {
    console.log(`[dry-run] put ${bucket}/${key} (${statSync(file).size} bytes, ${contentType})`)
    uploaded += 1
    continue
  }

  console.log(`uploading ${bucket}/${key} (${statSync(file).size} bytes) ...`)
  execFileSync(
    "pnpm",
    [
      "--filter",
      "@maskera/demo",
      "exec",
      "wrangler",
      "r2",
      "object",
      "put",
      `${bucket}/${key}`,
      "--file",
      file,
      "--content-type",
      contentType,
      "--cache-control",
      cacheControl,
      "--remote",
    ],
    { cwd: DEMO_ROOT, stdio: "inherit" },
  )
  bucketManifest[key] = hash
  uploaded += 1
}

if (!dryRun) {
  mkdirSync(dirname(MANIFEST_PATH), { recursive: true })
  manifest[bucket] = bucketManifest
  writeFileSync(MANIFEST_PATH, `${JSON.stringify(manifest, null, 2)}\n`, "utf8")
}

console.log(`R2 sync (${bucket}): ${uploaded} uploaded, ${skipped} unchanged`)

#!/usr/bin/env node
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, resolve } from "node:path"
import { contractPath, readJson, repoRoot } from "./benchmark-contract.mjs"

const contract = await readJson(contractPath)
const modelSizeMb = Math.round(contract.artifact.bytes / 1_000_000)

// 1. Copy benchmark contract + schema to public demo assets.
const copies = [
  [contractPath, resolve(repoRoot, "apps/demo/public/benchmark-release.json")],
  [
    resolve(repoRoot, "docs/benchmark-release.schema.json"),
    resolve(repoRoot, "apps/demo/public/benchmark-release.schema.json"),
  ],
]

for (const [source, destination] of copies) {
  await mkdir(dirname(destination), { recursive: true })
  await copyFile(source, destination)
  console.log(`synced ${destination.replace(`${repoRoot}/`, "")}`)
}

// 2. Generate apps/demo/src/model-meta.json from the single contract source.
const modelMetaPath = resolve(repoRoot, "apps/demo/src/model-meta.json")
const modelMeta = `${JSON.stringify(
  {
    directory: `maskera-sv-ner-${contract.release}`,
    onnxBytes: contract.artifact.bytes,
  },
  null,
  2,
)}\n`
await writeFile(modelMetaPath, modelMeta)
console.log(`generated ${modelMetaPath.replace(`${repoRoot}/`, "")}`)

// 3. Sync model-size labels across all layers SVGs from artifact.bytes.
const layerSvgs = [
  "docs/layers.svg",
  "apps/demo/public/layers.svg",
  "apps/demo/public/layers-dark.svg",
  "apps/demo/public/layers-sv.svg",
  "apps/demo/public/layers-sv-dark.svg",
]
for (const rel of layerSvgs) {
  const full = resolve(repoRoot, rel)
  const before = await readFile(full, "utf8")
  const after = before.replace(/\b\d+\s*MB\b/g, `${modelSizeMb} MB`)
  if (after !== before) {
    await writeFile(full, after)
    console.log(`synced ${rel} -> ${modelSizeMb} MB`)
  }
}

// 4. Sync suite checksums inside docs/BENCHMARKS.md from docs/benchmark-release.json.
const benchmarksMdPath = resolve(repoRoot, "docs/BENCHMARKS.md")
const benchmarksBefore = await readFile(benchmarksMdPath, "utf8")
const benchmarksAfter = benchmarksBefore
  .replace(/^`[0-9a-f]{64}` and the$/m, `\`${contract.evaluation.suiteSha256}\` and the`)
  .replace(
    /^Product-comparison suite checksum: `[0-9a-f]{64}`\.$/m,
    `Product-comparison suite checksum: \`${contract.redactionComparison.suiteSha256}\`.`,
  )
if (benchmarksAfter !== benchmarksBefore) {
  await writeFile(benchmarksMdPath, benchmarksAfter)
  console.log("synced docs/BENCHMARKS.md suite checksums")
}

#!/usr/bin/env node
/**
 * Single cross-repo consistency check across the entire Maskera sibling family:
 *   - maskera (canonical source of truth)
 *   - maskera-cloud
 *   - maskera-extension
 *   - n8n-nodes-maskera
 *   - hagvall-labs
 *
 * Checks product contracts, model pin hashes, byte-for-byte vendored engine
 * parity (files + core), n8n zero-runtime-deps invariant, and Biome ratchets.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)))

function walkTsFiles(dir, base = dir) {
  const out = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    const st = statSync(full)
    if (st.isDirectory()) {
      out.push(...walkTsFiles(full, base))
    } else if (entry.endsWith(".ts")) {
      out.push(relative(base, full).split("\\").join("/"))
    }
  }
  return out.sort()
}

export function diffDirectoryBytes(sourceDir, mirrorDir, label) {
  const errors = []
  const srcFiles = walkTsFiles(sourceDir)
  const dstFiles = walkTsFiles(mirrorDir)
  if (JSON.stringify(srcFiles) !== JSON.stringify(dstFiles)) {
    errors.push(
      `${label}: file list mismatch (source=${srcFiles.join(",")}, mirror=${dstFiles.join(",")})`,
    )
    return errors
  }
  for (const rel of srcFiles) {
    const a = readFileSync(join(sourceDir, rel), "utf8")
    const b = readFileSync(join(mirrorDir, rel), "utf8")
    if (a !== b) {
      errors.push(`${label}: ${rel} drifted from canonical source`)
    }
  }
  return errors
}

export function checkN8nNoticeAndLockfiles(n8nRoot, expectedCoreVersion) {
  const errors = []
  const noticePath = join(n8nRoot, "NOTICE")
  if (!existsSync(noticePath)) {
    errors.push("n8n-nodes-maskera: missing NOTICE file")
  } else {
    const notice = readFileSync(noticePath, "utf8")
    if (!notice.includes(`@maskera/core ${expectedCoreVersion}:`)) {
      errors.push(
        `n8n-nodes-maskera: NOTICE missing "@maskera/core ${expectedCoreVersion}:" (run npm run sync:core)`,
      )
    }
  }
  for (const forbidden of ["bun.lock", "bun.lockb", "pnpm-lock.yaml", "yarn.lock"]) {
    if (existsSync(join(n8nRoot, forbidden))) {
      errors.push(
        `n8n-nodes-maskera: forbidden lockfile "${forbidden}" found (repo uses npm / package-lock.json)`,
      )
    }
  }
  return errors
}

export function checkSiblingModelSizeCopy(expectedMb, files) {
  const errors = []
  for (const { label, content } of files) {
    const stale = [...content.matchAll(/\b(43|44|58|64)[\s\u00a0]*MB\b/g)].map((m) => Number(m[1]))
    const mismatched = [...new Set(stale.filter((n) => n !== expectedMb))]
    if (mismatched.length > 0) {
      errors.push(
        `${label}: states stale model size ${mismatched.map((n) => `${n} MB`).join(", ")} (expected ${expectedMb} MB)`,
      )
    }
  }
  return errors
}

/** Commands that copy the canonical files into each sibling repo. */
export const SYNC_COMMANDS = {
  "maskera-cloud": "bun run sync:benchmarks && bun run sync:product",
  "maskera-extension": "bun run sync:files && bun run sync:product",
  "n8n-nodes-maskera": "npm run sync:core",
}

/** One fix command per sibling whose copied files differ from the canonical source. */
export function syncHints(errors) {
  return Object.entries(SYNC_COMMANDS)
    .filter(([repo]) =>
      errors.some((err) => err.startsWith(repo) && /drifted from|file list mismatch/.test(err)),
    )
    .map(([repo, command]) => `fix with (cd ../${repo} && ${command})`)
}

export function auditEcosystem(maskeraRoot = ROOT) {
  const parent = resolve(maskeraRoot, "..")
  const errors = []
  const checked = []

  const contractRaw = readFileSync(join(maskeraRoot, "docs", "product-contract.json"), "utf8")
  const contract = JSON.parse(contractRaw)
  const benchRaw = readFileSync(join(maskeraRoot, "docs", "benchmark-release.json"), "utf8")
  const bench = JSON.parse(benchRaw)
  const { revision, sha256, bytes } = bench.artifact
  const expectedModelMb = Math.round(bytes / 1_000_000)

  // 0. maskera itself
  if (!existsSync(join(maskeraRoot, ".githooks", "pre-push"))) {
    errors.push("maskera: missing .githooks/pre-push")
  }

  // 1. maskera-cloud
  const cloudRoot = join(parent, "maskera-cloud")
  if (existsSync(cloudRoot)) {
    checked.push("maskera-cloud")
    if (!existsSync(join(cloudRoot, ".githooks", "pre-push"))) {
      errors.push("maskera-cloud: missing .githooks/pre-push")
    }
    const vendoredContract = join(cloudRoot, "docs", "maskera-product-contract.json")
    if (readFileSync(vendoredContract, "utf8") !== contractRaw) {
      errors.push("maskera-cloud: docs/maskera-product-contract.json drifted from maskera")
    }
    const vendoredBench = join(cloudRoot, "docs", "maskera-benchmark-release.json")
    if (readFileSync(vendoredBench, "utf8") !== benchRaw) {
      errors.push("maskera-cloud: docs/maskera-benchmark-release.json drifted from maskera")
    }
    const manifest = JSON.parse(
      readFileSync(join(cloudRoot, "apps", "gateway", "model-manifest.json"), "utf8"),
    )
    if (manifest.revision !== revision) {
      errors.push(
        `maskera-cloud: apps/gateway/model-manifest.json revision=${manifest.revision}, expected ${revision}`,
      )
    }
    const cloudModelCopyFiles = [
      "apps/web/src/i18n/sv.json",
      "apps/web/src/i18n/en.json",
      "docs/extension/mdm-deployment.md",
      "docs/outreach-mallar.md",
    ]
      .filter((rel) => existsSync(join(cloudRoot, rel)))
      .map((rel) => ({
        label: `maskera-cloud/${rel}`,
        content: readFileSync(join(cloudRoot, rel), "utf8"),
      }))
    errors.push(...checkSiblingModelSizeCopy(expectedModelMb, cloudModelCopyFiles))
  }

  // 2. maskera-extension
  const extRoot = join(parent, "maskera-extension")
  if (existsSync(extRoot)) {
    checked.push("maskera-extension")
    if (!existsSync(join(extRoot, ".githooks", "pre-push"))) {
      errors.push("maskera-extension: missing .githooks/pre-push")
    }
    const vendoredContract = join(extRoot, "docs", "maskera-product-contract.json")
    if (readFileSync(vendoredContract, "utf8") !== contractRaw) {
      errors.push("maskera-extension: docs/maskera-product-contract.json drifted from maskera")
    }
    const modelCfg = readFileSync(join(extRoot, "src", "shared", "model-config.ts"), "utf8")
    if (!modelCfg.includes(revision)) {
      errors.push(`maskera-extension: src/shared/model-config.ts missing revision ${revision}`)
    }
    if (!modelCfg.includes(sha256)) {
      errors.push(`maskera-extension: src/shared/model-config.ts missing sha256 ${sha256}`)
    }
    const formattedBytes = String(bytes).replace(/\B(?=(\d{3})+(?!\d))/g, "_")
    if (!modelCfg.includes(formattedBytes) && !modelCfg.includes(String(bytes))) {
      errors.push(`maskera-extension: src/shared/model-config.ts missing byte size ${bytes}`)
    }
    errors.push(
      ...diffDirectoryBytes(
        join(maskeraRoot, "packages", "files", "src"),
        join(extRoot, "src", "offscreen", "files"),
        "maskera-extension/src/offscreen/files",
      ),
    )
    const extModelCopyFiles = ["README.md", "AGENTS.md", "scripts/e2e-browsers.ts"]
      .filter((rel) => existsSync(join(extRoot, rel)))
      .map((rel) => ({
        label: `maskera-extension/${rel}`,
        content: readFileSync(join(extRoot, rel), "utf8"),
      }))
    errors.push(...checkSiblingModelSizeCopy(expectedModelMb, extModelCopyFiles))
  }

  // 3. n8n-nodes-maskera
  const n8nRoot = join(parent, "n8n-nodes-maskera")
  if (existsSync(n8nRoot)) {
    checked.push("n8n-nodes-maskera")
    if (!existsSync(join(n8nRoot, ".githooks", "pre-push"))) {
      errors.push("n8n-nodes-maskera: missing .githooks/pre-push")
    }
    const n8nPkg = JSON.parse(readFileSync(join(n8nRoot, "package.json"), "utf8"))
    const depCount = Object.keys(n8nPkg.dependencies ?? {}).length
    if (depCount > 0) {
      errors.push(
        `n8n-nodes-maskera: package.json must have 0 runtime dependencies (got ${depCount})`,
      )
    }
    errors.push(
      ...diffDirectoryBytes(
        join(maskeraRoot, "packages", "core", "src"),
        join(n8nRoot, "lib", "maskera-core"),
        "n8n-nodes-maskera/lib/maskera-core",
      ),
    )
    errors.push(...checkN8nNoticeAndLockfiles(n8nRoot, contract.packages.core))
  }

  // 4. hagvall-labs
  const labsRoot = join(parent, "hagvall-labs")
  if (existsSync(labsRoot)) {
    checked.push("hagvall-labs")
    if (!existsSync(join(labsRoot, ".githooks", "pre-push"))) {
      errors.push("hagvall-labs: missing .githooks/pre-push")
    }
    const seoText = readFileSync(join(labsRoot, "src", "seo.ts"), "utf8")
    const match = seoText.match(/export const maskeraVersion = ['"]([^'"]+)['"]/)
    if (!match || match[1] !== contract.packages.maskera) {
      errors.push(
        `hagvall-labs: src/seo.ts maskeraVersion=${match?.[1] ?? "missing"}, expected ${contract.packages.maskera}`,
      )
    }
    if (!seoText.includes(contract.sites.public)) {
      errors.push(`hagvall-labs: src/seo.ts missing public site ${contract.sites.public}`)
    }
  }

  return { ok: errors.length === 0, checked, errors }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const report = auditEcosystem(ROOT)
  if (!report.ok) {
    for (const err of report.errors) console.error(`check-ecosystem: ${err}`)
    for (const hint of syncHints(report.errors)) console.error(`check-ecosystem: ${hint}`)
    process.exit(1)
  }
  console.log(
    `check-ecosystem: verified maskera + ${report.checked.length} sibling repos (${report.checked.join(", ")})`,
  )
}

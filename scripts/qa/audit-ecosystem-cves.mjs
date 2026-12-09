#!/usr/bin/env node
/**
 * Unified CVE audit across Maskera and its sibling repos:
 *   - maskera            (pnpm audit --audit-level=high)
 *   - maskera-cloud      (bun audit --audit-level=high + Trivy infra-image scan)
 *   - maskera-extension  (bun audit --audit-level=high)
 *   - n8n-nodes-maskera  (0 runtime dependencies, or npm audit --omit=dev --audit-level=high)
 *   - hagvall-labs       (bun audit --audit-level=high)
 *
 * Pass --no-infra to skip the Docker Trivy scan of maskera-cloud's pinned
 * caddy/postgres/mailpit images.
 */
import { spawnSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const PARENT_DIR = resolve(REPO_ROOT, "..")

export function buildAuditTargets(parentDir = PARENT_DIR, { includeInfra = true } = {}) {
  const candidates = [
    {
      name: "maskera",
      dir: join(parentDir, "maskera"),
      cmd: "pnpm",
      args: ["audit", "--audit-level=high"],
      required: true,
    },
    {
      name: "maskera-cloud",
      dir: join(parentDir, "maskera-cloud"),
      cmd: "bun",
      args: ["audit", "--audit-level=high"],
      required: false,
    },
    {
      name: "maskera-extension",
      dir: join(parentDir, "maskera-extension"),
      cmd: "bun",
      args: ["audit", "--audit-level=high"],
      required: false,
    },
    {
      name: "n8n-nodes-maskera",
      dir: join(parentDir, "n8n-nodes-maskera"),
      cmd: "npm",
      args: ["audit", "--omit=dev", "--audit-level=high"],
      required: false,
      zeroRuntimeDepsOk: true,
    },
    {
      name: "hagvall-labs",
      dir: join(parentDir, "hagvall-labs"),
      cmd: "bun",
      args: ["audit", "--audit-level=high"],
      required: false,
    },
  ]

  if (includeInfra) {
    candidates.push({
      name: "maskera-cloud:infra-cves",
      dir: join(parentDir, "maskera-cloud"),
      cmd: "bun",
      args: ["run", "audit:infra-cves"],
      required: false,
      needsDocker: true,
    })
  }

  return candidates
}

export function hasZeroRuntimeDependencies(repoDir) {
  const pkgPath = join(repoDir, "package.json")
  if (!existsSync(pkgPath)) return false
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"))
  const deps = pkg.dependencies ?? {}
  return Object.keys(deps).length === 0
}

function isTransientAuditError(output) {
  return /\b(?:502|503|504|ECONNRESET|ETIMEDOUT|ENOTFOUND)\b/i.test(output)
}

function runWithRetries(target, maxAttempts = 3) {
  let last = null
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const res = spawnSync(target.cmd, target.args, {
      cwd: target.dir,
      encoding: "utf8",
    })
    last = res
    if (res.status === 0) return res
    const combined = `${res.stdout ?? ""}\n${res.stderr ?? ""}`
    if (attempt < maxAttempts && isTransientAuditError(combined)) {
      console.error(`[RETRY] ${target.name} attempt ${attempt} failed with transient error`)
      continue
    }
    return res
  }
  return last
}

function dockerAvailable() {
  return spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0
}

function main() {
  const noInfra = process.argv.includes("--no-infra")
  const targets = buildAuditTargets(PARENT_DIR, { includeInfra: !noInfra })
  const hasDocker = noInfra ? false : dockerAvailable()
  const failures = []
  let passed = 0
  let skipped = 0

  for (const target of targets) {
    if (!existsSync(target.dir)) {
      if (target.required) {
        failures.push(`${target.name}: missing directory ${target.dir}`)
      } else {
        console.log(`[SKIP] ${target.name}: sibling checkout not present`)
        skipped++
      }
      continue
    }
    if (target.needsDocker && !hasDocker) {
      console.log(`[SKIP] ${target.name}: Docker daemon not running`)
      skipped++
      continue
    }
    if (target.zeroRuntimeDepsOk && hasZeroRuntimeDependencies(target.dir)) {
      console.log(`[PASS] ${target.name} (0 runtime dependencies)`)
      passed++
      continue
    }

    const res = runWithRetries(target)
    if (res.status === 0) {
      console.log(`[PASS] ${target.name}`)
      passed++
    } else {
      const detail = `${res.stdout ?? ""}\n${res.stderr ?? ""}`.trim()
      console.error(`[FAIL] ${target.name} (exit ${res.status ?? 1}):\n${detail}`)
      failures.push(`${target.name}: exit ${res.status ?? 1}`)
    }
  }

  if (failures.length > 0) {
    console.error(
      `\necosystem CVE audit FAILED (${passed} passed, ${failures.length} failed, ${skipped} skipped): ${failures.join(", ")}`,
    )
    process.exit(1)
  }
  console.log(`\necosystem CVE audit: PASS (${passed} passed, ${skipped} skipped)`)
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main()
}

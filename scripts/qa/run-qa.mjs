#!/usr/bin/env node
/**
 * Unified QA & Release Verification Orchestrator for Maskera.
 *
 * Modes:
 *   --mode=quick         Fast commit-level checks (contracts, secrets, unit + adversarial tests, MCP quick audit)
 *   --mode=full          Full workspace + sibling verification (builds, typecheck, unit/property/adversarial, security, perf, compatibility)
 *   --mode=e2e           Real-browser demo privacy E2E, MCP E2E/harnesses, extension Chrome/Edge/Firefox E2E
 *   --mode=security      Cross-repo secret scan, fixture PII, MCP privacy/security/offline + mutations, dependency audit
 *   --mode=compatibility Packed npm tarballs (ESM/CJS), MCP pack smoke, Chromium+WebKit demo model smoke, Chrome/Edge/Firefox/Safari extension targets
 *   --mode=stress        Memory/OOM/volume stress, core+files mutations, MCP adversarial/chaos+ONNX soak, demo E2E (Chromium+WebKit)+Lighthouse, cloud Postgres load-race, extension fuzz
 *   --mode=nightly       Full autonomous nightly sweep: stress + 10k/surface deep-fuzz + MCP privacy/security/offline + extension AI-canary & browser E2E + live prod audit
 *   --mode=release       Full pre-release verification gate + machine-readable JSON & Markdown report
 *
 * Explicitly distinguishes PASS, FAIL, and UNVERIFIED gates. Never hides failures.
 */
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const SIBLING_EXT = resolve(ROOT, "../maskera-extension")
const SIBLING_CLOUD = resolve(ROOT, "../maskera-cloud")
const SIBLING_JARVIS = resolve(ROOT, "../jarvis-docs")

const hasExt = existsSync(join(SIBLING_EXT, "package.json"))
const hasCloud = existsSync(join(SIBLING_CLOUD, "package.json"))
const hasJarvis = existsSync(join(SIBLING_JARVIS, "scripts/bin/test_maskera_monitor.py"))
const hasDocker = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0

function parseArgs(argv) {
  let mode = "release"
  let outJson = join(ROOT, "tmp/qa-report.json")
  let outMd = join(ROOT, "tmp/qa-report.md")
  let includeLive = false
  let noLive = false
  for (const arg of argv) {
    if (arg.startsWith("--mode=")) mode = arg.slice("--mode=".length)
    else if (arg.startsWith("--out-json=")) outJson = resolve(arg.slice("--out-json=".length))
    else if (arg.startsWith("--out-md=")) outMd = resolve(arg.slice("--out-md=".length))
    else if (arg === "--live") includeLive = true
    else if (arg === "--no-live") noLive = true
  }
  return { mode, outJson, outMd, includeLive, noLive }
}

function runGate(gate) {
  if (gate.skipReason) {
    return {
      id: gate.id,
      category: gate.category,
      command: gate.commandLabel,
      cwd: gate.cwd,
      status: "unverified",
      durationMs: 0,
      detail: gate.skipReason,
    }
  }
  const started = Date.now()
  const res = spawnSync(gate.cmd, gate.args, {
    cwd: gate.cwd,
    encoding: "utf8",
    maxBuffer: 25 * 1024 * 1024,
    env: { ...process.env, ...(gate.env ?? {}) },
  })
  const durationMs = Date.now() - started
  const combined = `${res.stdout ?? ""}\n${res.stderr ?? ""}`.trim()
  const tail = combined.split("\n").slice(-6).join("\n")
  return {
    id: gate.id,
    category: gate.category,
    command: gate.commandLabel,
    cwd: gate.cwd,
    status: res.status === 0 ? "pass" : "fail",
    exitCode: res.status,
    durationMs,
    detail: tail.slice(0, 600),
  }
}

function buildGates(mode, includeLive, noLive = false) {
  const g = []
  const add = (id, category, cmd, args, cwd = ROOT, skipReason = null) => {
    g.push({
      id,
      category,
      cmd,
      args,
      cwd,
      commandLabel: `${cmd} ${args.join(" ")}`,
      skipReason,
    })
  }

  const secretDirs = [ROOT, ...(hasExt ? [SIBLING_EXT] : []), ...(hasCloud ? [SIBLING_CLOUD] : [])]

  if (mode === "quick" || mode === "full" || mode === "release") {
    add("maskera.contracts", "contracts", "pnpm", ["check:benchmarks"])
    add("maskera.product", "contracts", "pnpm", ["check:product"])
    add("maskera.lint-ratchet", "lint", "pnpm", ["check:lint-ratchet"])
    add("maskera.fixtures", "privacy", "pnpm", ["check:fixtures"])
    add("maskera.training-privacy", "privacy", "pnpm", ["check:training-privacy"])
    add("all.secret-scan", "security", process.execPath, [
      join(ROOT, "scripts/qa/check-secrets.mjs"),
      ...secretDirs,
    ])
    add("maskera.unit-adversarial", "unit", "pnpm", ["-r", "test", "--sequence.shuffle"])
    add("mcp.audit-quick", "security", "pnpm", ["--filter", "@maskera/mcp", "audit:quick"])
    add(
      "extension.unit-typecheck",
      "unit",
      "bun",
      ["run", "test"],
      SIBLING_EXT,
      hasExt ? null : "Sibling maskera-extension checkout not present",
    )
    add(
      "cloud.unit-db-migrations",
      "unit",
      "bun",
      ["run", "test"],
      SIBLING_CLOUD,
      hasCloud ? null : "Sibling maskera-cloud checkout not present",
    )
    add(
      "jarvis.monitor-tests",
      "monitoring",
      "python3",
      ["-m", "unittest", "scripts/bin/test_maskera_monitor.py"],
      SIBLING_JARVIS,
      hasJarvis ? null : "Sibling jarvis-docs checkout not present",
    )
  }

  if (mode === "security" || mode === "full" || mode === "release") {
    if (mode === "security") {
      add("all.secret-scan", "security", process.execPath, [
        join(ROOT, "scripts/qa/check-secrets.mjs"),
        ...secretDirs,
      ])
      add("maskera.fixtures", "privacy", "pnpm", ["check:fixtures"])
      add("maskera.training-privacy", "privacy", "pnpm", ["check:training-privacy"])
    }
    add("mcp.audit-privacy", "privacy", "pnpm", ["--filter", "@maskera/mcp", "audit:privacy"])
    add("mcp.audit-security", "security", "pnpm", ["--filter", "@maskera/mcp", "audit:security"])
    add("mcp.audit-offline", "privacy", "pnpm", ["--filter", "@maskera/mcp", "audit:offline"])
    add("maskera.dep-audit", "supply-chain", "pnpm", ["audit", "--audit-level=high"])
    add(
      "extension.fail-closed-tests",
      "security",
      "bunx",
      ["vitest", "run", "test/adversarial-fail-closed.test.ts", "test/guard.test.ts"],
      SIBLING_EXT,
      hasExt ? null : "Sibling maskera-extension checkout not present",
    )
    add(
      "cloud.security-regressions",
      "security",
      "bunx",
      ["vitest", "run", "test/security-regressions.test.ts"],
      join(SIBLING_CLOUD, "apps/api"),
      hasCloud ? null : "Sibling maskera-cloud checkout not present",
    )
  }

  if (mode === "full" || mode === "release") {
    add("maskera.typecheck", "types", "pnpm", ["typecheck"])
    add("maskera.tooling", "tooling", "pnpm", ["check:tooling"])
    add("maskera.claims", "claims", "pnpm", ["check:claims"])
    add(
      "extension.typecheck",
      "types",
      "bun",
      ["run", "typecheck"],
      SIBLING_EXT,
      hasExt ? null : "Sibling maskera-extension checkout not present",
    )
    add(
      "cloud.typecheck",
      "types",
      "bun",
      ["run", "typecheck"],
      SIBLING_CLOUD,
      hasCloud ? null : "Sibling maskera-cloud checkout not present",
    )
    add("all.performance-bundles", "performance", process.execPath, [
      join(ROOT, "scripts/qa/check-performance.mjs"),
    ])
  }

  if (mode === "e2e" || mode === "release") {
    add("demo.e2e-privacy", "e2e", "pnpm", ["--filter", "@maskera/demo", "test:e2e"])
    add("mcp.e2e", "e2e", "pnpm", ["test:mcp:e2e"])
    add("mcp.harnesses", "e2e", "pnpm", ["test:mcp:harnesses"])
    add(
      "extension.e2e-browsers",
      "e2e",
      "bun",
      ["run", "test:e2e"],
      SIBLING_EXT,
      hasExt ? null : "Sibling maskera-extension checkout not present",
    )
  }

  if (mode === "compatibility" || mode === "full" || mode === "release") {
    add("packages.pack-smoke", "compatibility", "pnpm", ["smoke"])
    add("mcp.pack-smoke", "compatibility", "pnpm", ["test:mcp:pack"])
    add("demo.model-smoke-browsers", "compatibility", "pnpm", [
      "--filter",
      "@maskera/demo",
      "test:model",
    ])
    add(
      "extension.targets-all-browsers",
      "compatibility",
      "bun",
      ["run", "check:targets"],
      SIBLING_EXT,
      hasExt ? null : "Sibling maskera-extension checkout not present",
    )
  }

  if (mode === "stress" || mode === "nightly") {
    add("maskera.stress-memory-volume", "stress", process.execPath, [
      "--expose-gc",
      join(ROOT, "scripts/qa/check-stress.mjs"),
    ])
    add("maskera.files-ocr-stress-fuzz", "stress", "pnpm", [
      "--filter",
      "@maskera/files",
      "exec",
      "vitest",
      "run",
      "test/image-ocr.stress.test.ts",
      "test/image-ocr.fuzz.test.ts",
    ])
    add("maskera.mutations-core-files", "mutation", process.execPath, [
      join(ROOT, "scripts/qa/check-mutations.mjs"),
    ])
    add("all.performance-bundles", "performance", process.execPath, [
      join(ROOT, "scripts/qa/check-performance.mjs"),
    ])
    add("mcp.audit-adversarial-chaos", "chaos", "pnpm", [
      "--filter",
      "@maskera/mcp",
      "audit:adversarial",
    ])
    add("mcp.audit-benchmark-onnx-soak", "soak", "pnpm", [
      "--filter",
      "@maskera/mcp",
      "audit:benchmark",
    ])
    add("demo.e2e-privacy-browsers", "e2e", "pnpm", ["--filter", "@maskera/demo", "test:e2e"])
    add("demo.lighthouse-gate", "performance", "pnpm", [
      "--filter",
      "@maskera/demo",
      "audit:lighthouse",
    ])
    add(
      "cloud.postgres-load-race",
      "stress",
      "bun",
      ["run", "test:load-race"],
      SIBLING_CLOUD,
      !hasCloud
        ? "Sibling maskera-cloud checkout not present"
        : !hasDocker
          ? "Docker daemon not available for ephemeral Postgres load-race suite"
          : null,
    )
    add(
      "extension.unit-fuzz-guards",
      "fuzz",
      "bun",
      ["run", "test"],
      SIBLING_EXT,
      hasExt ? null : "Sibling maskera-extension checkout not present",
    )
  }

  if (mode === "nightly") {
    add("maskera.deep-fuzz-10k", "fuzz", process.execPath, [
      join(ROOT, "scripts/qa/deep-fuzz.mjs"),
      "--runs=10000",
    ])
    add("mcp.audit-privacy", "privacy", "pnpm", ["--filter", "@maskera/mcp", "audit:privacy"])
    add("mcp.audit-security", "security", "pnpm", ["--filter", "@maskera/mcp", "audit:security"])
    add("mcp.audit-offline", "privacy", "pnpm", ["--filter", "@maskera/mcp", "audit:offline"])
    add(
      "extension.canary-ai-sites",
      "canary",
      "bun",
      ["run", "canary:ai"],
      SIBLING_EXT,
      hasExt ? null : "Sibling maskera-extension checkout not present",
    )
    add(
      "extension.e2e-browsers",
      "e2e",
      "bun",
      ["run", "test:e2e", "--require-browser"],
      SIBLING_EXT,
      hasExt ? null : "Sibling maskera-extension checkout not present",
    )
    if (!noLive) {
      add("production.audit", "production", process.execPath, [
        join(ROOT, "scripts/qa/audit-production.mjs"),
      ])
    }
  }

  if ((mode === "release" && includeLive) || mode === "production") {
    add("production.audit", "production", process.execPath, [
      join(ROOT, "scripts/qa/audit-production.mjs"),
    ])
  }

  return g
}

function renderMarkdown(report) {
  const lines = [
    `# Maskera QA & Release Verification Report (${report.mode})`,
    "",
    `- Generated: ${report.generatedAt}`,
    `- Status: **${report.ok ? "PASS" : "FAIL"}**`,
    `- Gates: ${report.summary.passed} passed, ${report.summary.failed} failed, ${report.summary.unverified} unverified (total ${report.summary.total})`,
    `- Total duration: ${(report.totalDurationMs / 1000).toFixed(1)}s`,
    "",
    "| Gate | Category | Status | Duration | Command |",
    "| --- | --- | --- | --- | --- |",
  ]
  for (const r of report.results) {
    lines.push(
      `| \`${r.id}\` | ${r.category} | **${r.status.toUpperCase()}** | ${(r.durationMs / 1000).toFixed(1)}s | \`${r.command}\` |`,
    )
  }
  const failing = report.results.filter((r) => r.status === "fail")
  if (failing.length > 0) {
    lines.push("", "## Failures", "")
    for (const f of failing) {
      lines.push(`### ${f.id}`, "", "```text", f.detail, "```", "")
    }
  }
  const unverified = report.results.filter((r) => r.status === "unverified")
  if (unverified.length > 0) {
    lines.push("", "## Unverified Controls", "")
    for (const u of unverified) {
      lines.push(`- \`${u.id}\`: ${u.detail}`)
    }
  }
  return `${lines.join("\n")}\n`
}

function main() {
  const { mode, outJson, outMd, includeLive, noLive } = parseArgs(process.argv.slice(2))
  const gates = buildGates(mode, includeLive, noLive)
  const startedAll = Date.now()
  const results = []

  for (const gate of gates) {
    process.stdout.write(`==> [${gate.id}] `)
    const res = runGate(gate)
    results.push(res)
    console.log(`${res.status.toUpperCase()} (${(res.durationMs / 1000).toFixed(1)}s)`)
    if (res.status === "fail") {
      console.error(res.detail)
    }
  }

  const passed = results.filter((r) => r.status === "pass").length
  const failed = results.filter((r) => r.status === "fail").length
  const unverified = results.filter((r) => r.status === "unverified").length
  const report = {
    schemaVersion: 1,
    mode,
    generatedAt: new Date().toISOString(),
    ok: failed === 0,
    totalDurationMs: Date.now() - startedAll,
    summary: { passed, failed, unverified, total: results.length },
    results,
  }

  mkdirSync(dirname(outJson), { recursive: true })
  writeFileSync(outJson, `${JSON.stringify(report, null, 2)}\n`, "utf8")
  mkdirSync(dirname(outMd), { recursive: true })
  writeFileSync(outMd, renderMarkdown(report), "utf8")

  console.log(
    `\nQA (${mode}): ${report.ok ? "PASS" : "FAIL"} (${passed} passed, ${failed} failed, ${unverified} unverified) -> ${outJson}`,
  )
  if (!report.ok) process.exit(1)
}

main()

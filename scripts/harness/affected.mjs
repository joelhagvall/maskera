#!/usr/bin/env node
/**
 * Shared affected-surface classifier for local `.githooks/pre-push` and GitHub CI.
 * Fail-open: when a diff cannot be computed, every check stays enabled.
 */
import { execFileSync } from "node:child_process"
import { appendFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

const MCP_SURFACES_RE =
  /^(?:packages\/(?:mcp|core|ner|files)\/|package\.json$|pnpm-lock\.yaml$|pnpm-workspace\.yaml$|patches\/|tsconfig\.base\.json$)/
const CORE_OR_NER_RE =
  /^(?:packages\/(?:core|ner)\/|package\.json$|pnpm-lock\.yaml$|pnpm-workspace\.yaml$|patches\/|tsconfig\.base\.json$|\.github\/workflows\/ci\.yml$|docs\/benchmark-release\.json$|training\/eval\/|apps\/demo\/scripts\/(?:fetch-model|evaluate-candidate-gates)\.mjs$|scripts\/(?:check-benchmark-sync|run-release-benchmarks|verify-published-eval|benchmark-contract|pack-smoke)\.mjs$)/
const DEMO_RE =
  /^(?:apps\/demo\/|packages\/(?:core|ner|files)\/|package\.json$|pnpm-lock\.yaml$|pnpm-workspace\.yaml$|patches\/|tsconfig\.base\.json$)/
const CLAIMS_RE = /^(?:apps\/demo\/|packages\/(?:core|ner)\/|docs\/benchmark-)/
const PERF_RE =
  /^(?:packages\/|apps\/demo\/|docs\/qa-baselines\.json$|scripts\/qa\/check-(?:mutations|performance)\.mjs$|package\.json$|pnpm-lock\.yaml$|patches\/|tsconfig\.base\.json$)/

/**
 * Pure classification of changed repo-relative paths.
 * Passing `null` (git diff failed or unavailable) fails open on every surface.
 */
export function classifyChangedPaths(paths) {
  if (paths === null) {
    return {
      demo: true,
      claims: true,
      mcp: true,
      perf: true,
      coreOrNer: true,
    }
  }
  const normalized = paths.map((p) => p.trim().replaceAll("\\", "/")).filter(Boolean)
  if (normalized.length === 0) {
    return {
      demo: false,
      claims: false,
      mcp: false,
      perf: false,
      coreOrNer: false,
    }
  }

  let demo = false
  let claims = false
  let mcp = false
  let perf = false
  let coreOrNer = false

  for (const file of normalized) {
    if (DEMO_RE.test(file)) demo = true
    if (CLAIMS_RE.test(file)) claims = true
    if (MCP_SURFACES_RE.test(file)) mcp = true
    if (PERF_RE.test(file)) perf = true
    if (CORE_OR_NER_RE.test(file)) coreOrNer = true
  }

  return { demo, claims, mcp, perf, coreOrNer }
}

function readChangedFiles(base, head) {
  try {
    const out = execFileSync("git", ["diff", "--name-only", "-z", base, head], { encoding: "utf8" })
    return out
      .split("\0")
      .map((line) => line.trim())
      .filter(Boolean)
  } catch {
    return null
  }
}

function runCli() {
  const args = process.argv.slice(2)
  const ciMode = args.includes("--ci")
  const baseIdx = args.indexOf("--base")
  const headIdx = args.indexOf("--head")
  const base = baseIdx >= 0 ? args[baseIdx + 1] : "HEAD^1"
  const head = headIdx >= 0 ? args[headIdx + 1] : "HEAD"

  const files = readChangedFiles(base, head)
  const result = classifyChangedPaths(files)

  if (ciMode && process.env.GITHUB_OUTPUT) {
    const lines = [
      `demo=${result.demo}`,
      `claims=${result.claims}`,
      `mcp=${result.mcp}`,
      `perf=${result.perf}`,
      `core_or_ner=${result.coreOrNer}`,
    ]
    appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join("\n")}\n`)
  }

  console.log(`DEMO=${result.demo ? "1" : "0"}`)
  console.log(`CLAIMS=${result.claims ? "1" : "0"}`)
  console.log(`MCP=${result.mcp ? "1" : "0"}`)
  console.log(`PERF=${result.perf ? "1" : "0"}`)
  console.log(`CORE_OR_NER=${result.coreOrNer ? "1" : "0"}`)
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runCli()
}

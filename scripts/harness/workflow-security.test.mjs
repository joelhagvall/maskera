import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import YAML from "yaml"

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)))
const WORKFLOWS_DIR = join(ROOT, ".github", "workflows")
const SHA_PIN_RE = /^[^@]+@[0-9a-f]{40}$/
const RUNS_PROJECT_CODE_RE = /(?:^|[;&|]\s*)(?:pnpm|node|npx|playwright|vitest|tsup|vite)\s/m

function loadWorkflows() {
  return readdirSync(WORKFLOWS_DIR)
    .filter((file) => file.endsWith(".yml") || file.endsWith(".yaml"))
    .sort()
    .map((file) => {
      const text = readFileSync(join(WORKFLOWS_DIR, file), "utf8")
      return { file, text, doc: YAML.parse(text) }
    })
}

test("every external GitHub Action in .github/workflows/ is pinned to a 40-char commit SHA", () => {
  const unpinned = []
  for (const { file, doc } of loadWorkflows()) {
    for (const [jobName, job] of Object.entries(doc.jobs ?? {})) {
      for (const step of job.steps ?? []) {
        if (typeof step.uses !== "string") continue
        if (step.uses.startsWith("./") || step.uses.startsWith("docker://")) continue
        if (!SHA_PIN_RE.test(step.uses)) {
          unpinned.push(`${file} (${jobName}): ${step.uses}`)
        }
      }
    }
  }
  assert.deepEqual(unpinned, [], `unpinned GitHub Actions:\n${unpinned.join("\n")}`)
})

test("every actions/checkout sets persist-credentials: false", () => {
  const missing = []
  for (const { file, doc } of loadWorkflows()) {
    for (const [jobName, job] of Object.entries(doc.jobs ?? {})) {
      for (const step of job.steps ?? []) {
        if (typeof step.uses !== "string") continue
        if (!step.uses.startsWith("actions/checkout@")) continue
        if (step.with?.["persist-credentials"] !== false) {
          missing.push(`${file} (${jobName})`)
        }
      }
    }
  }
  assert.deepEqual(
    missing,
    [],
    `actions/checkout missing persist-credentials: false: ${missing.join(", ")}`,
  )
})

test("every workflow and job declares explicit permissions and isolates write permissions from build/test code", () => {
  const violations = []
  for (const { file, doc } of loadWorkflows()) {
    if (!doc.permissions || typeof doc.permissions !== "object") {
      violations.push(`${file}: missing top-level permissions`)
    }
    for (const [jobName, job] of Object.entries(doc.jobs ?? {})) {
      const perms = job.permissions ?? doc.permissions
      if (!perms || typeof perms !== "object") {
        violations.push(`${file} (${jobName}): missing permissions`)
        continue
      }
      const writeScopes = Object.entries(perms)
        .filter(([, level]) => level === "write")
        .map(([scope]) => scope)
      const runsCode = (job.steps ?? []).some(
        (step) => typeof step.run === "string" && RUNS_PROJECT_CODE_RE.test(step.run),
      )
      if (writeScopes.length > 0 && runsCode) {
        violations.push(
          `${file} (${jobName}): holds write permissions (${writeScopes.join(", ")}) while running project code`,
        )
      }
    }
  }
  assert.deepEqual(violations, [], `workflow permission violations:\n${violations.join("\n")}`)
})

test("ci.yml and mcp-audit.yml cancel in-progress runs for pull requests only, never main pushes", () => {
  for (const name of ["ci.yml", "mcp-audit.yml"]) {
    const doc = YAML.parse(readFileSync(join(WORKFLOWS_DIR, name), "utf8"))
    assert.ok(doc.concurrency, `${name}: missing concurrency block`)
    assert.notEqual(
      doc.concurrency["cancel-in-progress"],
      true,
      `${name}: cancel-in-progress must not be unconditionally true (cancels main push runs)`,
    )
    assert.match(
      String(doc.concurrency["cancel-in-progress"]),
      /pull_request/,
      `${name}: cancel-in-progress must be gated on pull_request`,
    )
  }
})

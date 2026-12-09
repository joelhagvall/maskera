import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { buildAuditTargets, hasZeroRuntimeDependencies } from "./audit-ecosystem-cves.mjs"

test("buildAuditTargets covers maskera, all 4 sibling repos, and infra-image Trivy scan", () => {
  const targets = buildAuditTargets("/workspace")
  const names = targets.map((t) => t.name)
  assert.deepEqual(names, [
    "maskera",
    "maskera-cloud",
    "maskera-extension",
    "n8n-nodes-maskera",
    "hagvall-labs",
    "maskera-cloud:infra-cves",
  ])
  for (const target of targets.slice(0, 5)) {
    assert.ok(
      target.args.includes("--audit-level=high"),
      `${target.name} must enforce --audit-level=high`,
    )
  }
  assert.equal(targets[5].needsDocker, true)
})

test("buildAuditTargets omits infra-image Trivy scan when includeInfra is false", () => {
  const targets = buildAuditTargets("/workspace", { includeInfra: false })
  assert.equal(targets.length, 5)
  assert.ok(!targets.some((t) => t.name === "maskera-cloud:infra-cves"))
})

test("hasZeroRuntimeDependencies distinguishes zero-dep packages from runtime deps", () => {
  const dir = mkdtempSync(join(tmpdir(), "maskera-audit-eco-"))
  try {
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: "x", devDependencies: { a: "1" } }),
    )
    assert.equal(hasZeroRuntimeDependencies(dir), true)
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: "x", dependencies: { a: "1" } }),
    )
    assert.equal(hasZeroRuntimeDependencies(dir), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

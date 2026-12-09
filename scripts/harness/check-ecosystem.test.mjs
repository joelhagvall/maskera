import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import {
  checkN8nNoticeAndLockfiles,
  checkSiblingModelSizeCopy,
  diffDirectoryBytes,
} from "./check-ecosystem.mjs"

test("diffDirectoryBytes passes on identical directories and catches content or file drift", () => {
  const dirA = mkdtempSync(join(tmpdir(), "maskera-eco-a-"))
  const dirB = mkdtempSync(join(tmpdir(), "maskera-eco-b-"))
  try {
    writeFileSync(join(dirA, "a.ts"), "export const x = 1\n")
    writeFileSync(join(dirB, "a.ts"), "export const x = 1\n")
    assert.deepEqual(diffDirectoryBytes(dirA, dirB, "test"), [])

    writeFileSync(join(dirB, "a.ts"), "export const x = 2\n")
    assert.equal(diffDirectoryBytes(dirA, dirB, "test").length, 1)

    writeFileSync(join(dirB, "a.ts"), "export const x = 1\n")
    writeFileSync(join(dirB, "extra.ts"), "export const y = 2\n")
    assert.equal(diffDirectoryBytes(dirA, dirB, "test").length, 1)
  } finally {
    rmSync(dirA, { recursive: true, force: true })
    rmSync(dirB, { recursive: true, force: true })
  }
})

test("checkN8nNoticeAndLockfiles catches stale NOTICE version and stray bun.lock", () => {
  const dir = mkdtempSync(join(tmpdir(), "maskera-eco-n8n-"))
  try {
    writeFileSync(join(dir, "NOTICE"), "Vendors @maskera/core 0.9.4:\n")
    assert.deepEqual(checkN8nNoticeAndLockfiles(dir, "0.9.4"), [])

    writeFileSync(join(dir, "NOTICE"), "Vendors @maskera/core 0.9.3:\n")
    writeFileSync(join(dir, "bun.lock"), "{}\n")
    const errs = checkN8nNoticeAndLockfiles(dir, "0.9.4")
    assert.equal(errs.length, 2)
    assert(errs.some((e) => e.includes("@maskera/core 0.9.4:")))
    assert(errs.some((e) => e.includes('forbidden lockfile "bun.lock"')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("checkSiblingModelSizeCopy rejects stale 43 MB copy including NBSP", () => {
  assert.deepEqual(
    checkSiblingModelSizeCopy(68, [{ label: "sv.json", content: "modellen på 68\u00a0MB" }]),
    [],
  )
  const errs = checkSiblingModelSizeCopy(68, [
    { label: "sv.json", content: "modellen på 43\u00a0MB" },
  ])
  assert.equal(errs.length, 1)
  assert(errs[0].includes("43 MB"))
  assert(errs[0].includes("68 MB"))
})

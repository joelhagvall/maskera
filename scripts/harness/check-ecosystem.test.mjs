import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { diffDirectoryBytes } from "./check-ecosystem.mjs"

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

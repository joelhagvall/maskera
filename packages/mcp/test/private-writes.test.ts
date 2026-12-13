import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createFileGuard } from "../src/files"

describe("unverified local writes", () => {
  let scratch: string
  beforeEach(async () => {
    scratch = await mkdtemp(join(tmpdir(), "maskera-local-"))
  })
  afterEach(async () => {
    await rm(scratch, { recursive: true, force: true })
  })

  it("only replaces existing single-owner, private, non-executable files", async () => {
    const guard = createFileGuard([scratch])
    const target = join(scratch, "note.txt")
    await guard.writeText(target, "Old")
    expect((await stat(target)).mode & 0o7777).toBe(0o600)
    for (const mode of [0o640, 0o644, 0o660, 0o700, 0o601]) {
      await chmod(target, mode)
      await expect(guard.writeText(target, "Changed", { overwrite: true })).rejects.toThrow(
        "Access denied",
      )
      await expect(
        guard.writeBytes(target, Buffer.from("Changed"), { overwrite: true }),
      ).rejects.toThrow("Access denied")
      expect((await stat(target)).mode & 0o7777).toBe(mode)
      expect(await readFile(target, "utf8")).toBe("Old")
    }
    await chmod(target, 0o600)
    await guard.writeText(target, "Ändrad", { overwrite: true })
    await link(target, join(scratch, "other.txt"))
    await expect(guard.writeText(target, "No", { overwrite: true })).rejects.toThrow(
      "Access denied",
    )
    expect(await readFile(target, "utf8")).toBe("Ändrad")
  })
  it("checks the intrinsic input before allocating, rejects shared and untyped bytes and copies exactly once", async () => {
    const guard = createFileGuard([scratch])
    const target = join(scratch, "out.txt")
    const data = new TextEncoder().encode("Kort meddelande")
    Object.defineProperty(data, "byteLength", { value: 1 })
    await expect(guard.writeBytes(target, data, { maxBytes: 3 })).rejects.toThrow("max 3 bytes")
    await expect(
      guard.writeBytes(target, new Uint8Array(new SharedArrayBuffer(12))),
    ).rejects.toThrow("invalid file")
    await expect(Reflect.apply(guard.writeBytes, guard, [target, data.buffer])).rejects.toThrow(
      "invalid file",
    )
    expect(await readdir(scratch)).toEqual([])
    const writing = guard.writeBytes(target, data)
    data.fill(32)
    await writing
    expect(await readFile(target, "utf8")).toBe("Kort meddelande")
  })
  it("snapshots configured roots before the first access", async () => {
    const first = join(scratch, "one")
    const other = join(scratch, "two")
    await mkdir(first)
    await mkdir(other)
    const config = [first]
    const guard = createFileGuard(config)
    config[0] = other
    await writeFile(join(other, "note.txt"), "outside")
    expect(Object.isFrozen(guard.allowedRoots)).toBe(true)
    await expect(guard.readText(join(other, "note.txt"))).rejects.toThrow("Access denied")
    await expect(guard.writeText(join(other, "out.txt"), "outside")).rejects.toThrow(
      "Access denied",
    )
    await guard.writeText("out.txt", "inside")
    expect(await readdir(first)).toEqual(["out.txt"])
    expect(await readdir(other)).toEqual(["note.txt"])
  })
})

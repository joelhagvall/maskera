import { describe, expect, it, vi } from "vitest"
import { extractFileText, redactFile, restoreFile } from "../src/index"

describe("file input boundary", () => {
  const ordinary = new TextEncoder().encode("Privat utkast")

  it("enforces intrinsic lengths before dispatch even on shadowed views", async () => {
    const disguised = ordinary.slice()
    Object.defineProperties(disguised, {
      byteLength: { value: 1 },
      length: { value: 0 },
      indexOf: { value: () => -1 },
    })
    const redact = vi.fn()
    await expect(redactFile(disguised, redact, { maxBytes: 4 })).rejects.toThrow("max 4 bytes")
    await expect(restoreFile(disguised, redact, { maxBytes: 4 })).rejects.toThrow("max 4 bytes")
    expect(redact).not.toHaveBeenCalled()
    expect((await extractFileText(disguised)).text).toBe("Privat utkast")
    const binary = new Uint8Array([0])
    Object.defineProperty(binary, "indexOf", { value: () => -1 })
    await expect(extractFileText(binary)).rejects.toThrow("unsupported binary")
  })

  it("rejects ambiguous limits and mutable shared byte storage before callbacks", async () => {
    const redact = vi.fn()
    for (const maxBytes of [NaN, Number.POSITIVE_INFINITY, -1, 0, 2.1]) {
      await expect(redactFile(ordinary, redact, { maxBytes })).rejects.toThrow(
        "Invalid file size limit",
      )
    }
    await expect(redactFile(new Uint8Array(new SharedArrayBuffer(2)), redact)).rejects.toThrow(
      "invalid file",
    )
    expect(redact).not.toHaveBeenCalled()
  })
})

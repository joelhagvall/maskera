import { redact } from "@maskera/core"
import { zipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { localTextDraft, redactFile, verifyRedactedFile } from "../src/index"

const encode = (s: string) => new TextEncoder().encode(s)

describe("file diagnostics never authorize release", () => {
  it("reports disabled verification for text and containers", async () => {
    const res = await redactFile(encode("provet@example.org"), redact, { verify: false })
    expect(res.verified).toBe(false)
    expect(res.verification.reason).toBe("disabled")
    expect(() => localTextDraft(res)).toThrow()
    const doc = zipSync({
      "[Content_Types].xml": encode("<Types/>"),
      "word/document.xml": encode(
        "<w:document><w:body><w:p><w:r><w:t>prov@example.org</w:t></w:r></w:p></w:body></w:document>",
      ),
    })
    for (const verify of [true, false]) {
      const result = await redactFile(doc, redact, { verify, fileName: "test.docx" })
      expect(result.verified).toBe(false)
      expect(result.verification.reason).toBe(verify ? "known-values-only" : "disabled")
      expect(() => localTextDraft(result)).toThrow()
    }
  })

  it("distinguishes no targets, skipped values, repeats, and observable leaks", async () => {
    const data = encode("lokalt utkast")
    for (const targets of [[], [""], ["  "], ["xy"]]) {
      const result = await verifyRedactedFile(data, "text", targets)
      expect(result.verified).toBe(false)
      expect(result.verification).toMatchObject({ reason: "no-values", checkedValues: 0 })
    }
    const partial = await verifyRedactedFile(data, "text", ["provkod", "XY"])
    expect(partial.verified).toBe(false)
    expect(partial.verification).toMatchObject({
      reason: "partial",
      checkedValues: 1,
      excludedValues: 1,
    })
    const duplicate = await verifyRedactedFile(data, "text", ["provkod", "PROVKOD"])
    expect(duplicate.verified).toBe(false)
    expect(duplicate.verification).toMatchObject({
      reason: "known-values-only",
      checkedValues: 1,
      excludedValues: 0,
    })
    const leak = await verifyRedactedFile(data, "text", ["LOKALT", "XY"])
    expect(leak.verified).toBe(false)
    expect(leak.verification.reason).toBe("residual")
    expect(leak.leaks).toEqual(["LOKALT"])
  })

  it("never approves a surviving fragment or a missed value in a bounded set of redactions", async () => {
    const secret = "provsymbol"
    for (let n = 0; n <= secret.length; n++) {
      const bytes = encode(secret.slice(0, n) + " okänd")
      const result = await verifyRedactedFile(bytes, "text", [secret])
      expect(result.verified).toBe(false)
      expect(result.leaks.length).toBe(Number(n === secret.length))
    }
    const empty = await redactFile(encode("okänd"), redact)
    expect(empty.verified).toBe(false)
    expect(empty.verification.reason).toBe("no-values")
    expect(() => localTextDraft(empty)).toThrow()
  })

  it("binds the private draft to the checked text, including its warning", async () => {
    const source = encode("prov@example.org")
    const result = await redactFile(source, redact)
    const draft = localTextDraft(result)
    const text = new TextDecoder().decode(draft)
    expect(text).toContain("Unverified")
    expect(text).toContain("[EPOST_")
    expect(text).not.toContain("prov@example.org")
    result.bytes = source
    result.redactedText = "changed"
    draft.fill(0)
    expect(new TextDecoder().decode(localTextDraft(result))).toBe(text)
    expect(() => localTextDraft({ ...result })).toThrow()
    for (const value of ["xy", "Privat", "prov@example.org"]) {
      const blocked = await redactFile(source, (t) => {
        const out = redact(t)
        return { ...out, text: t, redactions: out.redactions.map((r) => ({ ...r, value })) }
      })
      expect(blocked.verified).toBe(false)
      expect(blocked.verification.reason).toBe(value === "xy" ? "no-values" : "residual")
      expect(() => localTextDraft(blocked)).toThrow()
    }
  })
})
